import { NextRequest, NextResponse } from "next/server";
import { ipQuotee, trackEvent, underDailyCap } from "@/lib/limits";

// Usage events only the browser knows about. Everything else is counted by the
// route that does the work (resume, session, feedback, waitlist).
const CLIENT_EVENTS = new Set(["interview_ended"] as const);
/** About one per interview a network can start, with room to spare; a loop can't inflate the counts. */
const EVENTS_PER_NETWORK = 200;

export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as { event?: unknown } | null;
  const event = body && typeof body === "object" ? body.event : undefined;
  if (typeof event !== "string" || !CLIENT_EVENTS.has(event as "interview_ended")) {
    return NextResponse.json({ error: "Unknown event." }, { status: 400 });
  }
  if (!(await underDailyCap("track", ipQuotee(req), EVENTS_PER_NETWORK))) return new NextResponse(null, { status: 429 });
  await trackEvent(event as "interview_ended");
  return new NextResponse(null, { status: 204 });
}
