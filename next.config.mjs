// Clerk's Frontend API host is encoded in the publishable key: pk_(test|live)_<base64 "host$">.
// Development instances live under *.clerk.accounts.dev; production uses clerk.<your domain>.
function clerkHost() {
  const key = process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY ?? "";
  try {
    const host = Buffer.from(key.split("_")[2] ?? "", "base64").toString("utf8").replace(/\$$/, "");
    if (/^[a-z0-9.-]+$/i.test(host)) return `https://${host}`;
  } catch {}
  return "https://*.clerk.accounts.dev";
}

const dev = process.env.NODE_ENV !== "production";
const clerk = clerkHost();

// The voice relay's WebSocket (/api/voice) on the app's own hosts. CSP 3 lets 'self'
// cover wss: on the same host, but older Safari doesn't, so name them too: the
// production domain and this deployment's URLs, which Vercel sets at build time.
const ownSockets = [
  ...new Set(
    [process.env.VERCEL_PROJECT_PRODUCTION_URL, process.env.VERCEL_BRANCH_URL, process.env.VERCEL_URL]
      .filter((h) => h && /^[a-z0-9.-]+$/i.test(h))
      .map((h) => `wss://${h}`),
  ),
].join(" ");

// Clerk's documented requirements (clerk.com/docs/security/clerk-csp), the Deepgram
// voice socket, and same-origin Vercel Analytics. Next.js App Router pages carry inline
// scripts of their own (as does the theme script in app/layout.tsx), so script-src needs
// 'unsafe-inline' unless every page renders per request with a nonce. A hash for the
// theme script alone would switch 'unsafe-inline' off and block Next's scripts.
const fullPolicy = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval'" : ""} ${clerk} https://challenges.cloudflare.com https://*.protect.clerk.com https://va.vercel-scripts.com`,
  `connect-src 'self'${ownSockets ? ` ${ownSockets}` : ""} ${clerk} https://*.protect.clerk.com:* wss://agent.deepgram.com${dev ? " ws:" : ""}`,
  "img-src 'self' data: blob: https://img.clerk.com",
  "media-src 'self' blob:",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "frame-src 'self' https://challenges.cloudflare.com https://*.protect.clerk.com",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "base-uri 'self'",
].join("; ");

// Enforced now: the parts that can't break Clerk, the voice call or Next itself.
// The full policy runs report-only (violations show in the browser console) until
// it's been checked against a real Clerk sign-in; then move it to Content-Security-Policy.
const enforcedPolicy = ["frame-ancestors 'none'", "object-src 'none'", "base-uri 'self'", "form-action 'self'"].join("; ");

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // ws stays out of the bundle: bundled, its optional `require("bufferutil")` resolves to an
  // empty module instead of throwing, so unmasking any client frame of 32+ bytes crashes the
  // relay ("b.unmask is not a function") and Deepgram never gets audio.
  serverExternalPackages: ["unpdf", "mammoth", "ws"],
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "microphone=(self), camera=(self)" },
          { key: "Content-Security-Policy", value: enforcedPolicy },
          { key: "Content-Security-Policy-Report-Only", value: fullPolicy },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
        ],
      },
    ];
  },
};

export default nextConfig;
