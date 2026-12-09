import { NextRequest, NextResponse, after } from "next/server";
import { quoteeFor } from "@/lib/quota";
import { capacityResponse, recordClaudeSpend, underBudget } from "@/lib/budget";
import { busyResponse, takeDailyResumeRead, trackEvent, trackUpload, type UploadOutcome } from "@/lib/limits";
import { signProfile, signingReady } from "@/lib/profile";
import { readResume } from "@/lib/resumeReader";
import type { ClaudeUsage, ResumeProfile } from "@/lib/types";

export const runtime = "nodejs";
export const maxDuration = 60;

const MAX_BYTES = 5 * 1024 * 1024;

async function extractText(file: File): Promise<string> {
  const buf = new Uint8Array(await file.arrayBuffer());
  const name = file.name.toLowerCase();
  if (name.endsWith(".pdf") || file.type === "application/pdf") {
    const { extractText: pdfText, getDocumentProxy } = await import("unpdf");
    const pdf = await getDocumentProxy(buf);
    const { text } = await pdfText(pdf, { mergePages: true });
    return text;
  }
  if (name.endsWith(".docx")) {
    const mammoth = await import("mammoth");
    const { value } = await mammoth.extractRawText({ buffer: Buffer.from(buf) });
    return value;
  }
  throw new Error("Please upload a PDF or DOCX file.");
}

export async function POST(req: NextRequest) {
  // Without the signing secret in production, /api/session would refuse the profile:
  // say so before paying to read the resume.
  if (!signingReady()) {
    console.error("[resume] PROFILE_SIGNING_SECRET isn't set");
    return NextResponse.json({ error: "Resume reading isn't available right now." }, { status: 503 });
  }
  // Fails closed, like the interview limit: a Redis error or timeout is "busy", not "no limit".
  try {
    if (!(await underBudget())) return capacityResponse();
  } catch (err) {
    return busyResponse("resume", err);
  }
  let file: File | null = null;
  // Type, size and outcome only; the file name and content are never stored.
  const recordUpload = (outcome: UploadOutcome) => {
    const f = file;
    if (f) after(() => trackUpload(f, outcome));
  };
  try {
    const form = await req.formData();
    const field = form.get("file");
    if (!(field instanceof File)) {
      return NextResponse.json({ error: "No file uploaded." }, { status: 400 });
    }
    file = field;
    if (file.size > MAX_BYTES) {
      recordUpload("too_big");
      return NextResponse.json({ error: "That file is over 5 MB." }, { status: 413 });
    }

    const text = (await extractText(file)).replace(/\s+\n/g, "\n").trim().slice(0, 20000);
    if (text.length < 200) {
      after(() => trackEvent("resume_failed"));
      recordUpload("unreadable");
      return NextResponse.json(
        { error: "We couldn't read much text from that file. Is it a scanned image? Try exporting it as a PDF from Word or Google Docs." },
        { status: 422 },
      );
    }

    // A read only counts once the file turned out to be readable.
    let allowed: boolean;
    try {
      allowed = await takeDailyResumeRead((await quoteeFor(req)).who);
    } catch (err) {
      return busyResponse("resume", err);
    }
    if (!allowed) {
      return NextResponse.json({ error: "You've read a lot of resumes today. Try again tomorrow." }, { status: 429 });
    }

    // Checked and capped like /api/session will (lib/resumeReader.ts, lib/profile.ts).
    const { profile, usage } = await readResume(text, file.name);
    after(() => recordClaudeSpend(usage));

    if (!profile) {
      after(() => trackEvent("resume_failed"));
      recordUpload("no_topics");
      return NextResponse.json({ error: "We couldn't find anything to ask about. Is this a resume?" }, { status: 422 });
    }
    after(() => trackEvent("resume_read"));
    recordUpload("read");
    // usage (for the cost display) and the resume text (for the heatmap) ride along for the
    // browser, which keeps them apart from the profile. Neither is stored on the server.
    // The signature lets /api/session and the voice relay check the profile came from here.
    return NextResponse.json({ ...profile, signature: signProfile(profile), usage, resumeText: text } satisfies ResumeProfile & {
      signature: string;
      usage: ClaudeUsage;
      resumeText: string;
    });
  } catch (err) {
    console.error("[resume]", err);
    after(() => trackEvent("resume_failed"));
    recordUpload("error");
    const message = err instanceof Error && err.message.startsWith("Please") ? err.message : "Something went wrong reading your resume. Please try again.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
