import { NextResponse, type NextRequest } from "next/server";

// State-changing API calls must come from this site (used by middleware.ts).
// Without this, another site could send a plain form POST (text/plain bodies still
// parse as JSON) to these routes from a visitor's browser. Called by other servers,
// so not checked: the Clerk webhook (Svix signature) and cron jobs (CRON_SECRET).
const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const SERVER_TO_SERVER = ["/api/clerk-webhook", "/api/cron"];
// Routes that take a file upload; every other route takes JSON.
const MULTIPART = new Set(["/api/resume"]);

function block(error: string, status: number) {
  return NextResponse.json({ error }, { status });
}

/** A response that blocks the request, or null to let it through. */
export function checkApiRequest(req: NextRequest): NextResponse | null {
  const path = req.nextUrl.pathname.replace(/\/+$/, "");
  if (!path.startsWith("/api/") || !UNSAFE.has(req.method)) return null;
  if (SERVER_TO_SERVER.some((p) => path === p || path.startsWith(`${p}/`))) return null;

  // Modern browsers say where a request came from; otherwise fall back to Origin.
  const site = req.headers.get("sec-fetch-site");
  const origin = req.headers.get("origin");
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
  let sameOrigin = false;
  if (site) sameOrigin = site === "same-origin";
  else if (origin && host) {
    try {
      sameOrigin = new URL(origin).host === host;
    } catch {}
  }
  if (!sameOrigin) return block("Cross-site request blocked.", 403);

  // Bodies must be the type the route expects. A DELETE has no body.
  if (req.method !== "DELETE") {
    const type = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    const want = MULTIPART.has(path) ? "multipart/form-data" : "application/json";
    if (type !== want) return block(`Expected ${want}.`, 415);
  }
  return null;
}
