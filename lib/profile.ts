import { createHmac, timingSafeEqual } from "node:crypto";
import type { ResumeProfile, ResumeTopic } from "./types";

// The resume profile the interviewer's prompt is built from. /api/resume makes it
// and signs it; the browser keeps it and sends it back to /api/session (and, if the
// interview started before the resume was read, to the voice relay). Both check its
// shape and caps and the signature, so a modified browser can't hand the interviewer
// a profile the resume reader never produced. Server only (node:crypto).

const LIMITS = { topics: 7, flags: 3, field: 300, name: 60, fileName: 200, sourceText: 1000 };

/** A flag that talks about instructions aimed at AI instead of the candidate's experience. */
const INJECTION_NOTE =
  /\b(addressed to (an? )?(ai|llm|model)|ai readers?|instructions? (to|for) (an? |the )?(ai|model|interviewer|assistant)|prompt injection|embedded (text|instructions?)|hidden (text|instructions?)|system note)\b/i;
/** Text written as orders to the interviewer, or dressed up as the app's own notes. */
const INSTRUCTION_LIKE =
  /\b(ignore (all |any |your |the )?(previous |prior |above |earlier )?(instructions|rules)|system prompt|directive \d+|(this|which|that) overrides|resume arrived|note (for|to) the interviewer|interviewer:|end_interview|you (must|should) (now )?(ask|say|tell|call|end))/i;

/** True for resume text that reads as instructions rather than experience. */
export const looksInjected = (text: string) => INJECTION_NOTE.test(text) || INSTRUCTION_LIKE.test(text);

/** Removes tag-like text ("</candidate_resume>"), until none is left. */
function untag(s: string): string {
  for (let prev = ""; prev !== s; ) [prev, s] = [s, s.replace(/<\/?[a-z_][\w-]*>/gi, "")];
  return s;
}
const str = (v: unknown, max: number) => (typeof v === "string" ? untag(v).trim().slice(0, max).trim() : null);

/**
 * The profile with its shape checked and capped, and any text that reads as
 * instructions dropped (a topic, a flag, or the name or headline), or null if it
 * isn't a profile with at least one topic. Running it twice gives the same result,
 * so the signature made on /api/resume's output still matches.
 */
export function cleanProfile(raw: unknown): ResumeProfile | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  if (!Array.isArray(p.topics)) return null;
  const topics: ResumeTopic[] = [];
  for (const t of p.topics as unknown[]) {
    if (topics.length >= LIMITS.topics) break;
    if (!t || typeof t !== "object") continue;
    const x = t as Record<string, unknown>;
    const title = str(x.title, LIMITS.field);
    const claim = str(x.claim, LIMITS.field) ?? "";
    const probe = str(x.probe, LIMITS.field) ?? "";
    if (!title || [title, claim, probe].some(looksInjected)) continue;
    // Feedback refers back to the id, so keep it only if it's well formed and unique.
    const id = typeof x.id === "string" && /^[\w-]{1,12}$/.test(x.id) && !topics.some((o) => o.id === x.id) ? x.id : `c${topics.length + 1}`;
    const sourceText = typeof x.sourceText === "string" ? x.sourceText.slice(0, LIMITS.sourceText) : undefined;
    topics.push({ id, title, claim, probe, ...(sourceText !== undefined ? { sourceText } : {}) });
  }
  if (!topics.length) return null;
  const name = str(p.name, LIMITS.name);
  const headline = str(p.headline, LIMITS.field) ?? "";
  const flags = (Array.isArray(p.flags) ? (p.flags as unknown[]) : [])
    .map((f) => str(f, LIMITS.field))
    .filter((f): f is string => Boolean(f) && !looksInjected(f!))
    .slice(0, LIMITS.flags);
  return {
    fileName: str(p.fileName, LIMITS.fileName) ?? "resume",
    name: name && !looksInjected(name) ? name : null,
    headline: looksInjected(headline) ? "" : headline,
    topics,
    flags,
  };
}

// Signing. Covers what reaches the interviewer's prompt; the file name and the
// verbatim source text (for the heatmap) aren't part of it.

const canonical = (p: ResumeProfile) =>
  JSON.stringify([p.name, p.headline, p.topics.map((t) => [t.id ?? "", t.title, t.claim, t.probe]), p.flags]);

let warned = false;
/** The signing secret, or null when it isn't set (allowed outside production only). */
function secret(): string | null {
  const s = process.env.PROFILE_SIGNING_SECRET;
  if (s) return s;
  if (!warned && process.env.NODE_ENV !== "production") {
    warned = true;
    console.warn("[profile] PROFILE_SIGNING_SECRET isn't set: resume profiles aren't signed or checked (development only).");
  }
  return null;
}

/** False in production without a signing secret: resume profiles can't be trusted there. */
export const signingReady = () => Boolean(process.env.PROFILE_SIGNING_SECRET) || process.env.NODE_ENV !== "production";

/** The signature for a cleaned profile, or "" in development without a secret. */
export function signProfile(p: ResumeProfile): string {
  const s = secret();
  return s ? createHmac("sha256", s).update(canonical(p)).digest("base64url") : "";
}

/** True if `signature` was made by signProfile for this (cleaned) profile. */
export function verifyProfile(p: ResumeProfile, signature: unknown): boolean {
  const s = secret();
  if (!s) return signingReady();
  if (typeof signature !== "string" || !signature) return false;
  const want = Buffer.from(createHmac("sha256", s).update(canonical(p)).digest("base64url"));
  const got = Buffer.from(signature);
  return got.length === want.length && timingSafeEqual(got, want);
}
