import { redis, redisEnabled } from "./limits";

// Deleting waitlist emails. lib/limits.ts stores them: the `emails` set and the
// `email_log` list (one JSON entry per signup, with its time). Two ways out:
// - deleting an account removes the email it joined the waitlist with, when we
//   know it (joined while signed in, or the account uses the same email);
// - the daily cleanup (app/api/cron/cleanup) drops signups older than 12 months.

export const WAITLIST_DAYS = 365;

const userKey = (userId: string) => `waitlist-user:${userId}`;

type LogEntry = { email?: string; at?: string };
function parse(raw: string): LogEntry {
  try {
    return JSON.parse(raw) as LogEntry;
  } catch {
    return {};
  }
}

/** Remembers which waitlist email belongs to an account, so deleting the account can remove it. */
export async function linkWaitlistEmail(userId: string, email: string): Promise<void> {
  if (!redisEnabled) return;
  await redis(["SET", userKey(userId), email, "EX", WAITLIST_DAYS * 86_400]);
}

/** Links the account to the waitlist if one of its emails is already on it. */
export async function linkIfOnWaitlist(userId: string, emails: string[]): Promise<void> {
  if (!redisEnabled) return;
  for (const raw of emails) {
    const email = raw.trim().toLowerCase();
    if (email && Number(await redis(["SISMEMBER", "emails", email])) === 1) {
      await linkWaitlistEmail(userId, email);
      return;
    }
  }
}

/** Removes an email from the waitlist: the set and every log entry for it. */
export async function forgetWaitlistEmail(email: string): Promise<void> {
  if (!redisEnabled) return;
  await redis(["SREM", "emails", email]);
  const log = ((await redis(["LRANGE", "email_log", 0, -1])) ?? []) as string[];
  for (const raw of new Set(log)) {
    if (parse(raw).email === email) await redis(["LREM", "email_log", 0, raw]);
  }
}

/** On account deletion: removes the account's waitlist email, if we know it. Returns true if one was removed. */
export async function forgetWaitlistForUser(userId: string): Promise<boolean> {
  if (!redisEnabled) return false;
  const email = await redis(["GET", userKey(userId)]);
  if (typeof email !== "string" || !email) return false;
  await forgetWaitlistEmail(email);
  // Only now: if removing the email failed, the link is still here for Clerk's retry.
  await redis(["DEL", userKey(userId)]);
  return true;
}

/** Drops waitlist signups older than WAITLIST_DAYS. Returns how many log entries went. */
export async function pruneWaitlist(now = Date.now()): Promise<number> {
  if (!redisEnabled) return 0;
  const cutoff = now - WAITLIST_DAYS * 86_400_000;
  // The set first: an email added after this read isn't in it, and one added before
  // has its log entry in the read below (saveEmail writes both together).
  const members = ((await redis(["SMEMBERS", "emails"])) ?? []) as string[];
  const log = ((await redis(["LRANGE", "email_log", 0, -1])) ?? []) as string[];
  // An email stays while any of its signups is recent enough.
  const keep = new Set<string>();
  const logged = new Set<string>();
  const old: { raw: string; email?: string }[] = [];
  for (const raw of log) {
    const e = parse(raw);
    if (e.email) logged.add(e.email);
    const at = Date.parse(e.at ?? "");
    if (Number.isFinite(at) && at >= cutoff) {
      if (e.email) keep.add(e.email);
    } else {
      old.push({ raw, email: e.email });
    }
  }
  for (const { raw, email } of old) {
    await redis(["LREM", "email_log", 0, raw]);
    if (email && !keep.has(email)) await redis(["SREM", "emails", email]);
  }
  // The log keeps the latest 5,000 signups (lib/limits.ts); an email whose signup was
  // trimmed off has no date left, and its signup is older than all of those. Drop it.
  for (const email of members) {
    if (!logged.has(email)) await redis(["SREM", "emails", email]);
  }
  return old.length;
}
