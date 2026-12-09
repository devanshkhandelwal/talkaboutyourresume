import { auth, currentUser } from "@clerk/nextjs/server";
import { NextResponse, type NextRequest } from "next/server";
import { authEnabled } from "./authConfig";
import { accountQuotee, busyResponse, ipQuotee, type Quotee } from "./limits";

// Who a request's daily limits belong to, and whether it may run at all.
// Signed in: the account, so a campus NAT doesn't lump every student together.
// Anonymous: the network (lib/limits.ts), with a higher backstop cap.
// REQUIRE_SIGNIN=1 turns anonymous interviews and feedback off; with
// ALLOWED_EMAIL_DOMAINS (e.g. "purdue.edu") they also need a verified primary
// email at one of those domains. Server only.

const requireSignIn = process.env.REQUIRE_SIGNIN === "1";
const allowedDomains = (process.env.ALLOWED_EMAIL_DOMAINS ?? "")
  .split(",")
  .map((d) => d.trim().toLowerCase().replace(/^@/, ""))
  .filter(Boolean);

/** The signed-in user, if any. Without Clerk (local development) everyone is anonymous. */
async function signedInUser(): Promise<string | null> {
  if (!authEnabled) return null;
  try {
    return (await auth()).userId;
  } catch (err) {
    console.error("[quota] couldn't read the session", err);
    return null;
  }
}

export async function quoteeFor(req: NextRequest): Promise<{ who: Quotee; userId: string | null }> {
  const userId = await signedInUser();
  return { who: userId ? accountQuotee(userId) : ipQuotee(req), userId };
}

export function emailAllowed(email: string, domains = allowedDomains): boolean {
  const domain = email.toLowerCase().split("@")[1] ?? "";
  return domains.length === 0 || domains.some((d) => domain === d || domain.endsWith(`.${d}`));
}

/**
 * With REQUIRE_SIGNIN=1, the refusal for a request that may not run (401 signed
 * out, 403 an email outside ALLOWED_EMAIL_DOMAINS), or null if it may. `signIn: true`
 * tells the browser to offer sign-in. `doing` finishes "Sign in to ...".
 */
export async function signInRefusal(userId: string | null, doing: string): Promise<NextResponse | null> {
  if (!requireSignIn) return null;
  if (!authEnabled) {
    console.error("[quota] REQUIRE_SIGNIN=1 but Clerk isn't configured: nobody can sign in.");
    return NextResponse.json({ error: "Sign-in isn't available right now. Please try again later." }, { status: 503 });
  }
  if (!userId) return NextResponse.json({ error: `Sign in to ${doing}.`, signIn: true }, { status: 401 });
  if (allowedDomains.length === 0) return null;
  let email = "";
  try {
    const primary = (await currentUser())?.primaryEmailAddress;
    if (primary?.verification?.status === "verified") email = primary.emailAddress;
  } catch (err) {
    return busyResponse("quota", err);
  }
  if (email && emailAllowed(email)) return null;
  const list = allowedDomains.join(", ");
  return NextResponse.json(
    { error: `For now this is open to ${list} accounts. Sign in with your verified ${allowedDomains[0]} email to ${doing}.`, signIn: true },
    { status: 403 },
  );
}
