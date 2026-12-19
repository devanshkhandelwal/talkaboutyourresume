import { SiteFooter, SiteHeader } from "@/components/Chrome";

const H2 = { fontSize: "1.125rem", marginTop: 24 } as const;
const UL = { paddingLeft: 20 } as const;

function Policy({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

export default function Privacy() {
  return (
    <>
      <SiteHeader />
      <main className="narrow" style={{ paddingTop: 24, paddingBottom: 96 }}>
        <h1 className="display h2">Privacy, in plain words</h1>
        <p className="subtle">Effective December 9, 2026. Beta version.</p>

        <h2 style={{ ...H2, marginTop: 32 }}>The short version</h2>
        <p className="muted">
          Your resume and your interview go to two AI providers, Anthropic and Deepgram, to run the practice session. We don&apos;t keep your resume, your audio
          or the full transcript. If you sign in, we save each interview&apos;s score and feedback until you delete it. We don&apos;t sell your data, and nothing
          is shared with employers.
        </p>

        <h2 style={H2}>Anthropic (reads your resume, writes feedback)</h2>
        <ul className="muted" style={UL}>
          <li>
            When you pick a file, its text goes to Anthropic&apos;s Claude to pick out what to ask about. We first remove most contact details: emails,
            phone numbers, profile links, and the street address at the top. The interviewer only gets your first name.
          </li>
          <li>After the interview, the transcript, the resume topics and any planned answers you wrote go to Claude to write your feedback.</li>
          <li>
            Anthropic keeps API data per its own policy: <Policy href="https://www.anthropic.com/legal/privacy">Anthropic privacy policy</Policy>.
          </li>
        </ul>

        <h2 style={H2}>Deepgram (runs the voice call)</h2>
        <ul className="muted" style={UL}>
          <li>Your microphone audio streams through our server to Deepgram, which turns it into text and speaks the interviewer&apos;s replies.</li>
          <li>
            Deepgram also gets the interviewer&apos;s instructions, which include your first name, a one-line summary, resume excerpts and any questions you
            added, plus the whole conversation as it happens. Deepgram passes these to Anthropic&apos;s Claude, which plays the interviewer.
          </li>
          <li>
            We opt every call out of Deepgram&apos;s Model Improvement Program, so it isn&apos;t used to train their models. Retention is per Deepgram&apos;s
            policy: <Policy href="https://deepgram.com/privacy">Deepgram privacy policy</Policy>,{" "}
            <Policy href="https://developers.deepgram.com/docs/the-deepgram-model-improvement-partnership-program">Model Improvement Program</Policy>.
          </li>
          <li>If anyone else is in the room, they may be heard. Please tell them first.</li>
        </ul>

        <h2 style={H2}>In your browser</h2>
        <ul className="muted" style={UL}>
          <li>
            Your resume text, the transcript, feedback, planned answers and voice measurements are kept in this tab (sessionStorage). Closing the tab clears
            them.
          </li>
          <li>
            The interview recording stays in the tab&apos;s memory so you can replay or download it. It isn&apos;t uploaded to us, and refreshing or leaving the
            page clears it.
          </li>
          <li>
            The days you practiced and your light or dark theme choice are kept in this browser (localStorage) until you clear your browser data. They
            aren&apos;t sent anywhere.
          </li>
        </ul>

        <h2 style={H2}>If you sign in</h2>
        <ul className="muted" style={UL}>
          <li>
            Accounts are optional. Sign-in is handled by Clerk with your Google account, which gives us your name, email and profile picture. See the{" "}
            <Policy href="https://clerk.com/legal/privacy">Clerk privacy policy</Policy>.
          </li>
          <li>
            Each finished interview is saved to your profile in a Neon Postgres database: the date, length, interviewer, the condensed questions, a verdict
            and one tip per answer, a summary, and why your best moment worked. Tips can quote a few of your words. The transcript, your resume, audio and
            the verbatim best line aren&apos;t saved. See the <Policy href="https://neon.com/privacy-policy">Neon privacy policy</Policy>.
          </li>
          <li>
            Saving happens when the results load. You can choose &ldquo;Remove from my profile&rdquo; on the results page, delete one interview or all of them
            from your profile, or delete
            your account. Deleting your account deletes your saved interviews and, if we know it, your waitlist email. A daily cleanup also removes saved
            interviews of deleted accounts.
          </li>
        </ul>

        <h2 style={H2}>What our server keeps (Upstash Redis)</h2>
        <ul className="muted" style={UL}>
          <li>
            During a call: the interviewer&apos;s instructions (with your first name and resume excerpts), the conversation so far, and which notes were added
            to the interviewer. They&apos;re deleted when the interview ends or the call disconnects. If that fails, they expire within about 30 minutes.
          </li>
          <li>
            A short record of each interview you start: whose daily allowance it used (your account id if you&apos;re signed in, otherwise a keyed hash of
            your network address), when it started, and a hash of a random token your browser holds to prove it&apos;s yours. It&apos;s kept for 26 hours so
            the feedback can be checked against it.
          </li>
          <li>
            Daily limits, counted per account if you&apos;re signed in, or against a keyed hash of your IP address, never the address itself. They expire
            after 26 hours. If sign-in is limited to some email domains, whether your account qualifies is remembered for up to 5 minutes.
          </li>
          <li>The app&apos;s total spending for the day, with no link to you, kept for 8 days.</li>
          <li>The type, size and outcome of the last 500 resume uploads (for example &ldquo;PDF, 180 KB, read&rdquo;), never the file name or contents.</li>
          <li>Daily totals of a few steps, like how many interviews were started or finished. These are counts only, not tied to you, kept for 400 days.</li>
          <li>
            Waitlist emails, if you give one, and which account gave it if you were signed in. They&apos;re deleted after 12 months, when you delete your
            account, or sooner if you ask.
          </li>
          <li>
            See the <Policy href="https://upstash.com/trust/privacy.pdf">Upstash privacy policy</Policy>.
          </li>
        </ul>

        <h2 style={H2}>Hosting and analytics (Vercel)</h2>
        <p className="muted">
          The app runs on Vercel. Like any web host, Vercel keeps request logs, which include IP addresses, for a limited time per its policy. Our own
          server logs note errors and short session ids, not your resume, what you said or your email. Alerts we send ourselves about spending and voice
          usage contain totals and times, nothing about you. We count anonymous page views with Vercel Web
          Analytics, which uses no cookies. See the <Policy href="https://vercel.com/legal/privacy-policy">Vercel privacy policy</Policy>.
        </p>

        <h2 style={H2}>What we never do</h2>
        <p className="muted">
          We don&apos;t sell your data or use it for advertising, and nothing from your practice is shared with employers. If we ever offer shareable profiles,
          they will be opt-in only.
        </p>

        <h2 style={H2}>Your choices and requests</h2>
        <p className="muted">
          To see, correct or delete data we hold about you, or to ask a question, email{" "}
          <a href="mailto:hello@talkaboutyourresume.com">hello@talkaboutyourresume.com</a>. You need to be 18 or older to use the app. See also the{" "}
          <a href="/terms">terms of use</a>. If this policy changes, the date at the top changes too.
        </p>
      </main>
      <SiteFooter />
    </>
  );
}
