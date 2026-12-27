/** Branch-derived anti-loop guard. No mutable state is needed across reloads or /tree. */
export const POST_COMPACTION_GROWTH_TOKENS = 20_000;

type Entry = { type: string; id: string; message?: unknown };
export type GrowthResult = { allowed: boolean; detail: string };

function validAssistantTokens(entry: Entry): number | undefined {
  if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") return undefined;
  const msg = entry.message as { role?: string; stopReason?: string; usage?: Record<string, unknown> };
  if (msg.role !== "assistant" || msg.stopReason === "error" || msg.stopReason === "aborted" || !msg.usage) return undefined;
  const number = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
  const total = number(msg.usage.totalTokens) || ["input", "output", "cacheRead", "cacheWrite"].reduce((n, key) => n + number(msg.usage?.[key]), 0);
  return total > 0 ? total : undefined;
}

/** eventEntryId, when supplied, must be the most recent valid assistant on this branch. */
export function evaluateGrowth(branch: readonly Entry[], currentTokens: number | null, eventEntryId?: string): GrowthResult {
  if (eventEntryId !== undefined) {
    const latest = [...branch].reverse().find((entry) => validAssistantTokens(entry) !== undefined);
    if (latest?.id !== eventEntryId) return { allowed: false, detail: "stale or invalid assistant turn" };
  }
  const reverseIndex = [...branch].reverse().findIndex((entry) => entry.type === "compaction");
  if (reverseIndex < 0) return { allowed: true, detail: "no compaction on this branch" };
  const compactIndex = branch.length - 1 - reverseIndex;
  const later = branch.slice(compactIndex + 1);
  // Pi may estimate edited projections rather than trust historical usage. A raw
  // baseline is not comparable, even after another turn; fail closed until a
  // new compaction establishes a fresh, unedited branch segment.
  if (later.some((entry) => entry.type === "context_edit")) {
    return { allowed: false, detail: "context edit after compaction invalidates growth baseline" };
  }
  const first = later.find((entry) => validAssistantTokens(entry) !== undefined);
  const baseline = first === undefined ? undefined : validAssistantTokens(first);
  if (first !== undefined && eventEntryId === first.id) {
    return { allowed: false, detail: "first post-compaction turn establishes baseline" };
  }
  if (baseline === undefined || currentTokens === null || !Number.isFinite(currentTokens) || currentTokens <= 0) {
    return { allowed: false, detail: "post-compaction baseline or current context is unknown" };
  }
  const growth = currentTokens - baseline;
  return growth >= POST_COMPACTION_GROWTH_TOKENS
    ? { allowed: true, detail: `post-compaction growth ${growth} tokens` }
    : { allowed: false, detail: `post-compaction growth ${Math.max(0, growth)} / ${POST_COMPACTION_GROWTH_TOKENS} tokens` };
}
