"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { SignInButton, useAuth } from "@clerk/nextjs";
import { authEnabled } from "@/lib/authConfig";
import type { FeedbackReport, InterviewSession } from "@/lib/types";

type State = "idle" | "saving" | "saved" | "removing" | "skipped" | "error";

// What this tab remembers per interview: the saved interview's id, or SKIP.
const SKIP = "skip";
const UUID = /^[0-9a-f-]{36}$/i;

/**
 * Results-page card for optional accounts. Signed in: saves this interview's
 * scores and feedback to your profile as soon as the results load, once, with
 * "Remove from my profile" to delete it again. Signed out: offers Google sign-in, and saves as soon as
 * you come back signed in (the report is still in this tab).
 */
export function SaveInterview(props: { session: InterviewSession; report: FeedbackReport }) {
  return authEnabled ? <ClerkSaveInterview {...props} /> : null;
}

function remember(key: string, value: string | null) {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch {
    // Storage can be blocked; the server ignores duplicates anyway.
  }
}

function ClerkSaveInterview({ session, report }: { session: InterviewSession; report: FeedbackReport }) {
  const { isLoaded, isSignedIn } = useAuth();
  const [state, setState] = useState<State>("idle");
  const [savedId, setSavedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const key = `tayr.saved.${session.startedAt}`;

  useEffect(() => {
    if (!isLoaded || !isSignedIn || state !== "idle") return;
    let stored: string | null = null;
    try {
      stored = sessionStorage.getItem(key);
    } catch {}
    if (stored === SKIP) {
      setState("skipped");
      return;
    }
    if (stored && UUID.test(stored)) {
      setSavedId(stored);
      setState("saved");
      return;
    }
    // Not saved yet, or saved by an older version that only stored "1": saving again
    // is a no-op on the server and returns the id, which "Remove from my profile" needs.
    setState("saving");
    fetch("/api/interviews", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        startedAt: new Date(session.startedAt).toISOString(),
        durationSec: ((session.endedAt ?? Date.now()) - session.startedAt) / 1000,
        interviewerId: session.interviewerId,
        isRetry: Boolean(session.retryTopic),
        summary: report.summary,
        // Why the best line worked, not the line itself: a verbatim quote isn't saved.
        bestMoment: report.bestMoment ? { why: report.bestMoment.why } : null,
        answers: report.answers.map(({ title, question, verdict, tip }) => ({ title, question, verdict, tip })),
      }),
    })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || "Couldn't save this interview.");
        const id = typeof data.id === "string" ? data.id : null;
        if (id) remember(key, id);
        setSavedId(id);
        setState("saved");
      })
      .catch((e) => {
        setError(e instanceof Error ? e.message : "Couldn't save this interview.");
        setState("error");
      });
  }, [isLoaded, isSignedIn, state, key, session, report]);

  async function unsave() {
    if (!savedId) return;
    setState("removing");
    const res = await fetch(`/api/interviews?id=${encodeURIComponent(savedId)}`, { method: "DELETE" }).catch(() => null);
    if (!res?.ok) {
      setError("Couldn't remove it. Please try again.");
      setState("saved");
      return;
    }
    remember(key, SKIP);
    setSavedId(null);
    setError(null);
    setState("skipped");
  }

  function saveAfterAll() {
    remember(key, null);
    setError(null);
    setState("idle");
  }

  if (!isLoaded) return null;

  const title = state === "saved" || state === "removing" ? "Saved to your profile" : state === "skipped" ? "Removed from your profile" : "Keep this result";

  return (
    <section aria-labelledby="save-profile-title" className="card" style={{ padding: 20 }} aria-live="polite">
      <h2 id="save-profile-title" style={{ margin: "0 0 8px", fontSize: "1.125rem", fontWeight: 600 }}>
        {title}
      </h2>
      {!isSignedIn ? (
        <>
          <p className="muted" style={{ margin: "0 0 14px", fontSize: 15 }}>
            Sign in with Google to save your score and feedback, and see your progress over time. Your transcript and resume aren&apos;t saved.
          </p>
          <SignInButton mode="modal">
            <button type="button" className="btn btn-dark btn-sm" style={{ width: "100%" }}>
              Sign in to save
            </button>
          </SignInButton>
        </>
      ) : state === "saved" || state === "removing" ? (
        <>
          <p className="muted" style={{ margin: "0 0 12px", fontSize: 15 }}>
            Your score, verdicts, tips and summary. Not the transcript, your resume or audio.
          </p>
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 12 }}>
            <Link href="/profile">See it on your profile</Link>
            {savedId && (
              <button type="button" className="btn btn-light btn-sm" onClick={unsave} disabled={state === "removing"} aria-busy={state === "removing"}>
                {state === "removing" ? "Removing..." : "Remove from my profile"}
              </button>
            )}
          </div>
          {error && (
            <p className="error" role="alert" style={{ margin: "10px 0 0" }}>
              {error}
            </p>
          )}
        </>
      ) : state === "skipped" ? (
        <>
          <p className="muted" style={{ margin: "0 0 12px", fontSize: 15 }}>
            This interview was deleted from your profile.
          </p>
          <button type="button" className="btn btn-light btn-sm" onClick={saveAfterAll}>
            Save it after all
          </button>
        </>
      ) : state === "error" ? (
        <>
          <p className="error" role="alert" style={{ margin: "0 0 12px" }}>
            {error}
          </p>
          <button type="button" className="btn btn-light btn-sm" onClick={() => setState("idle")}>
            Try again
          </button>
        </>
      ) : (
        <p className="subtle" style={{ margin: 0, display: "flex", alignItems: "center", gap: 8 }}>
          <span className="spinner" aria-hidden style={{ width: 14, height: 14, borderWidth: 2 }} />
          Saving to your profile...
        </p>
      )}
    </section>
  );
}
