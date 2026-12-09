import { createHmac } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";

// Upstash Redis over its REST API (no SDK needed). Optional locally: without it,
// limits are skipped and emails are only logged. Required on Vercel (production
// and previews), where the routes that cost money refuse to run without it.
// Upstash's own names, or the KV_REST_API_* names Vercel's Upstash integration
// adds, which carry whatever prefix was picked when connecting (e.g. STORAGE_).
function upstashEnv(part: "URL" | "TOKEN"): string | undefined {
  const own = process.env[`UPSTASH_REDIS_REST_${part}`];
  if (own) return own;
  const name = `KV_REST_API_${part}`;
  return Object.entries(process.env).find(([k, v]) => v && (k === name || k.endsWith(`_${name}`)))?.[1];
}
const URL_ = upstashEnv("URL");
const TOKEN = upstashEnv("TOKEN");

export const redisEnabled = Boolean(URL_ && TOKEN);

/**
 * A deployment without Redis would mean no limits and no budget at all, so on
 * Vercel (production and previews, which spend the same keys) the routes that cost
 * money (session, resume, feedback) answer 503 instead. Locally, `next dev` and
 * `next start` still run without it.
 */
const redisRequired = process.env.VERCEL_ENV === "production" || process.env.VERCEL_ENV === "preview";
if (redisRequired && !redisEnabled) console.error("[limits] Upstash Redis isn't configured: interviews, resume reads and feedback are switched off.");

/** Thrown when a limit can't be checked. The money routes treat it as "busy", never as "no limit". */
export class LimitsUnavailable extends Error {}

/** True if limits can be counted; false locally without Redis (no limits); throws on Vercel without it. */
export function limitsOn(): boolean {
  if (redisEnabled) return true;
  if (redisRequired) throw new LimitsUnavailable("Upstash Redis isn't configured");
  return false;
}

/** The answer when limits can't be checked: fail closed, and ask the browser to retry later. */
export function busyResponse(where: string, err: unknown) {
  console.error(`[${where}] limits unavailable, refusing`, err);
  return NextResponse.json(
    { error: "We're busy right now. Please try again in a minute." },
    { status: 503, headers: { "Retry-After": "60" } },
  );
}

/** A slow Redis must not hold a request open: give up and let the caller decide. */
const REDIS_TIMEOUT_MS = 1500;

type Command = (string | number)[];

async function upstash(path: string, body: unknown): Promise<unknown> {
  const res = await fetch(`${URL_!.replace(/\/$/, "")}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
    signal: AbortSignal.timeout(REDIS_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Upstash error ${res.status}`);
  return res.json();
}

/** One Upstash command, e.g. ["GET", key]. Returns null when Redis isn't configured. */
export async function redis(command: Command): Promise<unknown> {
  if (!redisEnabled) return null;
  const data = (await upstash("", command)) as { result: unknown };
  return data.result;
}

/**
 * Several commands as one transaction (Upstash's MULTI/EXEC endpoint): all of them
 * or none, so a counter can't be left without its expiry. Returns each result.
 */
export async function redisTx(commands: Command[]): Promise<unknown[]> {
  if (!redisEnabled) return commands.map(() => null);
  const data = (await upstash("/multi-exec", commands)) as { result?: unknown; error?: string }[];
  if (!Array.isArray(data)) throw new Error("Upstash error: unexpected transaction reply");
  return data.map((r) => {
    if (r.error) throw new Error(`Upstash error: ${r.error}`);
    return r.result;
  });
}

/**
 * A number from the environment. A typo ("abc", "-1") falls back to the default
 * with a warning instead of becoming NaN, which would lock everyone out.
 */
export function envNumber(name: string, fallback: number, min = 0): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min) {
    console.warn(`[limits] ${name}="${raw}" isn't a number >= ${min}; using ${fallback}.`);
    return fallback;
  }
  return n;
}
export const envInt = (name: string, fallback: number, min = 0) => Math.floor(envNumber(name, fallback, min));

// Days are counted in Eastern Time, so the /stats page lines up with the owner's day.
export const STATS_TIME_ZONE = "America/New_York";

/** The calendar date (YYYY-MM-DD) in Eastern Time. */
export function easternDay(d = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: STATS_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

export function clientIp(req: NextRequest): string {
  return (
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    req.headers.get("x-real-ip") ||
    "unknown"
  );
}

/** Adds one to a counter and gives it an expiry if it has none, in one transaction. Returns the new count. */
export async function incrWithTtl(key: string, ttlSeconds: number): Promise<number> {
  const [count] = await redisTx([
    ["INCR", key],
    ["EXPIRE", key, ttlSeconds, "NX"],
  ]);
  return Number(count);
}

/**
 * The network an IP belongs to for limits: an IPv4 address as is, an IPv6 address
 * by its /64 (one home or phone gets a whole /64 and can rotate through it).
 */
export function ipBucket(ip: string): string {
  let a = ip.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  if (!a.includes(":")) return a;
  // IPv4-mapped (::ffff:1.2.3.4) is really IPv4.
  const v4 = a.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4) return v4[1];
  const halves = a.split("::");
  if (halves.length > 2) return a;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const groups = halves.length === 2 ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill("0"), ...tail] : head;
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return a;
  a = groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":");
  return `${a}::/64`;
}

const IP_HASH_SECRET = process.env.IP_HASH_SECRET || "talkaboutyourresume-dev-ip-hash";
if (!process.env.IP_HASH_SECRET && redisRequired) console.warn("[limits] IP_HASH_SECRET isn't set: IPs in Redis are hashed with a fixed development key.");

/** IPs never sit in Redis as they are: only a keyed hash of their network. */
export function hashIp(ip: string): string {
  return createHmac("sha256", IP_HASH_SECRET).update(ipBucket(ip)).digest("base64url").slice(0, 22);
}

/** Whose quota a request uses: a signed-in account, or, for anyone anonymous, their network. */
export type Quotee = { key: string; account: boolean };

export function ipQuotee(req: NextRequest): Quotee {
  return { key: `ip:${hashIp(clientIp(req))}`, account: false };
}
export function accountQuotee(userId: string): Quotee {
  return { key: `u:${userId}`, account: true };
}

/**
 * Daily caps on the routes that cost money, so nobody can run up the bill by
 * calling them in a loop. Per account they're sized for one person: a few
 * interviews a day, each reading a resume and writing one report, with room for
 * retries. Anonymous use is counted per network, and a campus or office NAT puts
 * many people behind one address, so that cap is a much higher backstop.
 * Read once at load, so a bad value is reported once and never becomes NaN.
 */
const DAILY = {
  interviews: { account: envInt("DAILY_INTERVIEWS_PER_USER", 5), ip: envInt("DAILY_INTERVIEWS_PER_IP", 30) },
  // Short retries of one answer have their own count, so one doesn't cost a full interview.
  retries: { account: envInt("DAILY_RETRIES_PER_USER", 5), ip: envInt("DAILY_RETRIES_PER_IP", 30) },
  "resume-reads": { account: envInt("DAILY_RESUME_READS_PER_USER", 15), ip: envInt("DAILY_RESUME_READS_PER_IP", 100) },
  feedback: { account: envInt("DAILY_FEEDBACK_PER_USER", 15), ip: envInt("DAILY_FEEDBACK_PER_IP", 60) },
};

/**
 * Counts one use of `kind` today; true while it's within the limit.
 * Throws if Redis is down, slow, or (on Vercel) not configured.
 */
async function takeDaily(kind: keyof typeof DAILY, who: Quotee, key = `${kind}:${easternDay()}:${who.key}`): Promise<boolean> {
  if (!limitsOn()) return true;
  return (await incrWithTtl(key, 60 * 60 * 26)) <= (who.account ? DAILY[kind].account : DAILY[kind].ip);
}

/**
 * Like the others, plus the counter's key, so a slot that never got used can be
 * given back. A retry of one answer counts against retries, not interviews.
 */
export async function takeDailyInterview(who: Quotee, retry = false, key = interviewQuotaKey(who, retry)): Promise<{ allowed: boolean; key: string }> {
  return { allowed: await takeDaily(retry ? "retries" : "interviews", who, key), key };
}
/** The counter takeDailyInterview uses today, known before the call so a timed-out one can be given back. */
export const interviewQuotaKey = (who: Quotee, retry = false) => `${retry ? "retries" : "interviews"}:${easternDay()}:${who.key}`;

/** Gives one use back to a daily counter taken by takeDaily* (never below zero). */
export async function giveBackDaily(key: string): Promise<void> {
  if (!redisEnabled) return;
  const [n] = await redisTx([["DECR", key]]);
  if (Number(n) < 0) await redis(["INCR", key]);
}
export function takeDailyResumeRead(who: Quotee): Promise<boolean> {
  return takeDaily("resume-reads", who);
}
export function takeDailyFeedback(who: Quotee): Promise<boolean> {
  return takeDaily("feedback", who);
}

/**
 * A daily cap for the free routes (tracking, waitlist, saving), so a loop can't fill
 * Redis. Unlike the money routes these fail open: true when Redis is off or down.
 */
export async function underDailyCap(kind: string, who: Quotee | "all", limit: number): Promise<boolean> {
  if (!redisEnabled) return true;
  try {
    const key = `${kind}:${easternDay()}:${who === "all" ? "all" : who.key}`;
    return (await incrWithTtl(key, 60 * 60 * 26)) <= limit;
  } catch (err) {
    console.error(`[limits] ${kind} cap unavailable, allowing`, err);
    return true;
  }
}

/** The signup log keeps the most recent entries; the `emails` set keeps every address. */
const EMAIL_LOG_KEPT = 5000;

export async function saveEmail(email: string, meta: Record<string, string>) {
  if (!redisEnabled) {
    // Never the address itself: server logs aren't the place for it.
    console.log("[waitlist] Redis isn't configured, so this signup wasn't saved.");
    return;
  }
  const entry = JSON.stringify({ email, ...meta, at: new Date().toISOString() });
  await redisTx([
    ["SADD", "emails", email],
    ["LPUSH", "email_log", entry],
    ["LTRIM", "email_log", 0, EMAIL_LOG_KEPT - 1],
  ]);
}

// Anonymous usage counts: one Redis hash per day, `events:YYYY-MM-DD`, with a
// field per event. Only counts are stored: no emails, resumes or IPs.
export const EVENTS = [
  "resume_read",
  "resume_failed",
  "interview_started",
  "retry_started",
  "custom_questions_used",
  "interview_ended",
  "feedback_generated",
  "feedback_failed",
  "waitlist_signup",
  "account_created",
  "account_deleted",
  "interview_saved",
] as const;
export type UsageEvent = (typeof EVENTS)[number] | `interviewer:${string}` | `mode:${string}`;

/** Adds one to today's count. Never throws: tracking must not break a request. */
export async function trackEvent(event: UsageEvent): Promise<void> {
  if (!redisEnabled) return;
  try {
    const key = `events:${easternDay()}`;
    await redisTx([
      ["HINCRBY", key, event, 1],
      ["EXPIRE", key, 60 * 60 * 24 * 400],
    ]);
  } catch (err) {
    console.error("[track]", event, err);
  }
}

/** Counts for the last `days` days (UTC), newest first. */
export async function readEvents(days: number): Promise<{ day: string; counts: Record<string, number> }[]> {
  // Step back whole calendar days from today's Eastern date (no 24-hour math, so DST can't skip or repeat a day).
  const today = new Date(`${easternDay()}T00:00:00Z`);
  const list = Array.from({ length: days }, (_, i) => new Date(today.getTime() - i * 86_400_000).toISOString().slice(0, 10));
  return Promise.all(
    list.map(async (day) => {
      const flat = ((await redis(["HGETALL", `events:${day}`])) ?? []) as string[];
      const counts: Record<string, number> = {};
      for (let i = 0; i + 1 < flat.length; i += 2) counts[flat[i]] = Number(flat[i + 1]) || 0;
      return { day, counts };
    }),
  );
}

// Resume uploads: only the file type, size and outcome, never the name or content.
// Kept as a capped list of the most recent uploads for the /stats page.
const UPLOADS_KEY = "uploads";
const UPLOADS_KEPT = 500;

export type UploadOutcome = "read" | "unreadable" | "no_topics" | "too_big" | "error";
export type UploadRecord = { at: string; type: "pdf" | "docx" | "other"; bytes: number; outcome: UploadOutcome };

export function uploadType(file: File): UploadRecord["type"] {
  const name = file.name.toLowerCase();
  if (name.endsWith(".pdf") || file.type === "application/pdf") return "pdf";
  if (name.endsWith(".docx")) return "docx";
  return "other";
}

/** Records one upload. Never throws: tracking must not break a request. */
export async function trackUpload(file: File, outcome: UploadOutcome): Promise<void> {
  if (!redisEnabled) return;
  const entry: UploadRecord = { at: new Date().toISOString(), type: uploadType(file), bytes: file.size, outcome };
  try {
    await redisTx([
      ["LPUSH", UPLOADS_KEY, JSON.stringify(entry)],
      ["LTRIM", UPLOADS_KEY, 0, UPLOADS_KEPT - 1],
      ["EXPIRE", UPLOADS_KEY, 60 * 60 * 24 * 400],
    ]);
  } catch (err) {
    console.error("[track upload]", err);
  }
}

/** The most recent uploads, newest first. */
export async function readUploads(): Promise<UploadRecord[]> {
  const raw = ((await redis(["LRANGE", UPLOADS_KEY, 0, UPLOADS_KEPT - 1])) ?? []) as string[];
  return raw.flatMap((r) => {
    try {
      return [JSON.parse(r) as UploadRecord];
    } catch {
      return [];
    }
  });
}
