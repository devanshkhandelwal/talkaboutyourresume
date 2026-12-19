import { NextResponse, after } from "next/server";
import { sendAlert } from "./alerts";
import { COST_RATES } from "./config";
import { claudeCost } from "./pricing";
import { getInterview } from "./interviewRecord";
import { easternDay, envNumber, limitsOn, redis, redisEnabled, redisTx } from "./limits";
import type { ClaudeUsage } from "./types";

// A daily spending cap for the whole app, on top of the per-person limits: once
// today's estimated spend reaches DAILY_BUDGET_USD, interviews, resume reads and
// feedback answer 503 until midnight Eastern. Spend is a running total in Redis,
// `spend:YYYY-MM-DD`: each interview reserves an estimate when it starts, scaled to
// its length, and settleInterview swaps that for the real voice cost once it's known
// (the relay settles it when an interview ends, from its first Deepgram connection;
// a release settles at zero; a direct-mode interview, local only, keeps the estimate). Resume
// reads and feedback add what their Claude call actually cost. A Redis call that
// times out may still have been applied; this file never guesses that it wasn't, so
// a timed-out reservation or refund leaves the total high, never low. Server only.

const DAILY_BUDGET_USD = envNumber("DAILY_BUDGET_USD", 75);
/** About a full 15-minute interview at Deepgram's Standard tier, rounded up. */
export const INTERVIEW_COST_ESTIMATE_USD = envNumber("INTERVIEW_COST_ESTIMATE_USD", 1.25);
/** Share of the budget at which the owner hears about it (ALERT_WEBHOOK_URL), once a day each. */
const ALERT_AT = [0.5, 0.8, 1];

/** Today's running total. An interview keeps the key it reserved on, so a refund after midnight lands on the right day. */
export const spendKey = () => `spend:${easternDay()}`;
const KEEP_SECONDS = 60 * 60 * 24 * 8;

export function capacityResponse() {
  return NextResponse.json({ error: "We're at capacity for today. Please come back tomorrow." }, { status: 503 });
}

/** True while today's spend is under the budget. Throws if Redis can't say (callers fail closed). */
export async function underBudget(): Promise<boolean> {
  if (!limitsOn()) return true;
  return Number((await redis(["GET", spendKey()])) ?? 0) < DAILY_BUDGET_USD;
}

/** Adds `usd` to a day's spend (negative to give some back). Returns the new total. */
async function addSpend(usd: number, key = spendKey()): Promise<number> {
  const [total] = await redisTx([
    ["INCRBYFLOAT", key, usd.toFixed(6)],
    ["EXPIRE", key, KEEP_SECONDS, "NX"],
  ]);
  return Number(total);
}

/**
 * Reserves the estimate for one interview on `key` (spendKey()). False, with nothing
 * kept, if the budget was already used up. Throws if Redis can't say (callers fail closed).
 */
export async function reserveInterview(usd: number, key: string): Promise<boolean> {
  if (!limitsOn()) return true;
  const total = await addSpend(usd, key);
  if (total - usd < DAILY_BUDGET_USD) {
    alertLater(key);
    return true;
  }
  await refundInterview(usd, key);
  return false;
}

/** Gives back an interview's reservation (it never really started), on the day it was made. Never throws. */
export async function refundInterview(usd: number, key: string): Promise<void> {
  try {
    if (limitsOn()) await addSpend(-usd, key);
  } catch (err) {
    console.error("[budget] refund failed", err);
  }
}

/**
 * Swaps an interview's reservation for what its voice time really cost (Deepgram's
 * per-minute rate), on the day it was reserved. Once per interview: a second call
 * changes nothing. Releasing a slot settles at 0 seconds. Never throws.
 */
export async function settleInterview(interviewId: string, actualSeconds: number): Promise<"settled" | "already" | "not_found" | "off"> {
  try {
    if (!limitsOn()) return "off";
    const r = await getInterview(interviewId);
    if (!r) return "not_found";
    const actual = (Math.max(0, actualSeconds) / 60) * COST_RATES.deepgramVoicePerMinute;
    const first = await redis(["SET", `interview:${interviewId}:settled`, actual.toFixed(6), "NX", "EX", KEEP_SECONDS]);
    if (first !== "OK") return "already";
    await addSpend(actual - r.usd, r.spendKey);
    if (actual > r.usd) alertLater(r.spendKey);
    return "settled";
  } catch (err) {
    console.error("[budget] couldn't settle an interview", err);
    return "off";
  }
}

// What an interview through the voice relay really used: from its first Deepgram
// connection (any part, the first one wins) to its end. Billed per minute while a
// connection is open, so lobby time before it doesn't count.
const connectedKey = (interviewId: string) => `interview:${interviewId}:connected`;

/** Notes the interview's first Deepgram connection (the relay, on each part's open; only the first counts). Never throws. */
export async function markInterviewConnected(interviewId: string, at = Date.now()): Promise<void> {
  try {
    if (!redisEnabled) return;
    await redis(["SET", connectedKey(interviewId), String(at), "NX", "EX", KEEP_SECONDS]);
  } catch (err) {
    console.error("[budget] couldn't note the interview's start", err);
  }
}

/**
 * Settles an interview that has just ended (the relay's end paths): its voice time is
 * from markInterviewConnected to `endedAt`, or 0 if it never reached Deepgram. Once per
 * interview, whichever part or instance gets here first (settleInterview). If Redis
 * can't say when it connected, the reservation stays. Never throws.
 */
export async function settleEndedInterview(interviewId: string, endedAt = Date.now()): Promise<"settled" | "already" | "not_found" | "off"> {
  try {
    if (!limitsOn()) return "off";
    const connected = await redis(["GET", connectedKey(interviewId)]);
    const seconds = connected == null ? 0 : Math.max(0, endedAt - Number(connected)) / 1000;
    return await settleInterview(interviewId, seconds);
  } catch (err) {
    console.error("[budget] couldn't settle an interview", err);
    return "off";
  }
}

/** Adds what a Claude call cost. Never throws: the call already happened. */
export async function recordClaudeSpend(usage: ClaudeUsage): Promise<void> {
  try {
    if (!limitsOn()) return;
    const key = spendKey();
    await addSpend(claudeCost(usage), key);
    // Callers already run this in after(), past the response.
    await checkBudgetAlerts(key);
  } catch (err) {
    console.error("[budget] couldn't record spend", err);
  }
}

/**
 * Checks the alerts once the response has gone out (Next's after()), so a webhook
 * never delays a request and a reservation refunded later in the request never
 * counts. Outside a request (scripts) it runs right away.
 */
function alertLater(key: string) {
  try {
    after(() => checkBudgetAlerts(key));
  } catch {
    void checkBudgetAlerts(key);
  }
}

/** Alerts, once a day each, on every threshold the day's settled total has reached. Never throws. */
export async function checkBudgetAlerts(key = spendKey()): Promise<void> {
  try {
    const total = Number((await redis(["GET", key])) ?? 0);
    for (const share of ALERT_AT) {
      if (total < share * DAILY_BUDGET_USD) continue;
      // Once a day per threshold, however many instances see it together.
      if ((await redis(["SET", `${key}:alert:${share * 100}`, "1", "NX", "EX", KEEP_SECONDS])) !== "OK") continue;
      await sendAlert(
        share >= 1
          ? `Daily budget reached: about $${total.toFixed(2)} of $${DAILY_BUDGET_USD}. Interviews, resume reads and feedback are paused until midnight Eastern.`
          : `${share * 100}% of today's budget used: about $${total.toFixed(2)} of $${DAILY_BUDGET_USD}.`,
      );
    }
  } catch (err) {
    console.error("[budget] couldn't check alerts", err);
  }
}
