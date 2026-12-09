import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { clerkClient } from "@clerk/nextjs/server";
import { authEnabled } from "@/lib/authConfig";
import { dbEnabled, deleteInterviews, listUserIds } from "@/lib/db";
import { pruneWaitlist } from "@/lib/waitlist";

// Daily cleanup, run by Vercel Cron (vercel.json), which sends
// "Authorization: Bearer $CRON_SECRET". It:
// - deletes saved interviews of accounts that no longer exist in Clerk, in case
//   the user.deleted webhook was never set up or a delivery was missed;
// - drops waitlist signups older than 12 months.

export const runtime = "nodejs";
export const maxDuration = 60;

function authorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const got = Buffer.from(req.headers.get("authorization") ?? "");
  const want = Buffer.from(`Bearer ${secret}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Deletes interviews whose user Clerk no longer has. Returns how many accounts were cleaned up. */
async function removeOrphans(): Promise<number> {
  if (!authEnabled || !dbEnabled || !process.env.CLERK_SECRET_KEY) return 0;
  // A development Clerk instance knows none of production's accounts.
  if (process.env.VERCEL_ENV === "production" && process.env.CLERK_SECRET_KEY.startsWith("sk_test_")) {
    throw new Error("CLERK_SECRET_KEY is a development key in production; not deleting anything.");
  }
  const ids = await listUserIds();
  if (ids.length === 0) return 0;
  const clerk = await clerkClient();
  const gone: string[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100);
    const { data } = await clerk.users.getUserList({ userId: batch, limit: 100 });
    const found = new Set(data.map((u) => u.id));
    gone.push(...batch.filter((id) => !found.has(id)));
  }
  // Every account missing usually means the wrong Clerk instance (say, development
  // keys against the production database), not that everyone left. Don't delete.
  if (gone.length === ids.length) {
    throw new Error(`Clerk has none of the ${ids.length} accounts with saved interviews; check CLERK_SECRET_KEY.`);
  }
  for (const id of gone) await deleteInterviews(id);
  return gone.length;
}

export async function GET(req: NextRequest) {
  if (!authorized(req)) return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  const result: Record<string, number | string> = {};
  try {
    result.orphanedAccounts = await removeOrphans();
  } catch (err) {
    console.error("[cron cleanup] interviews", err);
    result.interviewsError = err instanceof Error ? err.message : "failed";
  }
  try {
    result.waitlistEntriesDropped = await pruneWaitlist();
  } catch (err) {
    console.error("[cron cleanup] waitlist", err);
    result.waitlistError = err instanceof Error ? err.message : "failed";
  }
  const failed = "interviewsError" in result || "waitlistError" in result;
  return NextResponse.json({ ok: !failed, ...result }, { status: failed ? 500 : 200 });
}
