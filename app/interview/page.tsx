"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { SignInButton } from "@clerk/nextjs";
import { Avatar } from "@/components/Avatar";
import { authEnabled } from "@/lib/authConfig";
import { LiveCost, showCosts } from "@/components/LiveCost";
import { MicLevel } from "@/components/MicLevel";
import { costLedger } from "@/lib/cost";
import { MicCheck } from "@/lib/voice/level";
import { getInterviewer } from "@/lib/interviewers";
import { DEFAULT_POLICY, InterviewController, RETRY_POLICY, topicsOf } from "@/lib/interviewControl";
import { crisisLevel, isCrisisReply } from "@/lib/crisis";
import { ASKS_FOR_TIME, CLOSING_LINE, GOODBYE, RETRY_CLOSING_LINE, SILENCE, SILENCE_LINES, type InterviewMode } from "@/lib/prompts";
import { IDLE, pendingResume } from "@/lib/pendingResume";
import { store } from "@/lib/store";
import { InterviewAgent, type AgentStatus } from "@/lib/voice/agent";
import type { InterviewSession, ResumeProfile, TranscriptLine } from "@/lib/types";

/** What the interviewer's prompt knows about the resume: it has it, it's still coming, or it's not coming. */
type ResumeInPrompt = "yes" | "waiting" | "none";


type Phase = "lobby" | "starting" | "live" | "ending";

/** The app's own lines for a quiet candidate, to tell them apart from the interviewer's replies. */
const silenceLines = new Set<string>(Object.values(SILENCE_LINES));

/** Returns an interview's daily slot (app/api/session/release). keepalive: the page may be going away. */
function releaseSlot(interviewId: string | null, ownerToken: string | null) {
  if (!interviewId) return;
  void fetch("/api/session/release", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ interviewId, ownerToken }),
    keepalive: true,
  }).catch(() => {});
}

export default function InterviewPage() {
  const router = useRouter();
  const [profile, setProfile] = useState<ResumeProfile | null>(null);
  const [interviewerId, setInterviewerId] = useState("manager");
  const [questions, setQuestions] = useState<string[]>([]);
  const [retryTopic, setRetryTopic] = useState<string | undefined>();
  const [loaded, setLoaded] = useState(false);
  // The resume may still be being read when the interview starts (see app/setup/page.tsx).
  const pending = useSyncExternalStore(pendingResume.subscribe, pendingResume.get, () => IDLE);

  const [phase, setPhase] = useState<Phase>("lobby");
  const [status, setStatus] = useState<AgentStatus>("connecting");
  const [error, setError] = useState<string | null>(null);
  /** The saved resume was refused (edited, or read before profiles were signed): offer a fresh upload. */
  const [reupload, setReupload] = useState(false);
  /** The server wants an account (REQUIRE_SIGNIN): offer sign-in next to the error. */
  const [needSignIn, setNeedSignIn] = useState(false);
  const [lines, setLines] = useState<TranscriptLine[]>([]);
  const [muted, setMuted] = useState(false);
  const [captions, setCaptions] = useState(false);
  const [camera, setCamera] = useState(false);
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [canFullscreen, setCanFullscreen] = useState(false);
  const [privacyOpen, setPrivacyOpen] = useState(false);
  const [now, setNow] = useState(() => new Date());
  const [mouth, setMouth] = useState(0);
  const [micCheck, setMicCheck] = useState<"off" | "starting" | "on" | "error">("off");

  const agentRef = useRef<InterviewAgent | null>(null);
  const maxMsRef = useRef(0);
  /** Set when the interviewer ended the call itself (end_interview). */
  const endedByRef = useRef<InterviewSession["endedBy"]>(undefined);
  const linesRef = useRef<TranscriptLine[]>([]);
  const startedAt = useRef(0);
  /** From /api/session: names this interview for feedback, and for giving its slot back. */
  const interviewIdRef = useRef<string | null>(null);
  /** From /api/session: proves this browser started the interview, on any network. */
  const ownerTokenRef = useRef<string | null>(null);
  /** Set when the voice connection reported an error during the interview. */
  const voiceFailed = useRef(false);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const wrapping = useRef(false);
  /** Interviewer replies since the closing line, or null before it's been said. */
  const repliesAfterClose = useRef<number | null>(null);
  const saidGoodbye = useRef(false);
  /** The candidate may be in crisis: the app is saying CRISIS_LINE and ending (lib/crisis.ts). */
  const wellbeing = useRef(false);
  /** The candidate said something that may or may not be a crisis: check in on their next turn. */
  const checkIn = useRef(false);
  /** The close is due: it goes out when the candidate next answers (see closeAfterThisAnswer). */
  const timeUp = useRef(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const camStream = useRef<MediaStream | null>(null);
  const micCheckRef = useRef<MicCheck | null>(null);
  const controllerRef = useRef<InterviewController | null>(null);
  const resumeInPrompt = useRef<ResumeInPrompt>("yes");
  const modeRef = useRef<InterviewMode>("mixed");

  useEffect(() => {
    setProfile(store.getProfile());
    const s = store.getSetup();
    if (s) {
      setInterviewerId(s.interviewerId);
      setQuestions(s.questions ?? []);
    }
    // Only a retry this tab's results page set up; the URL just says "retry".
    const retry = new URLSearchParams(window.location.search).has("retry") ? store.getRetry() : null;
    if (retry) setRetryTopic(retry.slice(0, 300));
    setLoaded(true);
  }, []);

  // The resume finished being read (maybe after the interview began).
  useEffect(() => {
    if (pending.status === "idle") setProfile(store.getProfile());
  }, [pending.status]);

  // The interview started before the resume was read: give the interviewer the resume
  // when it's ready, or tell it there isn't one. Works with the direct connection and
  // the relay alike (the relay checks the resume's signature, writes the note itself and
  // carries it over its hand-offs).
  useEffect(() => {
    const agent = agentRef.current;
    if (phase !== "live" || !agent || resumeInPrompt.current !== "waiting" || wrapping.current || wellbeing.current) return;
    const ready = store.getProfile();
    if (ready) {
      resumeInPrompt.current = "yes";
      agent.addPrompt({ id: "resumeArrived", profile: ready, signature: store.getProfileSignature(), mode: modeRef.current });
      if (modeRef.current !== "general") controllerRef.current?.setTopics(topicsOf(ready));
    } else if (pending.status === "error") {
      resumeInPrompt.current = "none";
      modeRef.current = "general";
      agent.addPrompt({ id: "resumeFailed" });
    }
  }, [phase, profile, pending.status]);

  // Load the feedback screen ahead of time, so ending the interview switches instantly.
  useEffect(() => {
    router.prefetch("/feedback");
  }, [router]);

  // Track browser full screen (also changes when people press Esc).
  useEffect(() => {
    setCanFullscreen(Boolean(document.fullscreenEnabled));
    const onChange = () => setFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onChange);
    return () => {
      document.removeEventListener("fullscreenchange", onChange);
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    };
  }, []);

  // Wall clock only. No countdown, like a real interview.
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 10_000);
    return () => clearInterval(t);
  }, []);

  // Mouth follows the loudness of the interviewer's actual voice. Re-renders only
  // when the quantized openness changes, not every frame.
  useEffect(() => {
    if (phase !== "live") return;
    let raf = 0;
    let level = 0;
    let last = -1;
    const tick = () => {
      const target = agentRef.current?.outputLevel() ?? 0;
      level += (target - level) * (target > level ? 0.6 : 0.25);
      const q = Math.round(Math.min(1, level) * 5) / 5;
      if (q !== last) {
        last = q;
        setMouth(q);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [phase]);

  useEffect(() => () => micCheckRef.current?.stop(), []);

  async function startMicCheck() {
    setError(null);
    setMicCheck("starting");
    const check = new MicCheck();
    try {
      await check.start();
      micCheckRef.current = check;
      setMicCheck("on");
    } catch (err) {
      check.stop();
      setMicCheck("error");
      setError(
        err instanceof DOMException && err.name === "NotAllowedError"
          ? "We need microphone access for the interview. Allow it in your browser and try again."
          : "Couldn't open your microphone. Check that one is connected.",
      );
    }
  }

  const finish = useCallback(() => {
    if (phase === "ending") return;
    setPhase("ending");
    timers.current.forEach(clearTimeout);
    agentRef.current?.stop();
    camStream.current?.getTracks().forEach((t) => t.stop());
    // The connection failed before they said anything, early on: that interview didn't
    // really happen, so give its daily slot back (the server allows it for 2 minutes).
    if (voiceFailed.current && !linesRef.current.some((l) => l.role === "user") && Date.now() - startedAt.current < 2 * 60_000) {
      releaseSlot(interviewIdRef.current, ownerTokenRef.current);
    }
    store.setSession({
      interviewerId,
      interviewId: interviewIdRef.current ?? undefined,
      ownerToken: ownerTokenRef.current ?? undefined,
      retryTopic,
      startedAt: startedAt.current,
      endedAt: Date.now(),
      transcript: linesRef.current,
      voice: agentRef.current?.voiceStats(),
      endedBy: endedByRef.current,
    });
    store.setReport(null);
    // Anonymous count of finished calls; sendBeacon survives the page change.
    if (startedAt.current) navigator.sendBeacon?.("/api/track", new Blob([JSON.stringify({ event: "interview_ended" })], { type: "application/json" }));
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    router.push("/feedback");
  }, [phase, interviewerId, retryTopic, router]);

  const finishRef = useRef(finish);
  finishRef.current = finish;

  // Set when the page goes away, so a join() still starting doesn't carry on without it.
  const unmounted = useRef(false);
  useEffect(() => {
    // Reset on mount: React's development double-mount runs the cleanup once first.
    unmounted.current = false;
    return () => {
      unmounted.current = true;
      timers.current.forEach(clearTimeout);
      agentRef.current?.stop();
      camStream.current?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  function toggleFullscreen() {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    else void document.documentElement.requestFullscreen?.().catch(() => {});
  }

  async function join() {
    // The resume may not be done being read: the interview starts anyway and gets it when it is.
    const ready = store.getProfile();
    const reading = pendingResume.get().status === "reading";
    const failed = !ready && pendingResume.get().status === "error";
    if (!ready && !reading && !failed) return;
    resumeInPrompt.current = ready ? "yes" : reading ? "waiting" : "none";
    // With no resume and none coming, the only interview left is the general one.
    const mode: InterviewMode = failed ? "general" : (store.getSetup()?.mode ?? "mixed");
    modeRef.current = mode;
    // Full screen needs the click itself, so ask before anything async.
    if (document.fullscreenEnabled && !document.fullscreenElement) {
      void document.documentElement.requestFullscreen().catch(() => {});
    }
    setPrivacyOpen(false);
    // The interview opens its own mic stream.
    micCheckRef.current?.stop();
    micCheckRef.current = null;
    setMicCheck("off");
    setError(null);
    setNeedSignIn(false);
    voiceFailed.current = false;
    setPhase("starting");
    try {
      const res = await fetch("/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // ?relay=1 tries the server-side voice relay for this interview (rollout testing).
        body: JSON.stringify({ profile: ready, profileSignature: ready ? store.getProfileSignature() : null, noResume: failed, interviewerId, questions, retryTopic, mode, relay: new URLSearchParams(window.location.search).get("relay") === "1" }),
      });
      const data = await res.json();
      interviewIdRef.current = res.ok && typeof data.interviewId === "string" ? data.interviewId : null;
      ownerTokenRef.current = res.ok && typeof data.ownerToken === "string" ? data.ownerToken : null;
      // Left the page while the session was being set up: don't open the mic or a voice
      // session, and give the interview's slot back.
      if (unmounted.current) {
        releaseSlot(interviewIdRef.current, ownerTokenRef.current);
        return;
      }
      if (!res.ok && data.code === "resume_stale") {
        store.clearProfile();
        setReupload(true);
      }
      if (!res.ok) {
        if ((res.status === 401 || res.status === 403) && data.signIn) setNeedSignIn(true);
        throw new Error(data.error || "Couldn't start the interview.");
      }
      // Practice questions the server left out (lib/screen.ts); the rest go ahead.
      if (typeof data.questionsDropped === "string") setError(data.questionsDropped);
      const practice: string[] = Array.isArray(data.questions) ? data.questions.filter((q: unknown): q is string => typeof q === "string") : [];

      // The app decides when to move on and the model words it (lib/interviewControl.ts).
      // A retry digs into its one answer, at most two follow-ups, then closes.
      const persona = getInterviewer(interviewerId);
      const controller = new InterviewController(
        retryTopic
          ? { policy: RETRY_POLICY, practice: [], topics: [], retry: true }
          : {
              policy: persona.followUps ?? DEFAULT_POLICY,
              // The ones the interviewer's prompt has, as the server screened them.
              practice,
              topics: mode === "general" || !ready ? [] : topicsOf(ready),
              // The last five minutes: time to come back to an answer that stayed vague.
              nearEnd: () => maxMsRef.current > 0 && Date.now() - startedAt.current > maxMsRef.current - 5 * 60_000,
            },
      );

      controllerRef.current = controller;
      // Time's nearly up and the candidate is answering: the reply only acknowledges the
      // answer, then the closing line follows at the next pause (as a finished retry does).
      const closeAfterThisAnswer = () => {
        if (wrapping.current || wellbeing.current) return;
        wrapping.current = true;
        agentRef.current?.steer(controller.timeUp());
        agentRef.current?.closeAtNextPause({ id: "closing" }, "closing");
      };
      const agent = new InterviewAgent({
        onStatus: setStatus,
        onTurnStart: () => {
          if (wellbeing.current) return;
          // Too late for the reply already underway when it was said, so the next one checks in.
          if (checkIn.current && controller) {
            checkIn.current = false;
            agentRef.current?.steer(controller.checkIn());
            return;
          }
          if (wrapping.current || !controller) return;
          if (timeUp.current) return closeAfterThisAnswer();
          const steer = controller.beforeAnswer();
          if (steer) agentRef.current?.steer(steer);
          // A retry that's done (follow-ups spent, or they got flustered): the directive keeps this
          // reply to an acknowledgment, then the app closes instead of digging on.
          if (controller.closeDue) {
            wrapping.current = true;
            agentRef.current?.closeAtNextPause({ id: "closing" }, "retryClosing");
          }
        },
        onLine: (line) => {
          linesRef.current = [...linesRef.current, line];
          setLines(linesRef.current);
          // Checked in code on every line, not left to the model (see lib/crisis.ts): a clear
          // statement stops the interview, ambiguous wording gets a check-in. The interviewer's
          // own crisis reply stops it too, before its end_interview arrives (or is cancelled):
          // its "take care" isn't a goodbye, and no move-on line follows it.
          const level = line.role === "user" ? crisisLevel(line.content) : isCrisisReply(line.content) ? "high" : null;
          if (level === "high") agentRef.current?.wellbeingExit(line.role === "assistant");
          else if (level === "check") checkIn.current = true;
          if (wellbeing.current) return;
          // A silence nudge isn't a reply: keep it out of the controller and the close.
          if (line.role === "assistant" && silenceLines.has(line.content)) return;
          // "Give me a second" out loud gets the same long pause as the button.
          if (line.role === "user" && ASKS_FOR_TIME.test(line.content) && line.content.split(/\s+/).length <= 12) agentRef.current?.giveMoment();
          if (controller && !wrapping.current) {
            if (line.role === "user") controller.onCandidate(line.content);
            else controller.onInterviewer(line.content);
          }
          if (!wrapping.current || line.role !== "assistant" || saidGoodbye.current) return;
          if (GOODBYE.test(line.content)) {
            saidGoodbye.current = true;
            // Let the goodbye finish playing, with a cap in case its audio never ends.
            agentRef.current?.afterThisReply(() => finishRef.current());
            timers.current.push(setTimeout(() => finishRef.current(), 20_000));
          } else if (line.content === CLOSING_LINE || line.content === RETRY_CLOSING_LINE) {
            repliesAfterClose.current = 0;
          } else if (repliesAfterClose.current !== null && ++repliesAfterClose.current >= 2) {
            // Still no goodbye two replies after asking for their questions: say it for them.
            agentRef.current?.say("goodbye");
          }
        },
        onError: (msg) => {
          voiceFailed.current = true;
          setError(msg);
        },
        onVoiceTime: (ms) => costLedger.addVoiceMs(ms),
        onInterviewerEnded: (reason) => {
          endedByRef.current = { by: "interviewer", reason: wellbeing.current ? "wellbeing" : reason };
          finishRef.current();
        },
        // Latches: whatever ends the call from here (the agent, the End button), it's a wellbeing exit.
        onWellbeing: () => {
          wellbeing.current = true;
          endedByRef.current = { by: "interviewer", reason: "wellbeing" };
          controller?.stop();
          // No close, goodbye or time-up from here; the agent ends the call after CRISIS_LINE.
          timers.current.forEach(clearTimeout);
          timers.current = [];
        },
        onSilenceEnd: () => {
          endedByRef.current = { by: "interviewer", reason: "inactive" };
          finishRef.current();
        },
      });
      agent.watchSilence({
        ...SILENCE,
        line: (step, muted) => (step === "warn" ? "warn" : muted ? "nudgeMuted" : wrapping.current ? "nudgeClosing" : "nudge"),
      });
      agentRef.current = agent;
      // False if the page's cleanup stopped the agent while it was starting.
      if (!(await agent.start(data.voice)) || unmounted.current) {
        agent.stop();
        releaseSlot(interviewIdRef.current, ownerTokenRef.current);
        return;
      }
      costLedger.startInterview();
      startedAt.current = Date.now();
      setPhase("live");

      const maxMs = Number(data.maxMinutes) * 60_000;
      maxMsRef.current = maxMs;
      timers.current.push(
        setTimeout(() => {
          // A retry may have closed already (controller.closeDue).
          if (wrapping.current) return;
          // The app, not the model, decides when to close (see CLOSING_LINE in lib/prompts.ts),
          // but never right after a question: the reply to their current or next answer only
          // acknowledges it, then the closing line follows.
          timeUp.current = true;
          if (agent.candidateAnswering) closeAfterThisAnswer();
        }, Math.max(30_000, maxMs - 2 * 60_000)),
        // They haven't answered since: close at the next quiet moment after all.
        setTimeout(() => {
          if (wrapping.current || wellbeing.current) return;
          wrapping.current = true;
          agentRef.current?.closeAtNextPause({ id: "closing" }, "closing");
        }, Math.max(45_000, maxMs - 60_000)),
        setTimeout(() => finishRef.current(), maxMs),
      );
    } catch (err) {
      agentRef.current?.stop();
      agentRef.current = null;
      // Mic denied or the connection failed: this interview never ran, so it doesn't count.
      releaseSlot(interviewIdRef.current, ownerTokenRef.current);
      interviewIdRef.current = null;
      if (unmounted.current) return;
      const msg =
        err instanceof DOMException && err.name === "NotAllowedError"
          ? "We need microphone access for the interview. Allow it in your browser and try again."
          : err instanceof Error
            ? err.message
            : "Couldn't start the interview.";
      setError(msg);
      setPhase("lobby");
    }
  }

  function toggleMute() {
    const m = !muted;
    setMuted(m);
    agentRef.current?.setMuted(m);
  }

  async function toggleCamera() {
    if (camera) {
      camStream.current?.getTracks().forEach((t) => t.stop());
      camStream.current = null;
      setCamera(false);
      return;
    }
    try {
      camStream.current = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 400 } });
      setCamera(true);
    } catch {
      setError("Couldn't turn on your camera. You can keep going without it.");
    }
  }

  useEffect(() => {
    if (camera && videoRef.current && camStream.current) videoRef.current.srcObject = camStream.current;
  }, [camera]);

  function takeMoment() {
    agentRef.current?.say("moment");
    agentRef.current?.giveMoment();
  }

  if (!loaded) return null;

  // Nothing to go on: no resume, none being read, and no failed read to fall back from.
  const hasResume = Boolean(profile) || pending.status !== "idle" || Boolean(store.getProfile());
  if (!hasResume) {
    return (
      <main className="narrow" style={{ paddingTop: 64, paddingBottom: 64 }}>
        <h1 className="display h2">Upload your resume first</h1>
        <Link href="/" className="btn btn-dark" style={{ marginTop: 16 }}>
          Go to upload
        </Link>
      </main>
    );
  }

  const interviewer = getInterviewer(interviewerId);
  const speaking = status === "speaking";
  // Deepgram sends no "started speaking" event for the greeting, so also treat
  // any audible interviewer audio as talking.
  const voiceActive = speaking || mouth > 0;
  const statusText =
    phase === "starting" || status === "connecting"
      ? "Connecting..."
      : muted
        ? "Your mic is off"
        : status === "speaking"
          ? "Speaking"
          : status === "thinking"
            ? "Thinking"
            : "Listening";
  const recent = lines.slice(-2);
  // Call controls are the 1-bit card drawn in white on the black stage: filled
  // white when on, outlined when off. Labels never change; the icon (slashed
  // when off) and aria-pressed carry the state.
  const btn = (on: boolean): React.CSSProperties => ({
    minHeight: 48, padding: "0 16px", borderRadius: 8, display: "inline-flex", alignItems: "center", gap: 8,
    fontSize: 15, fontWeight: 600, cursor: "pointer",
    background: on ? "#fff" : "#000", color: on ? "#000" : "#fff",
    border: "2px solid #fff", boxShadow: "3px 3px 0 #fff",
  });

  return (
    // The interview is a full-window call stage, dark in both themes.
    <div style={{ position: "fixed", inset: 0, display: "flex", flexDirection: "column", background: "var(--inv-bg)", color: "var(--inv-ink)", overflow: "hidden" }}>
      <header style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: "8px 16px", padding: "16px 24px" }}>
        {phase === "lobby" ? (
          <Link href="/" className="wordmark" style={{ color: "var(--inv-ink)" }}>
            talkaboutyourresume
          </Link>
        ) : (
          <span className="wordmark" style={{ color: "var(--inv-ink)" }}>talkaboutyourresume</span>
        )}
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <span aria-label="Current time" style={{ fontVariantNumeric: "tabular-nums", fontWeight: 600, fontSize: "1.0625rem", whiteSpace: "nowrap" }}>
            {now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
          </span>
          {phase === "live" && showCosts() && <LiveCost voiceOpenedAt={() => agentRef.current?.voiceOpenedAt() ?? null} />}
          {canFullscreen && (
            <button
              type="button"
              onClick={toggleFullscreen}
              aria-pressed={fullscreen}
              aria-label="Full screen"
              title={fullscreen ? "Exit full screen (Esc)" : "Full screen"}
              style={{ width: 40, height: 40, borderRadius: 8, display: "inline-flex", alignItems: "center", justifyContent: "center", background: "#000", color: "#fff", border: "2px solid #fff", cursor: "pointer" }}
            >
              <FullscreenIcon on={fullscreen} />
            </button>
          )}
        </div>
      </header>

      <main aria-label="Interview" style={{ position: "relative", flex: "1 1 auto", minHeight: 0, overflowY: "auto", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 16, padding: "0 24px", textAlign: "center" }}>
        <span style={{ position: "relative", borderRadius: "50%", boxShadow: "0 0 0 3px #000, 0 0 0 5px #fff" }}>
          <span aria-hidden className={`speaking-ring${voiceActive ? " on" : ""}`} />
          <Avatar character={interviewer.id} size={160} talking={voiceActive} open={mouth} />
        </span>
        <p className="display" style={{ fontSize: "1.5rem" }}>{interviewer.name}</p>

        {phase === "lobby" ? (
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 14 }}>
            <p style={{ margin: 0, color: "var(--inv-ink-3)", maxWidth: 420 }}>
              {retryTopic ? "A short retry of one answer." : "Your interviewer is ready."} Find a quiet spot and use headphones if you can.
            </p>
            {pending.status === "error" && !profile && (
              <p role="status" style={{ margin: 0, color: "var(--inv-ink-2)", maxWidth: 420, fontSize: 14 }}>
                We couldn&apos;t read your resume, so you&apos;ll get general questions.
              </p>
            )}
            <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "center", gap: 8 }}>
              {micCheck === "on" ? (
                <span style={{ ...btn(false), cursor: "default", fontWeight: 500, boxShadow: "none" }}>
                  <MicLevel read={() => micCheckRef.current?.level() ?? 0} />
                  Say something. The bars should move.
                </span>
              ) : (
                <button type="button" onClick={startMicCheck} disabled={micCheck === "starting"} style={btn(false)}>
                  <MicIcon on />
                  {micCheck === "starting" ? "Opening your mic..." : "Test your mic"}
                </button>
              )}
              <button type="button" onClick={toggleCamera} aria-pressed={camera} style={btn(camera)}>
                <CameraIcon on={camera} />
                {camera ? "Camera on" : "Turn on camera"}
              </button>
            </div>
            {/* The one primary action here: brand blue, so it outranks the white "on" toggles. */}
            <button className="btn btn-accent" style={{ minHeight: 56, fontSize: 18, padding: "0 28px", borderColor: "#fff", boxShadow: "3px 3px 0 #fff" }} onClick={join}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <rect x="3" y="6" width="13" height="12" rx="2" />
                <path d="M16 10l5-3v10l-5-3" />
              </svg>
              Join interview
            </button>
            <div style={{ position: "relative" }}>
              <p style={{ margin: 0, maxWidth: 420, fontSize: 13, color: "var(--inv-ink-3)" }}>
                Your voice streams through our server to Deepgram to run the call. A recording is saved on this device only. If anyone else is in the room, let them know.{" "}
                <button
                  type="button"
                  aria-expanded={privacyOpen}
                  aria-controls="privacy-card"
                  onClick={() => setPrivacyOpen((o) => !o)}
                  style={{ padding: 0, border: 0, background: "none", color: "var(--inv-ink-2)", textDecoration: "underline", font: "inherit", cursor: "pointer" }}
                >
                  Privacy
                </button>
              </p>
              {privacyOpen && <PrivacyCard onClose={() => setPrivacyOpen(false)} />}
            </div>
          </div>
        ) : (
          <p style={{ margin: 0, display: "inline-flex", alignItems: "center", gap: 8, fontSize: 15, color: "var(--inv-ink-2)" }} aria-live="polite">
            <span style={{ width: 10, height: 10, borderRadius: "50%", background: muted ? "var(--inv-ink-3)" : "#3dd6b8" }} />
            {statusText}
            {phase === "live" && !muted && <MicLevel read={() => agentRef.current?.inputLevel() ?? 0} />}
          </p>
        )}

        {camera && (
          // Picture-in-picture self view, the same element in the lobby and the call so it never restarts.
          <video
            ref={videoRef}
            autoPlay
            muted
            playsInline
            aria-label="Your camera"
            style={{ position: "absolute", right: 24, bottom: 16, width: "clamp(132px, 22vw, 280px)", aspectRatio: "16 / 10", objectFit: "cover", borderRadius: 8, border: "2px solid #fff", transform: "scaleX(-1)", background: "#000", boxShadow: "3px 3px 0 #fff" }}
          />
        )}
      </main>

      <footer style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 12, padding: "12px 24px 24px" }}>
        {captions && recent.length > 0 && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6, alignItems: "center", textAlign: "center", width: "100%" }}>
            {recent.map((l, i) => (
              <p key={lines.length - recent.length + i} style={{ margin: 0, maxWidth: 720, padding: "8px 14px", borderRadius: 8, border: `2px solid ${l.role === "assistant" ? "#fff" : "#5f636b"}`, background: "#000", fontSize: 15 }}>
                <strong>{l.role === "assistant" ? "Interviewer" : "You"}:</strong> {l.content}
              </p>
            ))}
          </div>
        )}

        {error && (
          <p className="error" role="alert" style={{ margin: 0, maxWidth: 560 }}>
            {error}
          </p>
        )}
        {reupload && phase === "lobby" && (
          <Link href="/" className="btn btn-light btn-sm">
            Upload your resume again
          </Link>
        )}
        {needSignIn && authEnabled && phase === "lobby" && (
          <SignInButton mode="modal">
            <button type="button" style={btn(false)}>
              Sign in
            </button>
          </SignInButton>
        )}

        {phase === "live" && (
          <div role="toolbar" aria-label="Interview controls" style={{ display: "flex", flexWrap: "wrap", justifyContent: "center", gap: 10 }}>
            <button type="button" style={btn(!muted)} aria-pressed={!muted} onClick={toggleMute}>
              <MicIcon on={!muted} />
              Mic
            </button>
            <button type="button" style={btn(camera)} aria-pressed={camera} onClick={toggleCamera}>
              <CameraIcon on={camera} />
              Camera
            </button>
            <button type="button" style={btn(captions)} aria-pressed={captions} onClick={() => setCaptions((c) => !c)}>
              <CaptionsIcon />
              Captions
            </button>
            <button type="button" style={btn(false)} onClick={takeMoment}>
              Give me a moment
            </button>
            {confirmEnd ? (
              <span style={{ display: "inline-flex", gap: 8 }}>
                <button type="button" onClick={finish} style={{ ...btn(false), background: "#e5484d", color: "#fff" }}>
                  End and get feedback
                </button>
                <button type="button" onClick={() => setConfirmEnd(false)} style={btn(false)}>
                  Keep going
                </button>
              </span>
            ) : (
              <button type="button" onClick={() => setConfirmEnd(true)} style={{ ...btn(false), background: "#e5484d", color: "#fff" }}>
                <EndIcon />
                End
              </button>
            )}
          </div>
        )}
      </footer>
    </div>
  );
}

/** A short privacy summary that opens right where it's asked for. Esc or a click outside closes it. */
function PrivacyCard({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    ref.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    const onDown = (e: PointerEvent) => {
      const target = e.target as Element;
      // The Privacy link toggles the card itself; let its click handle that.
      if (target.closest('[aria-controls="privacy-card"]')) return;
      if (ref.current && !ref.current.contains(target)) onClose();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown);
    };
  }, [onClose]);

  return (
    <div
      ref={ref}
      id="privacy-card"
      role="dialog"
      aria-label="Privacy"
      tabIndex={-1}
      className="privacy-card"
      style={{ position: "absolute", bottom: "calc(100% + 10px)", left: "50%", width: "min(380px, calc(100vw - 32px))", padding: 20, borderRadius: 10, background: "#fff", color: "#000", border: "2px solid #000", textAlign: "left", outline: "none", zIndex: 10 }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: 10 }}>
        <p style={{ margin: 0, fontWeight: 600, fontSize: 16 }}>Your privacy</p>
        <button type="button" onClick={onClose} aria-label="Close" style={{ width: 32, height: 32, borderRadius: 8, border: "2px solid #000", background: "#fff", color: "#000", cursor: "pointer", display: "inline-flex", alignItems: "center", justifyContent: "center" }}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden>
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      </div>
      <ul style={{ margin: 0, paddingLeft: 18, display: "flex", flexDirection: "column", gap: 8, fontSize: 14, lineHeight: 1.45, color: "#33363d" }}>
        <li>Your voice streams through our server to Deepgram to run this call. Deepgram sends the conversation and parts of your resume to Anthropic&apos;s Claude, which plays the interviewer. We opt out of Deepgram using it to improve their models.</li>
        <li>During the call our server keeps the conversation so the interviewer can follow it, and deletes it when the call ends.</li>
        <li>The recording stays in this browser tab so you can replay or download it. It isn&apos;t uploaded to us.</li>
        <li>After the call, the transcript goes to Anthropic to write your feedback. We don&apos;t keep the full transcript or your resume.</li>
        <li>If you&apos;re signed in, your score and feedback are saved to your profile when the results load. You can remove it there or from your profile.</li>
        <li>If anyone else is in the room, they may be heard. Let them know first.</li>
        <li>Nothing is shared with employers.</li>
      </ul>
      <a href="/privacy" target="_blank" rel="noopener" style={{ display: "inline-block", marginTop: 12, fontSize: 13, color: "#1f3fd1" }}>
        Full privacy page (opens a new tab)
      </a>
    </div>
  );
}

const ICON = { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true } as const;

function MicIcon({ on }: { on: boolean }) {
  return (
    <svg {...ICON}>
      <path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3z" />
      <path d="M19 11a7 7 0 0 1-14 0" />
      <path d="M12 18v3" />
      {!on && <path d="M4 4l16 16" />}
    </svg>
  );
}

function CameraIcon({ on }: { on: boolean }) {
  return (
    <svg {...ICON}>
      <rect x="3" y="6" width="13" height="12" rx="2" />
      <path d="M16 10l5-3v10l-5-3" />
      {!on && <path d="M3 3l18 18" />}
    </svg>
  );
}

function CaptionsIcon() {
  return (
    <svg {...ICON}>
      <rect x="3" y="5" width="18" height="14" rx="3" />
      <path d="M10 10.5a2 2 0 1 0 0 3" />
      <path d="M16 10.5a2 2 0 1 0 0 3" />
    </svg>
  );
}

function FullscreenIcon({ on }: { on: boolean }) {
  return (
    <svg {...ICON}>
      {on ? <path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" /> : <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />}
    </svg>
  );
}

function EndIcon() {
  return (
    <svg {...ICON}>
      <path d="M3 15.5c5-4.7 13-4.7 18 0l-2.2 2.6-3.6-1.4v-2.6c-2.1-.6-4.3-.6-6.4 0v2.6l-3.6 1.4z" />
    </svg>
  );
}
