import { SiteFooter, SiteHeader } from "@/components/Chrome";

const H2 = { fontSize: "1.125rem", marginTop: 24 } as const;

export default function Terms() {
  return (
    <>
      <SiteHeader />
      <main className="narrow" style={{ paddingTop: 24, paddingBottom: 96 }}>
        <h1 className="display h2">Terms of use</h1>
        <p className="subtle">Effective December 9, 2026. Beta version.</p>

        <h2 style={{ ...H2, marginTop: 32 }}>Who can use it</h2>
        <p className="muted">You need to be 18 or older. By uploading a resume or starting an interview, you agree to these terms and the <a href="/privacy">privacy policy</a>.</p>

        <h2 style={H2}>What it is</h2>
        <p className="muted">
          A practice tool. An AI plays the interviewer and an AI writes the feedback. It can be wrong, and it isn&apos;t career, hiring or legal advice. It doesn&apos;t
          predict how a real interview will go, and we aren&apos;t connected to any employer. It isn&apos;t therapy or a crisis service.
        </p>

        <h2 style={H2}>Recording and other people</h2>
        <p className="muted">
          Your microphone audio streams to our voice provider during the interview, and a recording is kept in your browser. If anyone else could be heard,
          tell them first. Some places require everyone&apos;s consent to record a conversation. Following those rules is up to you.
        </p>

        <h2 style={H2}>Your resume</h2>
        <p className="muted">Upload your own resume, or one you have permission to use. You keep the rights to it. You let us process it only to run your practice session.</p>

        <h2 style={H2}>Acceptable use</h2>
        <ul className="muted" style={{ paddingLeft: 20 }}>
          <li>Don&apos;t try to get around the usage limits, or use scripts or bots to call the service.</li>
          <li>Don&apos;t try to break, overload or reverse engineer it, or get into accounts or data that aren&apos;t yours.</li>
          <li>Don&apos;t use it to make the AI produce harmful, hateful or illegal content.</li>
          <li>Don&apos;t upload other people&apos;s personal information.</li>
          <li>Don&apos;t resell access to it.</li>
        </ul>
        <p className="muted">We can limit or end access for anyone who breaks these rules.</p>

        <h2 style={H2}>Accounts</h2>
        <p className="muted">Accounts are optional. You can delete saved interviews from your profile at any time. Deleting your account deletes them too.</p>

        <h2 style={H2}>The beta</h2>
        <p className="muted">
          The service is provided as is, without warranties. It may change, have downtime or stop. To the extent the law allows, we aren&apos;t liable for losses
          from using it. We may update these terms; the date at the top shows the latest version.
        </p>

        <h2 style={H2}>Contact</h2>
        <p className="muted">
          Email <a href="mailto:hello@talkaboutyourresume.com">hello@talkaboutyourresume.com</a>.
        </p>
      </main>
      <SiteFooter />
    </>
  );
}
