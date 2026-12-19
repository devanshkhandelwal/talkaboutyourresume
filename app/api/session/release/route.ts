import { NextRequest, NextResponse } from "next/server";
import { busyResponse } from "@/lib/limits";
import { isInterviewId, releaseInterview } from "@/lib/interviewRecord";
import { quoteeFor } from "@/lib/quota";

export const runtime = "nodejs";

/**
 * The browser returns an interview's daily slot when the mic was denied or the
 * voice connection failed within two minutes of /api/session. Once per interview,
 * only by whoever started it, and a few times a day at most (lib/interviewRecord.ts).
 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as { interviewId?: unknown; ownerToken?: unknown } | null;
  if (!isInterviewId(body?.interviewId)) return NextResponse.json({ error: "Bad request." }, { status: 400 });
  const { userId } = await quoteeFor(req);
  let result;
  try {
    result = await releaseInterview(body.interviewId, userId, body.ownerToken);
  } catch (err) {
    return busyResponse("release", err);
  }
  const status = { released: 200, not_found: 404, not_yours: 403, too_late: 409, already: 409, too_many: 429 }[result];
  return NextResponse.json({ result }, { status });
}
