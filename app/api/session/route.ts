import { NextRequest, NextResponse, after } from "next/server";
import { getInterviewer, INTERVIEWERS } from "@/lib/interviewers";
import { buildInterviewerPrompt, isInterviewMode, newNonce } from "@/lib/prompts";
import { buildAgentSettings } from "@/lib/agentSettings";
import { cleanProfile, verifyProfile } from "@/lib/profile";
import { screenQuestion } from "@/lib/screen";
import { busyResponse, envInt, giveBackDaily, interviewQuotaKey, takeDailyInterview, trackEvent } from "@/lib/limits";
import { newOwnerToken, recordInterview } from "@/lib/interviewRecord";
import { quoteeFor, signInRefusal } from "@/lib/quota";
import { INTERVIEW_COST_ESTIMATE_USD, capacityResponse, refundInterview, reserveInterview, spendKey } from "@/lib/budget";
import { createVoiceSession, relayAvailable } from "@/lib/voice/sessions";
import { directTokenTtl, grantDeepgramToken } from "@/lib/voice/token";
import type { ResumeProfile } from "@/lib/types";

export const runtime = "nodejs";

/**
 * Two ways to connect the browser to the interviewer:
 * - relay (app/api/voice): the server holds the Deepgram key, builds the Settings and
 *   enforces the time cap; nothing usable reaches the browser. Needs Redis and a
 *   platform that upgrades WebSockets (Vercel, or `vercel dev` locally).
 * - direct: a Deepgram token that lasts the interview, plus the Settings, go to the
 *   browser, which connects itself. Works with `next dev`, but a modified client can
 *   misuse the token (lib/voiceWatch.ts watches for that). Not on Vercel deployments
 *   unless ALLOW_DIRECT_VOICE=1.
 */
function relayMode(requested: boolean) {
  // Vercel deployments (Production and Preview) always use the relay: a direct token
  // lets a script open many Deepgram sessions with any Settings until it expires.
  // ALLOW_DIRECT_VOICE=1 is the escape hatch.
  if (!directAllowed()) return true;
  // Elsewhere (`next dev`, and `next start`, which can't upgrade WebSockets): VOICE_RELAY=1
  // sends every interview through the relay, VOICE_RELAY=0 turns it off, and unset it's
  // opt-in per interview (/interview?relay=1). Without Redis it falls back to direct.
  if (process.env.VOICE_RELAY === "0") return false;
  return (process.env.VOICE_RELAY === "1" || requested) && relayAvailable();
}

/**
 * Direct mode is for running locally. Vercel's Production and Preview deployments
 * (VERCEL_ENV, set by Vercel) allow it only with ALLOW_DIRECT_VOICE=1. A deployment
 * anywhere else should use the relay too: set VOICE_RELAY=1 and Upstash there.
 */
const onVercel = () => process.env.VERCEL_ENV === "production" || process.env.VERCEL_ENV === "preview";
const directAllowed = () => !onVercel() || process.env.ALLOW_DIRECT_VOICE === "1";

/**
 * Starts an interview: checks limits, builds the voice agent Settings (the
 * interviewer prompt never ships in client code), and returns how to connect:
 * a relay session, or a Deepgram token that lasts the interview plus the Settings.
 */
export async function POST(req: NextRequest) {
  const key = process.env.DEEPGRAM_API_KEY;
  if (!key) return NextResponse.json({ error: "Voice is not configured." }, { status: 500 });
  // A Vercel deployment never falls back to a direct token: without Redis, no interview.
  if (!directAllowed() && !relayAvailable()) {
    console.error("[session] the voice relay needs Upstash Redis; refusing to hand out a Deepgram token");
    return NextResponse.json({ error: "Interviews are unavailable right now. Please try again later." }, { status: 503 });
  }

  const { who, userId } = await quoteeFor(req);
  const refusal = await signInRefusal(userId, "start an interview");
  if (refusal) return refusal;

  let body: { profile?: unknown; profileSignature?: unknown; interviewerId?: string; questions?: unknown; retryTopic?: string; mode?: unknown; noResume?: unknown; relay?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Bad request." }, { status: 400 });
  }
  // No profile is fine: the resume may still be being read (the browser adds it to the
  // interview when it's done), or it couldn't be read and this is a general interview.
  // A profile that is sent must be a real one, checked and capped, as /api/resume signed it.
  let profile: ResumeProfile | null = null;
  if (body.profile != null) {
    profile = cleanProfile(body.profile);
    if (!profile) return NextResponse.json({ error: "Upload your resume first.", code: "resume_stale" }, { status: 400 });
    if (!verifyProfile(profile, body.profileSignature)) {
      // Also a resume read before signing was turned on: the lobby offers a fresh upload.
      return NextResponse.json({ error: "Your resume needs to be uploaded again before the interview.", code: "resume_stale" }, { status: 400 });
    }
  }
  if (!INTERVIEWERS.some((i) => i.id === body.interviewerId)) {
    return NextResponse.json({ error: "Unknown interviewer." }, { status: 400 });
  }

  const minutes = envInt("MAX_INTERVIEW_MINUTES", 15, 1);
  // The answer to retry comes back from the browser: untrusted text, so no tags, and the
  // prompt treats it as data (lib/prompts.ts).
  const retryTopic = typeof body.retryTopic === "string" ? body.retryTopic.replace(/</g, " less than ").replace(/>/g, " greater than ").replace(/\s+/g, " ").trim().slice(0, 300) || undefined : undefined;
  const sessionMinutes = retryTopic ? Math.min(4, minutes) : minutes;

  // The day's budget first (a refusal there costs nobody a slot), then the person's
  // limit. Both fail closed: a Redis error or timeout is "busy", not "no limit".
  // The estimate is for a full-length interview; a shorter session (a retry) reserves its share.
  const estimate = (INTERVIEW_COST_ESTIMATE_USD * sessionMinutes) / minutes;
  // Kept with the interview, so a refund or settlement after midnight hits the day it was reserved on.
  const spend = spendKey();
  const quotaKey = interviewQuotaKey(who, Boolean(retryTopic));
  // A call that times out may still have been applied. What happens then:
  // - the budget reservation is kept, not refunded: at worst the day's total runs one
  //   estimate high, which errs on the safe side for a spending cap;
  // - the person's slot is given back: at worst they get one extra interview, rather
  //   than losing one to a Redis hiccup.
  let quota: { allowed: boolean; key: string };
  let reserved = false;
  let takingSlot = false;
  try {
    if (!(await reserveInterview(estimate, spend))) return capacityResponse();
    reserved = true;
    takingSlot = true;
    quota = await takeDailyInterview(who, Boolean(retryTopic), quotaKey);
  } catch (err) {
    if (reserved) await refundInterview(estimate, spend);
    if (takingSlot) await giveBackDaily(quotaKey).catch(() => {});
    return busyResponse("session", err);
  }
  if (!quota.allowed) {
    await refundInterview(estimate, spend);
    return NextResponse.json(
      { error: retryTopic ? "You've hit today's limit for retries. Come back tomorrow!" : "You've hit today's limit for free practice interviews. Come back tomorrow!" },
      { status: 429 },
    );
  }
  // The interview couldn't be set up: it shouldn't count against anyone.
  const giveBack = async () => {
    await refundInterview(estimate, spend);
    await giveBackDaily(quota.key).catch((err) => console.error("[session] couldn't give the slot back", err));
  };

  // The browser can return the slot if the mic or connection fails at the start
  // (/api/session/release), and feedback is only written for an interview started here.
  const interviewId = crypto.randomUUID();
  // Proves the interview is this browser's, for feedback and release, whatever network it's on next.
  const owner = newOwnerToken();
  try {
    await recordInterview(interviewId, { quotaKey: quota.key, who: who.key, ownerHash: owner.hash, startedAt: Date.now(), usd: estimate, spendKey: spend });
  } catch (err) {
    await giveBack();
    return busyResponse("session", err);
  }

  const interviewer = getInterviewer(body.interviewerId);
  // Questions the candidate wants to practice: at most 5, each screened (lib/screen.ts).
  // The interviewer asks them out loud, so ones that fail are left out, and the page
  // is told why.
  const typed = Array.isArray(body.questions)
    ? body.questions.filter((q): q is string => typeof q === "string").map((q) => q.replace(/\s+/g, " ").trim()).filter(Boolean).slice(0, 5)
    : [];
  const rejected = typed.flatMap((q) => {
    const why = screenQuestion(q);
    return why ? [why] : [];
  });
  const questions = typed.filter((q) => !screenQuestion(q));
  // Without a resume, and none coming, the only interview left is the general one.
  const mode = !profile && body.noResume === true ? "general" : isInterviewMode(body.mode) ? body.mode : "mixed";
  // Marks the app's notes and the conversation in the prompt (lib/prompts.ts). Through
  // the relay it stays on the server, so a candidate can't say it.
  const nonce = newNonce();
  const prompt = buildInterviewerPrompt({
    interviewer,
    profile,
    noResume: body.noResume === true,
    questions,
    minutes: sessionMinutes,
    retryTopic,
    mode,
    nonce,
  });
  const greetings = retryTopic
    ? ["Welcome back. Let's take another pass at one of your answers."]
    : interviewer.greetings;

  const settings = buildAgentSettings({
    interviewer,
    prompt,
    greeting: greetings[Math.floor(Math.random() * greetings.length)],
  });

  let voice: { kind: "relay"; sessionId: string } | { kind: "direct"; token: string; settings: typeof settings; nonce: string };
  if (relayMode(body.relay === true)) {
    // The interview's own id, so a release can end the relay session (voice:{id}) too.
    const sessionId = interviewId;
    try {
      // The relay words its notes to the interviewer from these, not from the browser.
      await createVoiceSession(sessionId, { settings, startedAt: Date.now(), maxMs: sessionMinutes * 60_000, profile, questions: mode === "resume" ? [] : questions, mode, nonce });
    } catch (err) {
      console.error("[session] couldn't create the voice session", err);
      await giveBack();
      return NextResponse.json({ error: "Couldn't start the voice session. Please try again." }, { status: 502 });
    }
    voice = { kind: "relay", sessionId };
  } else {
    let access_token: string;
    try {
      access_token = await grantDeepgramToken(key, directTokenTtl(sessionMinutes));
    } catch (err) {
      console.error("[session] deepgram grant failed", err);
      await giveBack();
      return NextResponse.json({ error: "Couldn't start the voice session. Please try again." }, { status: 502 });
    }

    // Direct mode has the whole prompt anyway (it sends the Settings itself).
    voice = { kind: "direct", token: access_token, settings, nonce };
  }

  after(async () => {
    if (retryTopic) return trackEvent("retry_started");
    await trackEvent("interview_started");
    await trackEvent(`interviewer:${interviewer.id}`);
    await trackEvent(`mode:${mode}`);
    if (questions.length > 0) await trackEvent("custom_questions_used");
  });

  return NextResponse.json({
    voice,
    interviewId,
    ownerToken: owner.token,
    maxMinutes: sessionMinutes,
    interviewer: { id: interviewer.id, name: interviewer.name },
    // The practice questions the interviewer has, in order (the controller indexes them).
    questions: mode === "resume" ? [] : questions,
    ...(rejected.length
      ? { questionsDropped: `We left out ${rejected.length === 1 ? "one of your practice questions" : `${rejected.length} of your practice questions`}. ${rejected[0]}` }
      : {}),
  });
}
