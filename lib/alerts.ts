// Alerts for the owner: a POST to ALERT_WEBHOOK_URL with { text, content }, which a
// Slack incoming webhook (text) or a Discord webhook (content) shows as a message.
// Without the URL, alerts only go to the server log. Never throws. Server only.

export async function sendAlert(message: string): Promise<void> {
  console.warn("[alert]", message);
  const url = process.env.ALERT_WEBHOOK_URL;
  if (!url) return;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: message, content: message }),
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) console.error("[alert] webhook answered", res.status);
  } catch (err) {
    console.error("[alert] webhook failed", err);
  }
}
