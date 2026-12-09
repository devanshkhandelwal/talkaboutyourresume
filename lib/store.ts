"use client";

import type { FeedbackReport, InterviewSession, ResumeProfile } from "./types";

/** What the person chose on the setup screen. `questions` are ones they want to be asked. */
export type SetupChoice = {
  interviewerId: string;
  /** What the interview focuses on; missing on older setups, which means "mixed". */
  mode?: import("./prompts").InterviewMode;
  questions?: string[];
  /** Planned answers, keyed by question. Never sent to the interviewer; only used to compare afterwards. */
  plans?: Record<string, string>;
};

// Beta: everything lives in the browser's sessionStorage, so a page refresh
// keeps progress but nothing is stored on a server.
const KEYS = {
  profile: "tayr.profile",
  setup: "tayr.setup",
  session: "tayr.session",
  report: "tayr.report",
  /** Plain text of the resume, kept apart from the profile so it isn't sent with every request. */
  resumeText: "tayr.resumeText",
  /** /api/resume's signature for the profile, which /api/session and the voice relay check. */
  profileSignature: "tayr.profileSig",
  /** The answer to retry, set by the results page. Kept out of the URL so a link can't carry it. */
  retry: "tayr.retry",
} as const;

function read<T>(key: string): T | null {
  try {
    const raw = sessionStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function write(key: string, value: unknown) {
  try {
    sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage can be unavailable in private mode; the flow still works in memory.
  }
}

export const store = {
  getProfile: () => read<ResumeProfile>(KEYS.profile),
  setProfile: (p: ResumeProfile) => write(KEYS.profile, p),
  clearProfile: () => {
    write(KEYS.profile, null);
    write(KEYS.resumeText, null);
    write(KEYS.profileSignature, null);
  },
  getProfileSignature: () => read<string>(KEYS.profileSignature),
  setProfileSignature: (s: string | null) => write(KEYS.profileSignature, s),
  getResumeText: () => read<string>(KEYS.resumeText),
  setResumeText: (t: string | null) => write(KEYS.resumeText, t),
  getSetup: () => read<SetupChoice>(KEYS.setup),
  setSetup: (s: SetupChoice) => write(KEYS.setup, s),
  getSession: () => read<InterviewSession>(KEYS.session),
  setSession: (s: InterviewSession) => write(KEYS.session, s),
  getReport: () => read<FeedbackReport>(KEYS.report),
  setReport: (r: FeedbackReport | null) => write(KEYS.report, r),
  getRetry: () => read<string>(KEYS.retry),
  setRetry: (t: string | null) => write(KEYS.retry, t),
};
