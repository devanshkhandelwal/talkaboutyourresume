import { NextResponse } from "next/server";
import { sendAlert } from "./alerts";
import { claudeCost } from "./pricing";
import { easternDay, envNumber, limitsOn, redis, redisTx } from "./limits";
import type { ClaudeUsage } from "./types";

// A daily spending cap for the whole app, on top of the per-person limits: once
// today's estimated spend reaches DAILY_BUDGET_USD, interviews, resume reads and
// feedback answer 503 until midnight Eastern. Spend is a running total in Redis,
// `spend:YYYY-MM-DD`: each interview reserves an estimate when it starts (its voice
// time is billed by Deepgram and isn't known here), and resume reads and feedback
// add what their Claude call actually cost. Server only.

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
  const after = Number(total);
  if (usd > 0) await alertIfCrossed(after - usd, after);
  return after;
}

/**
 * Reserves the estimate for one interview on `key` (spendKey()). False, with nothing
 * kept, if the budget was already used up. Throws if Redis can't say (callers fail closed).
 */
export async function reserveInterview(usd: number, key: string): Promise<boolean> {
  if (!limitsOn()) return true;
  const after = await addSpend(usd, key);
  if (after - usd < DAILY_BUDGET_USD) return true;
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

/** Adds what a Claude call cost. Never throws: the call already happened. */
export async function recordClaudeSpend(usage: ClaudeUsage): Promise<void> {
  try {
    if (!limitsOn()) return;
    await addSpend(claudeCost(usage));
  } catch (err) {
    console.error("[budget] couldn't record spend", err);
  }
}

async function alertIfCrossed(before: number, after: number) {
  for (const share of ALERT_AT) {
    const line = share * DAILY_BUDGET_USD;
    if (before >= line || after < line) continue;
    // Once a day per threshold, however many instances cross it together.
    const first = await redis(["SET", `${spendKey()}:alert:${share * 100}`, "1", "NX", "EX", KEEP_SECONDS]).catch(() => null);
    if (first !== "OK") continue;
    await sendAlert(
      share >= 1
        ? `Daily budget reached: about $${after.toFixed(2)} of $${DAILY_BUDGET_USD}. Interviews, resume reads and feedback are paused until midnight Eastern.`
        : `${share * 100}% of today's budget used: about $${after.toFixed(2)} of $${DAILY_BUDGET_USD}.`,
    );
  }
}
