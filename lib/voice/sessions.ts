import { redis, redisEnabled } from "@/lib/limits";
import type { InterviewMode, PromptAdditionId } from "@/lib/prompts";
import type { ResumeProfile } from "@/lib/types";

// Server-side record of a live interview, for the voice relay (app/api/voice).
// /api/session creates it; every relay connection reads it. The clock starts
// here, on the server, so a modified browser can't extend an interview.

export type VoiceSession = {
  /** The Deepgram Settings message, built by /api/session. */
  settings: Record<string, unknown>;
  startedAt: number;
  maxMs: number;
  /**
   * What the relay builds the app's notes to the interviewer from (RelaySteer,
   * RelayPrompt): the checked resume profile, the screened practice questions in
   * the controller's order, and the interview mode. Missing on older records.
   */
  profile?: ResumeProfile | null;
  questions?: string[];
  mode?: InterviewMode;
  /** The prompt's marker for the app's notes (newNonce in lib/prompts.ts). Never sent to the browser. */
  nonce?: string;
};

/** Time allowed past the interview length, for the goodbye and slow starts. */
export const GRACE_MS = 90_000;

const key = (id: string) => `voice:${id}`;
/** Which connection holds the interview: a hash of part, conn, and during a handover prev/prevAt. */
const leaseKey = (id: string) => `voice:${id}:lease`;
const historyKey = (id: string) => `voice:${id}:history`;
const extrasKey = (id: string) => `voice:${id}:extras`;

// Redis in production. Without it (local development and the relay test), a
// process-local map: fine for one server process, which is why relayAvailable()
// still requires Redis before /api/session sends anyone through the relay.
const memory = new Map<string, { value: string; expires: number }>();
async function kvGet(k: string): Promise<string | null> {
  if (redisEnabled) {
    const raw = await redis(["GET", k]);
    return raw === null || raw === undefined ? null : String(raw);
  }
  const hit = memory.get(k);
  return hit && hit.expires > Date.now() ? hit.value : null;
}
async function kvSet(k: string, value: string, ttlSeconds: number) {
  if (redisEnabled) await redis(["SET", k, value, "EX", ttlSeconds]);
  else memory.set(k, { value, expires: Date.now() + ttlSeconds * 1000 });
}

/** How long an interview's records are kept: past its deadline, with a margin. */
const ttlFor = (s: VoiceSession) => Math.max(60, Math.ceil((sessionDeadline(s) - Date.now()) / 1000) + 600);

export async function createVoiceSession(id: string, s: VoiceSession): Promise<void> {
  // A ceiling: the relay deletes it as soon as the interview is over (releasePart, endVoiceSession).
  await kvSet(key(id), JSON.stringify(s), ttlFor(s));
}

export async function getVoiceSession(id: string): Promise<VoiceSession | null> {
  const raw = await kvGet(key(id));
  return raw ? (JSON.parse(raw) as VoiceSession) : null;
}

/** When the interview must be over, relay connections included. */
export const sessionDeadline = (s: VoiceSession) => s.startedAt + s.maxMs + GRACE_MS;

// The connection lease. One interview has one live relay connection, plus the one
// it's handing over to: part 0 only if nothing has claimed the interview, then only
// the next part (latest + 1), and not while an earlier handover is still finishing.
// Each claim records the connection's own id, so the replaced one can tell it's
// been replaced and close. One Lua script per step, so two sockets can't both win.

/**
 * Longest a handover may keep two connections open before another one is allowed.
 * Longer than the relay lets a replaced part stay open (its 15 s check plus a 60 s
 * overlap), so there are never three.
 */
export const HANDOVER_MS = 90_000;
const LEASE_TTL_S = 60 * 60;

// KEYS[1] lease; ARGV part, conn, now, HANDOVER_MS, ttl. 1 if claimed, -1 if the interview has ended.
const CLAIM = `
if redis.call('HEXISTS', KEYS[1], 'ended') == 1 then return -1 end
if redis.call('HEXISTS', KEYS[1], 'ending') == 1 then return 0 end
local latest = tonumber(redis.call('HGET', KEYS[1], 'part') or '-1')
if tonumber(ARGV[1]) ~= latest + 1 then return 0 end
local prevAt = tonumber(redis.call('HGET', KEYS[1], 'prevAt') or '0')
if prevAt > 0 and tonumber(ARGV[3]) - prevAt < tonumber(ARGV[4]) then return 0 end
local holder = redis.call('HGET', KEYS[1], 'conn')
if holder then redis.call('HSET', KEYS[1], 'prev', holder, 'prevAt', ARGV[3]) end
redis.call('HSET', KEYS[1], 'part', ARGV[1], 'conn', ARGV[2])
redis.call('EXPIRE', KEYS[1], ARGV[5])
return 1`;

// KEYS[1] lease, KEYS[2] the session, KEYS[3] and KEYS[4] its conversation and prompt
// additions; ARGV conn, now, HANDOVER_MS. 1 a replaced connection closed (the handover is done); 2 the new connection failed mid-handover
// (the old one holds the interview again, so the browser can retry that part); 3 the
// last connection closed: the interview is over (the browser never reconnects to a
// session; a new interview gets a new one), so it's marked ended and its Settings
// (resume excerpts included), conversation and prompt additions are deleted.
const RELEASE = `
local holder = redis.call('HGET', KEYS[1], 'conn')
local prev = redis.call('HGET', KEYS[1], 'prev')
local prevAt = tonumber(redis.call('HGET', KEYS[1], 'prevAt') or '0')
if prev == ARGV[1] then redis.call('HDEL', KEYS[1], 'prev', 'prevAt') return 1 end
if holder ~= ARGV[1] then return 0 end
if prev and tonumber(ARGV[2]) - prevAt < tonumber(ARGV[3]) then
  redis.call('HSET', KEYS[1], 'part', tonumber(redis.call('HGET', KEYS[1], 'part')) - 1, 'conn', prev)
  redis.call('HDEL', KEYS[1], 'prev', 'prevAt')
  return 2
end
redis.call('HSET', KEYS[1], 'ended', '1')
redis.call('DEL', KEYS[2], KEYS[3], KEYS[4])
return 3`;

type Lease = { part?: string; conn?: string; prev?: string; prevAt?: string; ended?: string; ending?: string; expires?: number };
// The same steps on the process-local map, for development without Redis. Entries
// expire like the Redis hash does (pruned on each claim).
const memoryLeases = new Map<string, Lease>();
const memoryLease = (id: string): Lease => {
  const lease = memoryLeases.get(id) ?? {};
  lease.expires = Date.now() + LEASE_TTL_S * 1000;
  memoryLeases.set(id, lease);
  return lease;
};
function memoryClaim(l: Lease, part: number, conn: string, now: number): number {
  if (l.ended) return -1;
  if (l.ending) return 0;
  if (part !== Number(l.part ?? -1) + 1) return 0;
  if (Number(l.prevAt ?? 0) > 0 && now - Number(l.prevAt) < HANDOVER_MS) return 0;
  if (l.conn) Object.assign(l, { prev: l.conn, prevAt: String(now) });
  Object.assign(l, { part: String(part), conn });
  return 1;
}
function memoryRelease(l: Lease, conn: string, now: number): number {
  const { prev, prevAt } = l;
  if (prev === conn) {
    delete l.prev;
    delete l.prevAt;
    return 1;
  }
  if (l.conn !== conn) return 0;
  if (prev && now - Number(prevAt) < HANDOVER_MS) {
    Object.assign(l, { part: String(Number(l.part) - 1), conn: prev });
    delete l.prev;
    delete l.prevAt;
    return 2;
  }
  l.ended = "1";
  return 3;
}

/**
 * Claims the interview for connection `part`, identified by `conn` (unique per
 * socket). "refused" for a part that isn't next in line: a stale, replayed or
 * parallel connection, or a second handover while one is still finishing.
 */
export async function claimPart(id: string, part: number, conn: string): Promise<"claimed" | "refused" | "ended"> {
  const now = Date.now();
  let result: number;
  if (redisEnabled) result = Number(await redis(["EVAL", CLAIM, 1, leaseKey(id), part, conn, now, HANDOVER_MS, LEASE_TTL_S]));
  else {
    for (const [k, l] of memoryLeases) if ((l.expires ?? 0) < now) memoryLeases.delete(k);
    for (const [k, v] of memory) if (v.expires < now) memory.delete(k);
    result = memoryClaim(memoryLease(id), part, conn, now);
  }
  return result === 1 ? "claimed" : result === -1 ? "ended" : "refused";
}

/** The in-memory store's records of an interview that's over. */
const forgetMemory = (id: string) => [key(id), historyKey(id), extrasKey(id)].forEach((k) => memory.delete(k));

/** Gives up connection `conn`'s claim when it closes. Returns what that meant (see RELEASE). */
export async function releasePart(id: string, conn: string): Promise<number> {
  const now = Date.now();
  if (redisEnabled) return Number(await redis(["EVAL", RELEASE, 4, leaseKey(id), key(id), historyKey(id), extrasKey(id), conn, now, HANDOVER_MS]));
  const lease = memoryLeases.get(id);
  const result = lease ? memoryRelease(lease, conn, now) : 0;
  if (result === 3) forgetMemory(id);
  return result;
}

/** Whether connection `conn` still holds the interview, a newer part replaced it, or the interview has ended. */
export async function leaseStatus(id: string, conn: string): Promise<"current" | "replaced" | "ended"> {
  const [holder, ended] = redisEnabled
    ? (((await redis(["HMGET", leaseKey(id), "conn", "ended"])) ?? []) as (string | null)[])
    : [memoryLeases.get(id)?.conn, memoryLeases.get(id)?.ended];
  return ended ? "ended" : holder === conn ? "current" : "replaced";
}

/**
 * Marks the interview over (the interviewer ended it): no connection may claim it
 * again, and connections still open close at their next check. The Settings (with
 * the resume excerpts in the prompt), the conversation and the prompt additions are
 * deleted; only the ended mark stays, for the lease's TTL.
 */
export async function endVoiceSession(id: string): Promise<void> {
  if (redisEnabled) {
    await redis(["HSET", leaseKey(id), "ended", "1"]);
    await redis(["EXPIRE", leaseKey(id), LEASE_TTL_S]);
    await redis(["DEL", key(id), historyKey(id), extrasKey(id)]);
  } else {
    memoryLease(id).ended = "1";
    forgetMemory(id);
  }
}

/**
 * While the interviewer's closing line plays after end_interview: no new part may
 * claim the interview, so no new Deepgram session opens in that window. Cleared if
 * the call is cancelled.
 */
export async function setVoiceSessionEnding(id: string, ending: boolean): Promise<void> {
  if (redisEnabled) await redis(ending ? ["HSET", leaseKey(id), "ending", "1"] : ["HDEL", leaseKey(id), "ending"]);
  else if (ending) memoryLease(id).ending = "1";
  else delete memoryLease(id).ending;
}

/** Whether the interview has ended (see endVoiceSession). */
export async function voiceSessionEnded(id: string): Promise<boolean> {
  if (redisEnabled) return Boolean(await redis(["HGET", leaseKey(id), "ended"]));
  return Boolean(memoryLeases.get(id)?.ended);
}

export const relayAvailable = () => redisEnabled && Boolean(process.env.DEEPGRAM_API_KEY);

// The conversation and the prompt additions, kept by the relay itself so a later
// connection part carries them over without taking any text from the browser.

export type HistoryLine = { role: "user" | "assistant"; content: string };
export const MAX_HISTORY = 80;

/** Adds one line of the conversation, as Deepgram reported it. */
export async function appendHistory(id: string, s: VoiceSession, line: HistoryLine): Promise<void> {
  const value = JSON.stringify(line);
  if (redisEnabled) {
    const length = Number(await redis(["RPUSH", historyKey(id), value]));
    if (length === 1) await redis(["EXPIRE", historyKey(id), ttlFor(s)]);
    if (length > MAX_HISTORY) await redis(["LTRIM", historyKey(id), -MAX_HISTORY, -1]);
    return;
  }
  const lines = JSON.parse((await kvGet(historyKey(id))) ?? "[]") as string[];
  await kvSet(historyKey(id), JSON.stringify([...lines, value].slice(-MAX_HISTORY)), ttlFor(s));
}

/** The conversation so far, oldest first. */
export async function readHistory(id: string): Promise<HistoryLine[]> {
  const raw = redisEnabled
    ? (((await redis(["LRANGE", historyKey(id), 0, -1])) ?? []) as string[])
    : (JSON.parse((await kvGet(historyKey(id))) ?? "[]") as string[]);
  return raw.flatMap((r) => {
    try {
      const l = JSON.parse(r) as HistoryLine;
      return (l.role === "user" || l.role === "assistant") && typeof l.content === "string" ? [l] : [];
    } catch {
      return [];
    }
  });
}

/** Prompt additions made so far, by id, and the profile if the resume arrived after the start. */
export type SessionExtras = { prompts: PromptAdditionId[]; profile?: ResumeProfile };

export async function readExtras(id: string): Promise<SessionExtras> {
  const raw = await kvGet(extrasKey(id));
  const x = raw ? (JSON.parse(raw) as Partial<SessionExtras>) : {};
  return { prompts: Array.isArray(x.prompts) ? x.prompts : [], ...(x.profile ? { profile: x.profile } : {}) };
}

export async function writeExtras(id: string, s: VoiceSession, extras: SessionExtras): Promise<void> {
  await kvSet(extrasKey(id), JSON.stringify(extras), ttlFor(s));
}
