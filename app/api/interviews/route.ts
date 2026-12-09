import { NextRequest, NextResponse, after } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { cleanInterview, dbEnabled, deleteInterviews, saveInterview } from "@/lib/db";
import { accountQuotee, trackEvent, underDailyCap } from "@/lib/limits";
import { authEnabled } from "@/lib/authConfig";

// Saved interviews for the signed-in user. Saving needs an account; nothing
// here is reachable without one. Each user keeps their latest 500 (lib/db.ts).

const SAVES_PER_DAY = 100;

export async function POST(req: NextRequest) {
  if (!authEnabled) return NextResponse.json({ error: "Accounts aren't set up." }, { status: 503 });
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "Sign in to save interviews." }, { status: 401 });
  if (!dbEnabled) return NextResponse.json({ error: "Saving isn't set up yet." }, { status: 503 });
  const interview = cleanInterview(await req.json().catch(() => null));
  if (!interview) return NextResponse.json({ error: "Nothing to save." }, { status: 400 });
  // Far more than anyone practices in a day; a loop can't fill the database.
  if (!(await underDailyCap("saves", accountQuotee(userId), SAVES_PER_DAY))) {
    return NextResponse.json({ error: "That's a lot of saving for one day. Try again tomorrow." }, { status: 429 });
  }
  try {
    const created = await saveInterview(userId, interview);
    if (created) after(() => trackEvent("interview_saved"));
    return NextResponse.json({ ok: true, created });
  } catch (err) {
    console.error("[interviews] save", err);
    return NextResponse.json({ error: "Couldn't save this interview. Please try again." }, { status: 500 });
  }
}

export async function DELETE() {
  if (!authEnabled) return NextResponse.json({ error: "Accounts aren't set up." }, { status: 503 });
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  if (!dbEnabled) return NextResponse.json({ ok: true, deleted: 0 });
  try {
    return NextResponse.json({ ok: true, deleted: await deleteInterviews(userId) });
  } catch (err) {
    console.error("[interviews] delete", err);
    return NextResponse.json({ error: "Couldn't delete your interviews. Please try again." }, { status: 500 });
  }
}
