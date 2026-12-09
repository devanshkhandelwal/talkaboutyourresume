import { NextRequest, NextResponse } from "next/server";
import { verifyWebhook } from "@clerk/nextjs/webhooks";
import { dbEnabled, deleteInterviews } from "@/lib/db";
import { trackEvent } from "@/lib/limits";
import { forgetWaitlistForUser, linkIfOnWaitlist } from "@/lib/waitlist";

// Clerk calls this when accounts are created or deleted (Clerk dashboard →
// Webhooks → endpoint /api/clerk-webhook, events user.created and user.deleted).
// Deleting an account deletes everything saved for it, and its waitlist email if
// we know it. Signed with Svix; the secret is CLERK_WEBHOOK_SIGNING_SECRET. If a
// delivery is missed, the daily cleanup (app/api/cron/cleanup) catches the rows.
export async function POST(req: NextRequest) {
  if (!process.env.CLERK_WEBHOOK_SIGNING_SECRET) {
    return NextResponse.json({ error: "Webhook not configured." }, { status: 503 });
  }
  let evt;
  try {
    evt = await verifyWebhook(req);
  } catch (err) {
    console.error("[clerk-webhook] verification failed", err);
    return NextResponse.json({ error: "Invalid signature." }, { status: 400 });
  }

  if (evt.type === "user.created") {
    await trackEvent("account_created");
    // Already on the waitlist with this email: remember it, so deleting the account removes it.
    await linkIfOnWaitlist(evt.data.id, (evt.data.email_addresses ?? []).map((e) => e.email_address)).catch((err) =>
      console.error("[clerk-webhook] waitlist link", err),
    );
  } else if (evt.type === "user.deleted" && evt.data.id) {
    if (dbEnabled) await deleteInterviews(evt.data.id);
    // Throws on a Redis error, so Clerk retries the delivery.
    await forgetWaitlistForUser(evt.data.id);
    await trackEvent("account_deleted");
  }
  return NextResponse.json({ ok: true });
}
