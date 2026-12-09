import { NextRequest, NextResponse, after } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { ipQuotee, saveEmail, trackEvent, underDailyCap } from "@/lib/limits";
import { linkWaitlistEmail } from "@/lib/waitlist";
import { authEnabled } from "@/lib/authConfig";

export const runtime = "nodejs";

// Plenty for a campus behind one address; a loop can't fill Redis.
const SIGNUPS_PER_NETWORK = 50;
const SIGNUPS_PER_DAY = 2000;
const EMAIL = /^[^\s@<>()[\]\\,;:"]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as { email?: unknown; source?: unknown; verifiedProfile?: unknown } | null;
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Bad request." }, { status: 400 });
  const clean = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (clean.length > 200 || !EMAIL.test(clean)) {
    return NextResponse.json({ error: "Please enter a valid email." }, { status: 400 });
  }
  if (!(await underDailyCap("waitlist", ipQuotee(req), SIGNUPS_PER_NETWORK)) || !(await underDailyCap("waitlist", "all", SIGNUPS_PER_DAY))) {
    return NextResponse.json({ error: "Too many signups right now. Please try again tomorrow." }, { status: 429 });
  }
  try {
    await saveEmail(clean, {
      source: String(body.source ?? "unknown").slice(0, 40),
      verifiedProfile: body.verifiedProfile === true ? "yes" : "no",
    });
    after(() => trackEvent("waitlist_signup"));
    // Signed in: remember the email belongs to this account, so deleting the account removes it.
    const userId = authEnabled ? await auth().then((a) => a.userId, () => null) : null;
    if (userId) after(() => linkWaitlistEmail(userId, clean).catch((err) => console.error("[waitlist] link", err)));
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("[waitlist] couldn't save a signup", err instanceof Error ? err.message : "");
    return NextResponse.json({ error: "Couldn't save that. Please try again." }, { status: 500 });
  }
}
