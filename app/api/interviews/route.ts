import { NextRequest, NextResponse, after } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { cleanInterview, dbEnabled, deleteInterview, deleteInterviews, saveInterview } from "@/lib/db";
import { accountQuotee, trackEvent, underDailyCap } from "@/lib/limits";
import { authEnabled } from "@/lib/authConfig";

// Saved interviews for the signed-in user. Saving needs an account; nothing
// here is reachable without one. Each user keeps their latest 500 (lib/db.ts).

const SAVES_PER_DAY = 100;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
    const { id, created } = await saveInterview(userId, interview);
    if (created) after(() => trackEvent("interview_saved"));
    return NextResponse.json({ ok: true, created, id });
  } catch (err) {
    console.error("[interviews] save", err);
    return NextResponse.json({ error: "Couldn't save this interview. Please try again." }, { status: 500 });
  }
}

/** DELETE ?id=<uuid> removes one interview; with no id, every saved interview. Only ever the caller's own. */
export async function DELETE(req: NextRequest) {
  if (!authEnabled) return NextResponse.json({ error: "Accounts aren't set up." }, { status: 503 });
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  const id = req.nextUrl.searchParams.get("id");
  if (id !== null && !UUID.test(id)) return NextResponse.json({ error: "Unknown interview." }, { status: 400 });
  if (!dbEnabled) return NextResponse.json({ ok: true, deleted: 0 });
  try {
    const deleted = id ? Number(await deleteInterview(userId, id)) : await deleteInterviews(userId);
    return NextResponse.json({ ok: true, deleted });
  } catch (err) {
    console.error("[interviews] delete", err);
    return NextResponse.json({ error: "Couldn't delete. Please try again." }, { status: 500 });
  }
}
