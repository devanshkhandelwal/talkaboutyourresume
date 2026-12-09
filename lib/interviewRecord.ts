import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { accountQuotee, envInt, giveBackDaily, incrWithTtl, redis, redisEnabled } from "./limits";
import { settleInterview } from "./budget";
import { endVoiceSession } from "./voice/sessions";

// A short server-side record of each interview /api/session starts, keyed by an id
// the browser gets back. It lets the browser return the interview's daily slot
// when the mic or the connection fails right at the start (/api/session/release).
// Without Redis (local development) nothing is stored and releases are no-ops.
//
// Whose interview it is doesn't depend on the network (students move between
// Wi-Fi and cell mid-interview): it's the signed-in account, or else a random
// owner token /api/session hands the browser, of which only a hash is stored here.
// The network is only used for quotas.

type InterviewRecord = {
  /** The daily counter the interview was taken from. */
  quotaKey: string;
  /** Whose quota it was taken from (a Quotee key): `u:<userId>` when signed in. */
  who: string;
  /** SHA-256 of the owner token the browser got from /api/session. */
  ownerHash: string;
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

const hashToken = (token: string) => createHash("sha256").update(token).digest();

/** A new owner token for the browser, and the hash to store in the record. */
export function newOwnerToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: hashToken(token).toString("hex") };
}

/** True for the signed-in account that started it, or anyone holding its owner token. */
export function ownsInterview(r: InterviewRecord, userId: string | null, token: unknown): boolean {
  if (userId && r.who === accountQuotee(userId).key) return true;
  if (typeof token !== "string" || token.length > 100 || !/^[0-9a-f]{64}$/.test(r.ownerHash ?? "")) return false;
  return timingSafeEqual(hashToken(token), Buffer.from(r.ownerHash, "hex"));
}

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
export async function releaseInterview(id: string, userId: string | null, ownerToken: unknown, now = Date.now()): Promise<ReleaseResult> {
  // Without Redis nothing was counted, so there's nothing to give back.
  if (!redisEnabled) return "released";
  const r = await getInterview(id);
  if (!r) return "not_found";
  if (!ownsInterview(r, userId, ownerToken)) return "not_yours";
  if (now - r.startedAt > RELEASE_WINDOW_MS) return "too_late";
  const first = await redis(["SET", `${recordKey(id)}:released`, "1", "NX", "EX", RECORD_SECONDS]);
  if (first !== "OK") return "already";
  // A released interview is over: the relay session (same id) is marked ended, so no part
  // can claim it and open ones close at their next check, and its Settings, conversation
  // and prompt additions are deleted. A direct-mode token can't be revoked; the cap below bounds that.
  await endVoiceSession(id);
  if ((await incrWithTtl(`releases:${r.quotaKey}`, RECORD_SECONDS)) > RELEASES_PER_DAY) return "too_many";
  await giveBackDaily(r.quotaKey);
  // Nothing was spent: settle the reservation at zero (a no-op if it was already settled).
  await settleInterview(id, 0);
  return "released";
}
