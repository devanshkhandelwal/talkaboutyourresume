import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { sendAlert } from "@/lib/alerts";
import { envInt, envNumber, redis, redisEnabled } from "@/lib/limits";
import { LOW_BALANCE_USD, checkVoiceUsage } from "@/lib/voiceWatch";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Run every 15 minutes by Vercel Schedules (the shortest interval on every plan) (vercel.json), so the Deepgram watch
// (lib/voiceWatch.ts) no longer waits for someone to open /stats. It tells
// ALERT_WEBHOOK_URL about sessions the app didn't start, a burst of new sessions,
// a sudden drop in the Deepgram balance, and a low balance. Each alert is sent
// once (Redis remembers what was reported). Only the scheduler can call it: it
// sends `Authorization: Bearer <CRON_SECRET>`, and without CRON_SECRET this is a 404.

/** More sessions than this started in 15 minutes is a spike worth a look. */
const SPIKE_SESSIONS = envInt("VOICE_ALERT_SESSIONS_PER_15_MIN", 20, 1);
/** A balance this much lower than at the last check (15 minutes ago) is worth a look. */
const DROP_USD = envNumber("VOICE_ALERT_BALANCE_DROP_USD", 10, 0.01);
const DAY = 60 * 60 * 24;

function authorized(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  const given = req.headers.get("authorization") ?? "";
  if (!secret) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(`Bearer ${secret}`);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * True the first time `key` is seen (within `ttl` seconds). Without Redis, always true.
 * A Redis error counts as "seen": a missed alert comes back on the next run, while
 * "first" on every error would repeat it every 15 minutes while Redis is down.
 */
async function firstTime(key: string, ttl: number): Promise<boolean> {
  if (!redisEnabled) return true;
  return (await redis(["SET", `voicewatch:${key}`, "1", "NX", "EX", ttl]).catch(() => null)) === "OK";
}

export async function GET(req: NextRequest) {
  if (!authorized(req)) return NextResponse.json({ error: "Not found." }, { status: 404 });
  // Production only: a preview shares the Deepgram account and would repeat every alert.
  if (process.env.VERCEL_ENV !== "production") return new NextResponse(null, { status: 204 });

  const w = await checkVoiceUsage(1);
  const alerts: string[] = [];
  if (w.error) {
    if (await firstTime(`error:${new Date().toISOString().slice(0, 10)}`, DAY)) alerts.push(`Voice watch couldn't run: ${w.error}`);
    for (const a of alerts) await sendAlert(a);
    return NextResponse.json({ ok: false, error: w.error });
  }

  // Sessions the app didn't start, each reported once.
  const fresh = [];
  for (const f of w.flagged) if (await firstTime(`flag:${f.created}:${f.model}`, 2 * DAY)) fresh.push(f);
  if (fresh.length) {
    const lines = fresh.slice(0, 5).map((f) => `${f.created}: ${f.minutes} min, $${f.usd.toFixed(2)} (${f.reasons.join(", ")})`);
    alerts.push(`${fresh.length} Deepgram session(s) that don't look like the app's:\n${lines.join("\n")}${fresh.length > 5 ? "\n..." : ""}`);
  }

  // A burst of new sessions.
  const windowStart = Date.now() - 15 * 60_000;
  const recent = w.startedAt.filter((c) => Date.parse(c.endsWith("Z") ? c : `${c}Z`) >= windowStart).length;
  if (recent > SPIKE_SESSIONS && (await firstTime(`spike:${Math.floor(Date.now() / 900_000)}`, 3600))) {
    alerts.push(`${recent} voice sessions started in the last 15 minutes (alert above ${SPIKE_SESSIONS}).`);
  }

  // The balance: a sudden drop since the last check, or running low.
  if (w.balanceUsd !== null) {
    const before = redisEnabled ? Number((await redis(["GET", "voicewatch:balance"]).catch(() => null)) ?? NaN) : NaN;
    if (redisEnabled) await redis(["SET", "voicewatch:balance", String(w.balanceUsd), "EX", DAY]).catch(() => null);
    if (Number.isFinite(before) && before - w.balanceUsd > DROP_USD) {
      alerts.push(`Deepgram balance dropped $${(before - w.balanceUsd).toFixed(2)} since the last check, to $${w.balanceUsd.toFixed(2)}.`);
    }
    if (w.balanceUsd < LOW_BALANCE_USD && (await firstTime(`low:${new Date().toISOString().slice(0, 10)}`, DAY))) {
      alerts.push(`Deepgram balance is low: $${w.balanceUsd.toFixed(2)}. Interviews stop when it runs out.`);
    }
  }

  for (const a of alerts) await sendAlert(a);
  return NextResponse.json({ ok: true, sessions: w.sessions, recent, flagged: w.flagged.length, balanceUsd: w.balanceUsd, alerts: alerts.length });
}
