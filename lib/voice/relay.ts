import type { RawData, WebSocket as ClientSocket } from "ws";
import { AGENT_URL } from "@/lib/agentSettings";
import { markInterviewConnected, settleEndedInterview } from "@/lib/budget";
import { directiveForSpec, topicsOf, type SteerSpec } from "@/lib/interviewControl";
import { cleanProfile, verifyProfile } from "@/lib/profile";
import { APP_LINES, isAppLineId, isPromptAdditionId, promptAdditionText, thinkPrompt, type AppLineId, type PromptAdditionId } from "@/lib/prompts";
import type { ResumeProfile } from "@/lib/types";
import {
  appendHistory,
  claimPart,
  endVoiceSession,
  getVoiceSession,
  leaseStatus,
  MAX_HISTORY,
  readExtras,
  readHistory,
  releasePart,
  sessionDeadline,
  setVoiceSessionEnding,
  writeExtras,
  type HistoryLine,
  type SessionExtras,
} from "./sessions";

// The voice relay: the browser talks to this server, and this server talks to
// Deepgram with the real API key. That puts the interview's limits on the server:
// - the time cap (from the session record, not the browser's clock),
// - which Settings are used (built by /api/session; the browser can't swap the
//   model or voice),
// - which messages reach Deepgram (an allowlist),
// - every word the app puts in the interviewer's mouth or prompt: the browser
//   names a line, a prompt addition or a move-on by id (RelaySay, RelayPrompt,
//   RelaySteer) and the server builds the text from its own strings and the
//   session record, so no browser text is spoken or added to the prompt.
// A Vercel Function can stay open for 5 minutes on the Hobby plan, so a long
// interview is a chain of connections ("parts"). Before one runs out, the browser
// opens the next part and switches over at a pause (see lib/voice/agent.ts). The
// relay keeps the conversation and the prompt additions in the session store, and
// a new part replays them to Deepgram (agent.context and the prompt).

/** Close codes the browser understands. */
export const RELAY_CLOSE = {
  notFound: 4404,
  timeUp: 4408,
  superseded: 4409,
  badStart: 4400,
  upstream: 4502,
  partLimit: 4000,
  tooMuch: 4429,
  ended: 4410,
} as const;

/** What the browser sends first on each connection. No text: the relay has the conversation. */
export type RelayStart = { type: "RelayStart" };
/** Have the interviewer say one of the app's lines (APP_LINES in lib/prompts.ts). */
export type RelaySay = { type: "RelaySay"; id: AppLineId };
/**
 * Add one of the app's notes to the prompt, each at most once per interview. The
 * resume arriving late carries the profile and /api/resume's signature, checked here.
 */
export type RelayPrompt = { type: "RelayPrompt"; id: PromptAdditionId; profile?: ResumeProfile; signature?: string | null };
/** Refresh the conversation in the prompt, with a move-on directive for the next reply or none. */
export type RelaySteer = { type: "RelaySteer"; steer: SteerSpec | null };

// Messages the browser may send on to Deepgram. Settings, UpdateThink and
// UpdateSpeak are not here: they would let a client pick a pricier model.
// InjectAgentMessage and UpdatePrompt are not either: they carry text, so they come as
// RelaySay and RelayPrompt, and the relay writes the text. Directives come as
// RelaySteer, and the relay builds the UpdateThink itself. A FunctionCallResponse is
// written by the relay too (FUNCTION_REPLIES): the browser only says which call it answers.
const ALLOWED = new Set(["KeepAlive", "FunctionCallResponse"]);
// The fields each message keeps: the relay sends Deepgram a copy with only these,
// all strings, never the browser's own object. (extraAllowed in tests: InjectUserMessage.)
const FIELDS: Record<string, string[]> = {
  KeepAlive: [],
  InjectUserMessage: ["content"],
};
/** The answer to each client-side function call, as the browser gives it in direct mode (lib/voice/agent.ts). */
const FUNCTION_REPLIES: Record<string, string> = {
  end_interview: "The interview has ended. Say nothing more.",
  unknown: "Unknown function.",
};
const MAX_TEXT = 4000;
// What one browser connection may send. Real use is a KeepAlive every 8 s, a
// RelaySteer per turn and the odd line, plus mic audio: 16 kHz, 16-bit mono is
// 32,000 bytes a second. Past a limit frames are dropped; keep at it and it's closed.
const TEXT_PER_S = 10;
const TEXT_BURST = 20;
const AUDIO_BYTES_PER_S = 48_000;
const AUDIO_BURST_BYTES = 160_000;
const MAX_AUDIO_FRAME = 64 * 1024;
/** Any text frame, RelayStart included (it carries no conversation; the relay has it). A RelayPrompt with a profile is a few KB. */
const MAX_TEXT_FRAME = 64 * 1024;
/** What may wait for Deepgram to connect. */
const MAX_PENDING = 200;
const MAX_PENDING_BYTES = 256 * 1024;
/** Frames over the rate or size limits within DROP_WINDOW_MS before the connection is closed. */
const MAX_DROPPED = 100;
const DROP_WINDOW_MS = 10_000;
/**
 * Audio over the rate is dropped, and only closes the connection if it keeps coming
 * this long: a browser catching up after a Wi-Fi stall sends a burst for a few
 * seconds, and that isn't abuse.
 */
const AUDIO_OVER_RATE_MS = 60_000;
const MAX_HISTORY_CHARS = 60_000;
const START_TIMEOUT_MS = 10_000;
/** How often a connection checks whether a newer part replaced it. */
const SUPERSEDE_CHECK_MS = 15_000;
/**
 * How long an older part may overlap a newer one before it's closed. The browser
 * opens the next part 225 s into a connection and switches at a quiet moment, by
 * 275 s at the latest (lib/voice/agent.ts), so up to about 50 s after the newer part
 * claimed; closing sooner cut long answers off. HANDOVER_MS in sessions.ts covers this.
 */
const OVERLAP_MS = 60_000;
/** After end_interview: how long to wait at least, and at most (longer for the wellbeing exit). */
const END_GRACE_MS = 8_000;
const END_MAX_MS = 30_000;
const END_MAX_WELLBEING_MS = 90_000;
/**
 * The wellbeing exit: the browser asks for the crisis line (RelaySay) once the model's
 * reply has played on its side. If it hasn't within this long after that, end as usual.
 */
const CRISIS_LINE_WAIT_MS = 15_000;
/** The wellbeing exit's lines (lib/crisis.ts): the interview ends once one has played. */
const CRISIS_LINE_IDS: readonly AppLineId[] = ["crisis", "crisisNextScreen"];
/** After the closing line has played, before closing. */
const END_AFTER_AUDIO_MS = 2_000;
/** The interviewer's voice if the Settings don't say: 24 kHz, 16-bit mono (see buildAgentSettings). */
const OUTPUT_BYTES_PER_MS = 48;

export type RelayOptions = {
  sessionId: string;
  part: number;
  apiKey: string;
  /** Longest one connection may stay open (the platform's function limit, minus a margin). */
  connectionMs: number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
  /** Extra message types to pass through; tests use InjectUserMessage to "speak". */
  extraAllowed?: string[];
};

/** Relays one browser connection to a new Deepgram session until either side closes. */
export async function runRelay(client: ClientSocket, o: RelayOptions): Promise<void> {
  const log = o.log ?? ((msg, data) => console.log(`[relay] ${msg}`, data ?? ""));
  const allowed = o.extraAllowed?.length ? new Set([...ALLOWED, ...o.extraAllowed]) : ALLOWED;
  const openedAt = Date.now();
  /** This socket's id in the session's lease (see claimPart). */
  const conn = crypto.randomUUID();
  let claimed = false;
  /**
   * Set once this connection is over (the browser left, or the relay closed it).
   * Checked after every await: anything still to come, Deepgram included, is skipped.
   */
  let closed = false;
  const close = (code: number, reason: string) => {
    if (client.readyState === client.OPEN || client.readyState === client.CONNECTING) client.close(code, reason);
  };
  /** Closes Deepgram here, not when the browser gets round to acknowledging the close. */
  const shutdown = (code: number, reason: string) => {
    closed = true;
    if (upstream && upstream.readyState <= WebSocket.OPEN) upstream.close(1000);
    close(code, reason);
  };
  const fail = (code: number, description: string) => {
    if (client.readyState === client.OPEN) client.send(JSON.stringify({ type: "RelayError", code, description }));
    shutdown(code, description.slice(0, 120));
  };
  /**
   * The interview is over: swap its budget reservation for the voice time it really
   * used (lib/budget.ts). Once per interview, whichever part or instance gets here
   * first; never waits on anything closing and never throws.
   */
  const settle = () =>
    void settleEndedInterview(o.sessionId).then((result) => {
      if (result === "settled") log("settled the interview's budget", { session: o.sessionId.slice(0, 8), part: o.part });
    });
  // After this part's last history writes, so the last part's release (which deletes the
  // conversation) isn't followed by a write that brings it back.
  const release = () =>
    void writes
      .then(() => releasePart(o.sessionId, conn))
      // 3: the last connection closed, so the interview is over (see releasePart).
      .then((result) => result === 3 && settle())
      .catch((err) => log("couldn't release the lease", { error: String(err) }));

  // Buffer what the browser sends until Deepgram is ready.
  const pending: { data: RawData; isBinary: boolean }[] = [];
  let upstream: WebSocket | null = null;
  let startMsg: RelayStart | null = null;
  /** A later part catching up on the session store (catchUp), once; settled for part 0. */
  let caughtUp: Promise<void> | null = null;
  /** Client-side function calls Deepgram made on this connection and the browser hasn't answered: id → name. */
  const requested = new Map<string, string>();
  let resolveStart: (() => void) | null = null;
  const started = new Promise<void>((r) => (resolveStart = r));

  const takeText = tokenBucket(TEXT_PER_S, TEXT_BURST);
  const takeAudio = tokenBucket(AUDIO_BYTES_PER_S, AUDIO_BURST_BYTES);
  let dropped = 0;
  let droppedSince = 0;
  let loggedDrop = false;
  let pendingBytes = 0;
  /**
   * Drops a frame over a limit; closes the connection if it keeps happening (more
   * than MAX_DROPPED in a window). A full queue only drops: a browser catching up
   * after a network stall isn't abusing anything.
   */
  let overRateSince = 0;
  let lastOverRate = 0;
  const drop = (why: string) => {
    if (!loggedDrop) log("dropping frames", { session: o.sessionId.slice(0, 8), part: o.part, why });
    loggedDrop = true;
    if (why === "queue") return;
    if (why === "audio-rate") {
      const now = Date.now();
      // A new run of over-rate audio if the last one ended more than 5 s ago.
      if (now - lastOverRate > 5_000) overRateSince = now;
      lastOverRate = now;
      if (now - overRateSince > AUDIO_OVER_RATE_MS) {
        log("audio over the rate for a minute; closing", { session: o.sessionId.slice(0, 8), part: o.part });
        shutdown(RELAY_CLOSE.tooMuch, "Too much data.");
      }
      return;
    }
    const now = Date.now();
    if (now - droppedSince > DROP_WINDOW_MS) {
      dropped = 0;
      droppedSince = now;
    }
    if (++dropped > MAX_DROPPED) {
      log("too much from the browser; closing", { session: o.sessionId.slice(0, 8), part: o.part, why });
      shutdown(RELAY_CLOSE.tooMuch, "Too much data.");
    }
  };

  client.on("message", (data, isBinary) => {
    if (closed) return;
    const size = Array.isArray(data) ? data.reduce((n, b) => n + b.byteLength, 0) : data.byteLength;
    if (isBinary) {
      if (size > MAX_AUDIO_FRAME) return drop("audio");
      if (!takeAudio(size)) return drop("audio-rate");
    } else if (size > MAX_TEXT_FRAME || !takeText()) {
      return drop("text");
    }
    if (!startMsg) {
      if (isBinary) return;
      try {
        const msg = JSON.parse(data.toString());
        if (msg?.type === "RelayStart") {
          startMsg = msg as RelayStart;
          resolveStart?.();
        }
      } catch {
        // ignore until a valid RelayStart arrives
      }
      return;
    }
    if (upstream?.readyState === WebSocket.OPEN) forward(data, isBinary);
    else if (pending.length < MAX_PENDING && pendingBytes + size <= MAX_PENDING_BYTES) {
      pending.push({ data, isBinary });
      pendingBytes += size;
    } else drop("queue");
  });

  const stats = { audioUpBytes: 0, audioDownBytes: 0, turns: 0, latencies: [] as number[] };
  const forward = (data: RawData, isBinary: boolean) => {
    if (!upstream || upstream.readyState !== WebSocket.OPEN) return;
    if (isBinary) {
      const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      stats.audioUpBytes += buf.byteLength;
      upstream.send(buf);
      return;
    }
    let msg: { type?: string; message?: string; prompt?: string; content?: string; id?: unknown; steer?: unknown; profile?: unknown; signature?: unknown };
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "RelaySteer") return void steer(msg.steer);
    if (msg.type === "RelaySay") {
      if (!isAppLineId(msg.id)) return;
      upstream.send(JSON.stringify({ type: "InjectAgentMessage", message: APP_LINES[msg.id] }));
      if (CRISIS_LINE_IDS.includes(msg.id)) crisisAsked();
      return;
    }
    if (msg.type === "RelayPrompt") return void addPrompt(msg.id, msg.profile, msg.signature);
    if (msg.type === "FunctionCallResponse") {
      // The relay's own reply, once, for a call Deepgram made; the browser's content goes
      // nowhere (it would be text into the model).
      const name = typeof msg.id === "string" ? requested.get(msg.id) : undefined;
      if (name === undefined) return;
      requested.delete(msg.id as string);
      upstream.send(JSON.stringify({ type: "FunctionCallResponse", id: msg.id, name, content: name === "end_interview" ? FUNCTION_REPLIES.end_interview : FUNCTION_REPLIES.unknown }));
      return;
    }
    if (!msg.type || !allowed.has(msg.type)) return;
    const out = rebuild(msg as Record<string, unknown>);
    if (out) upstream.send(JSON.stringify(out));
  };

  // RelaySteer: the stored think config, the prompt additions, the conversation, and at
  // most one directive, which the server words from the session's own practice
  // questions and resume topics.
  const steer = async (spec: unknown) => {
    await catchUp();
    const directive = spec ? directiveForSpec(spec, session!.questions ?? [], topics()) : null;
    if (closed || upstream?.readyState !== WebSocket.OPEN) return;
    const prompt = thinkPrompt(baseThink.prompt, appended, history, directive, session!.nonce);
    upstream.send(JSON.stringify({ type: "UpdateThink", think: { ...baseThink, prompt } }));
  };

  // RelayPrompt: each addition once per interview; the resume or "no resume" only for an
  // interview that started without one, and the resume only as /api/resume signed it.
  const addPrompt = async (id: unknown, rawProfile: unknown, signature: unknown) => {
    // First what the previous part added, so this one's write doesn't drop it.
    await catchUp();
    if (closed || !isPromptAdditionId(id) || extras.prompts.includes(id) || upstream?.readyState !== WebSocket.OPEN) return;
    if (id !== "closing" && (session!.profile || extras.prompts.some((p) => p !== "closing"))) return;
    if (id === "resumeArrived") {
      const profile = cleanProfile(rawProfile);
      if (!profile || !verifyProfile(profile, signature)) return log("refused a resume that didn't check out", { session: o.sessionId.slice(0, 8) });
      extras.profile = profile;
    }
    extras.prompts.push(id);
    const text = additionText(id);
    if (!text) return;
    appended.push(text);
    upstream.send(JSON.stringify({ type: "UpdatePrompt", prompt: text }));
    const snapshot = structuredClone(extras);
    writes = writes.then(() => writeExtras(o.sessionId, session!, snapshot)).catch(() => {});
  };
  const additionText = (id: PromptAdditionId): string | null => {
    if (id !== "resumeArrived") return promptAdditionText({ id }, session!.nonce);
    return extras.profile ? promptAdditionText({ id, profile: extras.profile, signature: null, mode: session!.mode ?? "mixed" }, session!.nonce) : null;
  };
  const additionTexts = () => extras.prompts.flatMap((id) => additionText(id) ?? []);
  const topics = () => {
    const profile = session!.profile ?? extras.profile;
    return profile ? topicsOf(profile) : [];
  };
  /**
   * A later part, before its first RelaySteer or RelayPrompt: catch up on what the
   * previous part recorded while this one warmed up (lines, a resume or the close), so
   * this part's prompt has them and its own writes don't drop them. Once; both wait on it.
   */
  const catchUp = () =>
    (caughtUp ??= (async () => {
      await writes;
      const [lines, latest] = await Promise.all([readHistory(o.sessionId).catch(() => null), readExtras(o.sessionId).catch(() => null)]);
      if (lines) history.splice(0, history.length, ...lines);
      // (This part adds nothing before it's caught up: addPrompt waits on it.)
      if (latest) {
        Object.assign(extras, latest);
        appended.splice(0, appended.length, ...additionTexts());
      }
    })());

  // Every line Deepgram reports goes to the session store, in order, for later parts.
  let writes: Promise<void> = Promise.resolve();
  const record = (line: HistoryLine) => {
    history.push(line);
    if (history.length > MAX_HISTORY) history.shift();
    writes = writes.then(() => appendHistory(o.sessionId, session!, line)).catch(() => {});
  };

  let timers: ReturnType<typeof setTimeout>[] = [];
  const cleanup = () => {
    timers.forEach(clearTimeout);
    timers = [];
    if (upstream && upstream.readyState <= WebSocket.OPEN) upstream.close(1000);
  };

  // end_interview: the interviewer ended the interview. The browser hangs up once the
  // closing line has played; the relay ends it too, a little later, so a modified
  // browser can't carry on. Ended in Redis, the interview can't be reconnected to.
  // The closing line usually comes before the call (the prompt asks for it), and
  // Deepgram sends audio much faster than it plays, so the relay keeps track of when
  // the browser will have finished playing everything the interviewer said.
  let ending: { id: string; at: number; wellbeing: boolean } | null = null;
  // The wellbeing exit's crisis line through this connection: not asked for, asked for
  // (RelaySay), being said (its text came back), or played (its AgentAudioDone).
  let crisis: "none" | "asked" | "saying" | "played" = "none";
  // The interviewer's voice as the browser plays it: a queue that started at `start`
  // and holds `bytes` of audio; `active` while a reply is still arriving.
  const voice = { active: false, start: 0, bytes: 0 };
  let outputBytesPerMs = OUTPUT_BYTES_PER_MS; // from the Settings, once they're read
  const playsUntil = () => voice.start + voice.bytes / outputBytesPerMs;
  const noteAgentAudio = (bytes: number) => {
    const now = Date.now();
    // Nothing left to play: this audio starts a new queue.
    if (playsUntil() < now) Object.assign(voice, { start: now, bytes: 0 });
    voice.bytes += bytes;
  };
  // When to end (endTimer), and at the latest (endCap).
  let endTimer: ReturnType<typeof setTimeout> | undefined;
  let endCap: ReturnType<typeof setTimeout> | undefined;
  /**
   * Ends once the grace has passed and every line has played, plus a moment. For the
   * wellbeing exit, not before the crisis line has played: the browser asks for it only
   * after the model's reply has played on its side, so closing on the usual grace would
   * cut it off. If it never asks, end CRISIS_LINE_WAIT_MS after the reply has played.
   */
  const tryEnd = () => {
    clearTimeout(endTimer);
    if (closed || !ending) return;
    // A reply is still arriving: AgentAudioDone tries again.
    if (voice.active) return;
    // Asked for or being said: its AgentAudioDone tries again (the cap still applies).
    if (ending.wellbeing && (crisis === "asked" || crisis === "saying")) return;
    const after = ending.wellbeing && crisis === "none" ? CRISIS_LINE_WAIT_MS : END_AFTER_AUDIO_MS;
    const wait = Math.max(ending.at + END_GRACE_MS, playsUntil() + after) - Date.now();
    if (wait <= 0) return void finishEnd();
    endTimer = setTimeout(tryEnd, wait);
    timers.push(endTimer);
  };
  const finishEnd = async () => {
    if (closed || !ending) return;
    log("interviewer ended the interview", { session: o.sessionId.slice(0, 8), part: o.part });
    await writes.then(() => endVoiceSession(o.sessionId)).catch((err) => log("couldn't end the session", { error: String(err) }));
    settle();
    ending = null;
    shutdown(RELAY_CLOSE.ended, "The interviewer ended the interview.");
  };
  /** Starts the end: no new part from here, and a cap on how long it may take. */
  const startEnding = (id: string, wellbeing: boolean) => {
    ending = { id, at: Date.now(), wellbeing };
    // No new part (and no new Deepgram session) while the closing line plays.
    void setVoiceSessionEnding(o.sessionId, true).catch((err) => log("couldn't mark the session ending", { error: String(err) }));
    setCap();
    tryEnd();
  };
  const setCap = () => {
    clearTimeout(endCap);
    if (!ending) return;
    endCap = setTimeout(() => void finishEnd(), Math.max(0, ending.at + (ending.wellbeing ? END_MAX_WELLBEING_MS : END_MAX_MS) - Date.now()));
    timers.push(endCap);
  };
  /**
   * The browser asked for the crisis line: the wellbeing exit, whether the model called
   * end_interview("wellbeing") or the app's detector started it (lib/crisis.ts). The
   * interview ends here too once the line has played.
   */
  const crisisAsked = () => {
    if (crisis === "none") crisis = "asked";
    if (!ending) return startEnding("", true);
    if (!ending.wellbeing) {
      ending.wellbeing = true;
      setCap();
    }
    tryEnd();
  };
  const watchEnd = (raw: string) => {
    if (!raw.includes("FunctionCall") && !raw.includes("Agent") && !raw.includes("ConversationText")) return;
    let msg: { type?: string; role?: string; content?: string; functions?: { id?: string; name?: string; arguments?: string; client_side?: boolean }[] };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    // The browser's answers are only accepted for calls Deepgram actually made.
    if (msg.type === "FunctionCallRequest") {
      for (const f of msg.functions ?? []) if (f?.client_side !== false && f?.id) requested.set(String(f.id), String(f.name));
    }
    if (msg.type === "ConversationText") {
      // The crisis line's text: it's being said now.
      if (crisis === "asked" && msg.role === "assistant" && CRISIS_LINE_IDS.some((id) => APP_LINES[id] === msg.content)) crisis = "saying";
    } else if (msg.type === "AgentStartedSpeaking") voice.active = true;
    else if (msg.type === "AgentAudioDone") {
      voice.active = false;
      if (crisis === "saying") crisis = "played";
      tryEnd();
    } else if (msg.type === "FunctionCallRequest" && !ending) {
      const call = msg.functions?.find((f) => f?.name === "end_interview");
      if (!call) return;
      // The wellbeing exit (reason "wellbeing") waits for the app's crisis line, and may take longer.
      let reason: unknown;
      try {
        reason = JSON.parse(call.arguments ?? "{}")?.reason;
      } catch {
        // not the wellbeing exit
      }
      startEnding(String(call.id), reason === "wellbeing" || crisis !== "none");
    } else if (msg.type === "FunctionCallCancelled" && ending && crisis === "none" && msg.functions?.some((f) => String(f?.id) === ending!.id)) {
      // The candidate kept talking before their turn was confirmed: the call is void. (Not
      // once the crisis line is asked for: the browser's wellbeing exit latches.)
      ending = null;
      clearTimeout(endTimer);
      clearTimeout(endCap);
      void setVoiceSessionEnding(o.sessionId, false).catch((err) => log("couldn't clear the ending mark", { error: String(err) }));
    }
  };

  client.on("error", (err) => {
    log("client socket error", { session: o.sessionId.slice(0, 8), part: o.part, error: String(err) });
    shutdown(1011, "Connection error.");
  });
  client.on("close", () => {
    closed = true;
    // Stop waiting for a RelayStart that won't come.
    resolveStart?.();
    cleanup();
    // The browser hung up after end_interview (as it should): the interview is over.
    if (ending) {
      void writes.then(() => endVoiceSession(o.sessionId)).catch((err) => log("couldn't end the session", { error: String(err) }));
      settle();
    }
    if (claimed) release();
    const seconds = Math.round((Date.now() - openedAt) / 1000);
    const sorted = [...stats.latencies].sort((a, b) => a - b);
    log("closed", {
      session: o.sessionId.slice(0, 8),
      part: o.part,
      seconds,
      turns: stats.turns,
      medianLatency: sorted.length ? sorted[Math.floor(sorted.length / 2)] : null,
      upKB: Math.round(stats.audioUpBytes / 1024),
      downKB: Math.round(stats.audioDownBytes / 1024),
    });
  });

  // 1. The interview must exist, be current, and have time left.
  const session = await getVoiceSession(o.sessionId).catch(() => null);
  if (closed) return;
  if (!session) return fail(RELAY_CLOSE.notFound, "This interview session wasn't found or has expired.");
  const deadline = sessionDeadline(session);
  if (Date.now() >= deadline) return fail(RELAY_CLOSE.timeUp, "This interview is out of time.");
  outputBytesPerMs = outputRate(session.settings);
  const claim = await claimPart(o.sessionId, o.part, conn).catch((err) => {
    // It may have gone through with only the reply lost (a timeout): give it back.
    log("couldn't claim the session", { session: o.sessionId.slice(0, 8), part: o.part, error: String(err) });
    release();
    return "refused" as const;
  });
  // The browser left while the claim was in flight: give it straight back.
  if (claim === "claimed" && closed) return release();
  if (closed) return;
  if (claim === "ended") return fail(RELAY_CLOSE.ended, "This interview has ended.");
  if (claim !== "claimed") return fail(RELAY_CLOSE.superseded, "A newer connection replaced this one.");
  claimed = true;

  // 2. Wait for the browser's RelayStart.
  const gotStart = await Promise.race([started.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), START_TIMEOUT_MS))]);
  if (closed) return;
  if (!gotStart || !startMsg) return fail(RELAY_CLOSE.badStart, "The connection didn't start properly.");
  // The conversation so far and the prompt additions, as earlier parts recorded them,
  // then every line Deepgram reports and every addition made during this part.
  const [history, extras] = await Promise.all([
    readHistory(o.sessionId).catch((): HistoryLine[] => []),
    readExtras(o.sessionId).catch((): SessionExtras => ({ prompts: [] })),
  ]);
  if (closed) return;
  if (o.part === 0) caughtUp = Promise.resolve();
  const appended = additionTexts();
  const settings = continuationSettings(session.settings, history, appended, session.nonce);
  // For RelaySteer: the stored think config, without additions or the conversation.
  const baseThink = (structuredClone(session.settings) as { agent: { think: { prompt: string } } }).agent.think;

  // 3. Open Deepgram with the server's key and the server's Settings.
  upstream = new WebSocket(AGENT_URL, ["token", o.apiKey]);
  upstream.binaryType = "arraybuffer";
  const up = upstream;
  up.onopen = () => {
    if (closed) return up.close(1000);
    // The voice clock for the budget starts at the interview's first Deepgram connection.
    void markInterviewConnected(o.sessionId);
    up.send(JSON.stringify(settings));
    pendingBytes = 0;
    for (const m of pending.splice(0)) forward(m.data, m.isBinary);
  };
  up.onmessage = (ev) => {
    if (typeof ev.data === "string") watchEnd(ev.data);
    else noteAgentAudio((ev.data as ArrayBuffer).byteLength);
    if (client.readyState !== client.OPEN) return;
    if (typeof ev.data === "string") {
      noteServerMessage(ev.data, stats, record);
      client.send(scrubError(ev.data, (data) => log("deepgram error", { session: o.sessionId.slice(0, 8), part: o.part, ...data })));
    } else {
      const buf = Buffer.from(ev.data as ArrayBuffer);
      stats.audioDownBytes += buf.byteLength;
      client.send(buf, { binary: true });
    }
  };
  up.onerror = () => fail(RELAY_CLOSE.upstream, "Couldn't reach the voice service.");
  up.onclose = (ev) => {
    // Deepgram's reason stays in the server log; the browser gets a generic one.
    if (!closed) log("deepgram closed", { session: o.sessionId.slice(0, 8), part: o.part, code: ev.code, reason: ev.reason });
    shutdown(ev.code === 1000 ? 1000 : RELAY_CLOSE.upstream, "The voice service closed the session.");
  };

  // 4. Limits: the interview's deadline, this connection's lifetime, and newer parts.
  const now = Date.now();
  if (deadline - now < o.connectionMs) {
    timers.push(setTimeout(() => fail(RELAY_CLOSE.timeUp, "This interview is out of time."), deadline - now));
  } else {
    timers.push(setTimeout(() => fail(RELAY_CLOSE.partLimit, "This connection reached its time limit."), o.connectionMs));
  }
  const checkSuperseded = async () => {
    const status = await leaseStatus(o.sessionId, conn).catch(() => "current" as const);
    if (closed) return;
    if (status === "ended") return shutdown(RELAY_CLOSE.ended, "This interview has ended.");
    if (status === "replaced") {
      timers.push(setTimeout(closeIfReplaced, OVERLAP_MS));
      return;
    }
    timers.push(setTimeout(checkSuperseded, SUPERSEDE_CHECK_MS));
  };
  // After the overlap, look again: if the newer part failed while warming up, this
  // one holds the interview again (see releasePart) and carries on.
  const closeIfReplaced = async () => {
    const status = await leaseStatus(o.sessionId, conn).catch(() => "replaced" as const);
    if (closed) return;
    if (status === "ended") return shutdown(RELAY_CLOSE.ended, "This interview has ended.");
    if (status === "replaced") return shutdown(RELAY_CLOSE.superseded, "Replaced by a newer connection.");
    timers.push(setTimeout(checkSuperseded, SUPERSEDE_CHECK_MS));
  };
  timers.push(setTimeout(checkSuperseded, SUPERSEDE_CHECK_MS));
}

/** The Settings for this part: the stored ones, plus the conversation so far and any prompt additions. */
export function continuationSettings(stored: Record<string, unknown>, history: HistoryLine[], additions: string[], nonce?: string): Record<string, unknown> {
  const settings = structuredClone(stored) as { agent: { greeting?: string; think: { prompt: string }; context?: unknown } };
  if (additions.length) settings.agent.think.prompt += "\n\n" + additions.join("\n\n");

  // Keep the most recent turns within the character budget.
  let chars = 0;
  const kept: typeof history = [];
  for (let i = history.length - 1; i >= 0; i--) {
    chars += history[i].content.length;
    if (chars > MAX_HISTORY_CHARS) break;
    kept.unshift(history[i]);
  }
  if (kept.length) {
    // A continuation: no second greeting, and the model sees what was said: the
    // recent turns as context, and all of it in the prompt (it only remembers a few).
    delete settings.agent.greeting;
    settings.agent.context = { messages: kept.map((m) => ({ type: "History", role: m.role, content: m.content.slice(0, MAX_TEXT) })) };
    settings.agent.think.prompt = thinkPrompt(settings.agent.think.prompt, [], history, null, nonce);
  }
  return settings;
}

function noteServerMessage(raw: string, stats: { turns: number; latencies: number[] }, record: (line: HistoryLine) => void) {
  if (!raw.includes("LatencyReport") && !raw.includes("ConversationText")) return;
  try {
    const msg = JSON.parse(raw) as { type?: string; total_latency?: number; role?: string; content?: string };
    if (msg.type === "LatencyReport" && typeof msg.total_latency === "number") stats.latencies.push(msg.total_latency);
    if (msg.type === "ConversationText") {
      stats.turns++;
      if ((msg.role === "user" || msg.role === "assistant") && typeof msg.content === "string" && msg.content.trim()) {
        record({ role: msg.role, content: msg.content.slice(0, MAX_TEXT) });
      }
    }
  } catch {
    // not JSON
  }
}

/**
 * A copy of a browser message for Deepgram with only its known fields, each a string
 * of at most MAX_TEXT characters. Null (dropped) if a field is missing, not a string,
 * or too long, or the type has no known fields.
 */
function rebuild(msg: Record<string, unknown>): Record<string, string> | null {
  const fields = FIELDS[msg.type as string];
  if (!fields) return null;
  const out: Record<string, string> = { type: msg.type as string };
  for (const f of fields) {
    const v = msg[f];
    if (typeof v !== "string" || v.length > MAX_TEXT) return null;
    out[f] = v;
  }
  return out;
}

/** Deepgram's Error messages go to the server log; the browser gets a generic one. */
function scrubError(raw: string, report: (data: Record<string, unknown>) => void): string {
  if (!raw.includes('"Error"')) return raw;
  try {
    const msg = JSON.parse(raw) as { type?: string; code?: unknown; description?: unknown };
    if (msg.type !== "Error") return raw;
    report({ code: msg.code, description: msg.description });
    return JSON.stringify({ type: "Error", description: "The voice service reported an error." });
  } catch {
    return raw;
  }
}

/** Bytes per millisecond of the interviewer's voice, from the Settings' audio.output. */
function outputRate(settings: Record<string, unknown>): number {
  const out = (settings as { audio?: { output?: { encoding?: unknown; sample_rate?: unknown } } }).audio?.output;
  if (typeof out?.sample_rate !== "number" || out.sample_rate <= 0) return OUTPUT_BYTES_PER_MS;
  // linear16 is 2 bytes a sample; mulaw and alaw are 1.
  const width = out.encoding === "mulaw" || out.encoding === "alaw" ? 1 : 2;
  return (out.sample_rate * width) / 1000;
}

/** A token bucket: take(n) is false once more than `burst` arrives faster than `perSecond`. */
function tokenBucket(perSecond: number, burst: number) {
  let tokens = burst;
  let at = Date.now();
  return (n = 1) => {
    const now = Date.now();
    tokens = Math.min(burst, tokens + ((now - at) / 1000) * perSecond);
    at = now;
    if (tokens < n) return false;
    tokens -= n;
    return true;
  };
}
