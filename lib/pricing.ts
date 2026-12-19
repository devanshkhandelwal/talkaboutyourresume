import { COST_RATES } from "./config";
import type { ClaudeUsage } from "./types";

// The price of one Claude call, from its `usage`. Shared by the live cost display
// (lib/cost.ts, browser) and the daily budget (lib/budget.ts, server), so it
// lives outside lib/cost.ts, which is a client module.
export function claudeCost(u: ClaudeUsage): number {
  const table = COST_RATES.claudePerMillionTokens;
  const r = table[u.model] ?? table[COST_RATES.claudeFallbackModel];
  return (
    (u.input_tokens * r.input +
      u.output_tokens * r.output +
      (u.cache_creation_input_tokens ?? 0) * r.cacheWrite +
      (u.cache_read_input_tokens ?? 0) * r.cacheRead) /
    1_000_000
  );
}
