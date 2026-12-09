import { envInt, giveBackDaily, incrWithTtl, redis, redisEnabled, type Quotee } from "./limits";
import { settleInterview } from "./budget";

// A short server-side record of each interview /api/session starts, keyed by an id
// the browser gets back. It lets the browser return the interview's daily slot
// when the mic or the connection fails right at the start (/api/session/release).
// Without Redis (local development) nothing is stored and releases are no-ops.

type InterviewRecord = {
  /** The daily counter the interview was taken from. */
  quotaKey: string;
  /** Whose interview it is (a Quotee key). */
  who: string;
  startedAt: number;
  /** The budget reserved for it. */
  usd: number;
  /** The day's spend total it was reserved on (lib/budget.ts). */
  spendKey: string;
};

/** Long enough to cover the interview and the feedback report after it. */
const RECORD_SECONDS = 60 * 60 * 26;
/** A slot can be given back only this soon after the start: after that, the interview happened. */
export const RELEASE_WINDOW_MS = 2 * 60_000;
/** Releases per person per day, since a direct-mode voice token stays usable after one. */
const RELEASES_PER_DAY = envInt("DAILY_RELEASES_PER_USER", 3);

const recordKey = (id: string) => `interview:${id}`;
export const isInterviewId = (id: unknown): id is string => typeof id === "string" && /^[0-9a-f-]{36}$/.test(id);

export async function recordInterview(id: string, r: InterviewRecord): Promise<void> {
  if (!redisEnabled) return;
  await redis(["SET", recordKey(id), JSON.stringify(r), "EX", RECORD_SECONDS]);
}

export async function getInterview(id: string): Promise<InterviewRecord | null> {
  if (!redisEnabled) return null;
  const raw = await redis(["GET", recordKey(id)]);
  return typeof raw === "string" ? (JSON.parse(raw) as InterviewRecord) : null;
}

/** True once the interview's slot was given back: it didn't happen, so it gets no report. */
export async function isReleased(id: string): Promise<boolean> {
  if (!redisEnabled) return false;
  return (await redis(["GET", `${recordKey(id)}:released`])) !== null;
}

export type ReleaseResult = "released" | "not_found" | "not_yours" | "too_late" | "already" | "too_many";

/** Gives an interview's daily slot and budget back, once, within RELEASE_WINDOW_MS of its start. */
export async function releaseInterview(id: string, who: Quotee, now = Date.now()): Promise<ReleaseResult> {
  // Without Redis nothing was counted, so there's nothing to give back.
  if (!redisEnabled) return "released";
  const r = await getInterview(id);
  if (!r) return "not_found";
  if (r.who !== who.key) return "not_yours";
  if (now - r.startedAt > RELEASE_WINDOW_MS) return "too_late";
  const first = await redis(["SET", `${recordKey(id)}:released`, "1", "NX", "EX", RECORD_SECONDS]);
  if (first !== "OK") return "already";
  // A released interview is over: the relay refuses it once its session (lib/voice/sessions.ts,
  // which uses the interview id) is gone. A direct-mode token can't be revoked; the cap below bounds that.
  await redis(["DEL", `voice:${id}`]);
  if ((await incrWithTtl(`releases:${r.quotaKey}`, RECORD_SECONDS)) > RELEASES_PER_DAY) return "too_many";
  await giveBackDaily(r.quotaKey);
  // Nothing was spent: settle the reservation at zero (a no-op if it was already settled).
  await settleInterview(id, 0);
  return "released";
}
