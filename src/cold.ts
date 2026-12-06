/**
 * Cold-start detection for pi-cold-start-compaction. Pure: no pi imports, no I/O.
 *
 * Two triggers, deliberately separated by certainty:
 *
 *   Tier A (`evaluateModelSelect`) — the prefix is *guaranteed* cold. A model
 *     change into an opted-in model means the new lane holds zero KV for this
 *     conversation, so compacting now is paid for by the prefill it avoids.
 *
 *   Tier B (`evaluateTurnEnd`) — the prefix is *observed* cold. The engine
 *     reported (via `usage.cacheRead`) that a large prompt was re-prefilled, so
 *     compacting now keeps the next calls cheap.
 *
 * The ratio arithmetic mirrors pi's own `detectCacheMiss()`
 * (`dist/core/cache-stats.d.ts`), which is not exported to extensions.
 */

import type { ColdStartConfig, Threshold } from "./config.js";
import type { AssistantMessage } from "@earendil-works/pi-ai";

/** Token counters from one assistant message's `usage`. Missing fields are 0. */
export interface UsageCounts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** Minimal model shape, so tests need no pi objects. */
export interface ModelRef {
  provider: string;
  id: string;
}

export type TriggerTier = "A" | "B";

/** Gate state at the moment a trigger was evaluated. */
export interface Gates {
  enabled: boolean;
  optedIn: boolean;
  contextOk: boolean;
  cooldownOk: boolean;
  inFlight: boolean;
}

export interface SkipReason {
  kind:
    | "disabled"
    | "not-opted-in"
    | "context-below-minimum"
    | "cooldown"
    | "in-flight"
    | "no-model"
    | "no-usage"
    | "prompt-below-noise-floor"
    | "no-context-usage"
    | "warm"
    | "restore";
  detail: string;
}

export interface TriggerEvaluation {
  tier: TriggerTier;
  shouldCompact: boolean;
  /** Set when compaction was chosen, or when the tier-relevant check succeeded. */
  reason?: string | undefined;
  skip?: SkipReason | undefined;
  gates: Gates;
  /** Cache-hit ratio of the evaluated call, 0..1. Tier A only (context gates). */
  hitRatio?: number | undefined;
  promptTokens?: number | undefined;
  cacheRead?: number | undefined;
  contextPercent?: number | null | undefined;
}

/** Normalise a usage object; anything absent counts as 0. */
export function usageCounts(usage: Partial<UsageCounts> | undefined): UsageCounts {
  const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  return {
    input: num(usage?.input),
    output: num(usage?.output),
    cacheRead: num(usage?.cacheRead),
    cacheWrite: num(usage?.cacheWrite),
  };
}

/** Prompt tokens of a call: the prefix the engine had to materialise. */
export function promptTokensOf(usage: UsageCounts): number {
  return usage.cacheRead + usage.input + usage.cacheWrite;
}

/** Fraction of the prompt served from cache, 0..1. Undefined for an empty prompt. */
export function hitRatioOf(usage: UsageCounts): number | undefined {
  const prompt = promptTokensOf(usage);
  if (prompt <= 0) return undefined;
  return Math.min(1, usage.cacheRead / prompt);
}

/**
 * "Tokens the next call must re-prefill" if the cache is lost: everything the
 * previous call had in its prompt. Reported by callers for status only.
 */
export function expectedNextPrefixOf(usage: UsageCounts): number {
  return promptTokensOf(usage);
}

/** Threshold as a 0..1 ratio, or undefined for a token-denominated threshold. */
export function thresholdRatio(threshold: Threshold): number | undefined {
  return "percent" in threshold ? threshold.percent / 100 : undefined;
}

export function thresholdTokens(threshold: Threshold): number | undefined {
  return "tokens" in threshold ? threshold.tokens : undefined;
}

/**
 * Is a call cold? Percent form: hit ratio under the floor. Token form: fewer
 * cached tokens than the floor. An unknown ratio is *not* cold — no evidence,
 * no action.
 */
export function isColdCall(
  usage: UsageCounts,
  coldFloor: Threshold,
  minPromptTokens: number,
): { cold: boolean; promptTokens: number; hitRatio: number | undefined } {
  const promptTokens = promptTokensOf(usage);
  const hitRatio = hitRatioOf(usage);
  if (promptTokens < minPromptTokens) return { cold: false, promptTokens, hitRatio };

  const ratio = thresholdRatio(coldFloor);
  if (ratio !== undefined) {
    if (hitRatio === undefined) return { cold: false, promptTokens, hitRatio };
    return { cold: hitRatio < ratio, promptTokens, hitRatio };
  }
  const floorTokens = thresholdTokens(coldFloor) ?? 0;
  return { cold: usage.cacheRead < floorTokens, promptTokens, hitRatio };
}

/** "provider/id", lower-cased, for opt-in comparison. */
export function qualifyModelRef(model: ModelRef | undefined): string | undefined {
  if (model === undefined) return undefined;
  return `${model.provider.toLowerCase()}/${model.id.toLowerCase()}`;
}

export function isOptedIn(model: ModelRef | undefined, optIn: readonly string[]): boolean {
  const qualified = qualifyModelRef(model);
  if (qualified === undefined) return false;
  return optIn.some((entry) => entry.toLowerCase() === qualified);
}

const REGEX_SPECIAL = new Set<string>([
  ".", "*", "+", "?", "^", "$", "{", "}", "(", ")", "[", "]", "|", "\\", "/",
]);

const globCache = new Map<string, RegExp | null>();

/**
 * Compile an opt-in pattern. `*` is the only wildcard and matches any run of
 * characters, including none; every other character is literal (dots and regex
 * metacharacters in model ids are escaped), and the match is anchored at both
 * ends of the qualified `provider/id`. Returns null for a rejected pattern.
 */
export function compileOptInPattern(pattern: string): RegExp | null {
  const cached = globCache.get(pattern);
  if (cached !== undefined) return cached;
  const compiled = compileOptInPatternUncached(pattern);
  globCache.set(pattern, compiled);
  return compiled;
}

function compileOptInPatternUncached(pattern: string): RegExp | null {
  const trimmed = pattern.trim().toLowerCase();
  if (trimmed === "" || /\s/.test(trimmed)) return null;
  // "*", "*/*", "**": nothing left but wildcards and separators, so it matches
  // every model on the machine. Refuse it.
  if (trimmed.replace(/[*/]/g, "") === "") return null;
  // Over-matcher guard. The part after the last slash describes the model id
  // (for a slash-free pattern that is the whole pattern). A pattern must pin down
  // at least some literal characters there, and an unqualified one — which is
  // tested against every provider's ids — needs more:
  //   rejected: "**", "a/b*", "*/d*", "*a*"     accepted: "*deepseek*", "*/deepseek*"
  const lastSlash = trimmed.lastIndexOf("/");
  const providerPart = lastSlash === -1 ? "" : trimmed.slice(0, lastSlash);
  const idPart = lastSlash === -1 ? trimmed : trimmed.slice(lastSlash + 1);
  const literalMass = idPart.replace(/[*]/g, "").length;
  // An all-wildcard id is a sweep, which is only legitimate behind a literal
  // provider: "bigwunkus-basalt/*" yes, "*/d*" and "*" no.
  if (literalMass === 0 && (lastSlash === -1 || providerPart.replace(/[*]/g, "") === "")) return null;
  // Unqualified patterns are tested against every provider's ids, so they must
  // pin down a recognisable id fragment: "*deepseek*" yes, "*a*" and "**" no.
  if (lastSlash === -1 && literalMass < 3) return null;
  let source = "^";
  for (const char of trimmed) {
    if (char === "*") source += ".*";
    else if (REGEX_SPECIAL.has(char)) source += `\\${char}`;
    else source += char;
  }
  source += "$";
  try {
    return new RegExp(source, "i");
  } catch {
    return null;
  }
}

/** Is a pattern an id (no wildcard)? Used to keep messages precise. */
export function isExactOptInPattern(pattern: string): boolean {
  return !pattern.includes("*");
}

/**
 * Does the active model match any opt-in pattern? Exact entries compare as plain
 * ids; entries containing `*` are anchored globs. A pattern is tested against the
 * qualified `provider/id`, and a slash-free pattern is additionally tested against
 * the bare id, so `*deepseek*` covers every provider's DeepSeek lane.
 */
export function isOptedInGlob(qualified: string | undefined, patterns: readonly string[]): boolean {
  if (qualified === undefined) return false;
  const target = qualified.toLowerCase();
  const bare = target.includes("/") ? target.slice(target.indexOf("/") + 1) : target;
  for (const pattern of patterns) {
    const normalized = pattern.trim().toLowerCase();
    if (normalized === "") continue;
    if (!normalized.includes("*")) {
      // A pattern without a slash names a model id; with one it names a lane.
      if (normalized === target || (normalized === bare && !normalized.includes("/"))) return true;
      continue;
    }
    const regex = compileOptInPattern(normalized);
    if (regex === null) continue;
    // A pattern with a slash names a lane and is anchored to the qualified id.
    // A pattern without one names a model id, so it is tested against the bare
    // id: "*deepseek*" covers every provider's deepseek model, with `*` allowed
    // to match the empty run, so a leading-position "deepseek-x" matches too.
    if (normalized.includes("/")) {
      if (regex.test(target)) return true;
      continue;
    }
    if (regex.test(bare)) return true;
  }
  return false;
}

/** Patterns that are structurally invalid, for load-time warnings. */
export function invalidOptInPatterns(patterns: readonly string[]): string[] {
  return patterns.filter((pattern) => compileOptInPattern(pattern) === null);
}

/**
 * Is the current context big enough to be worth compacting? Percent form
 * compares against the usage percent; token form compares against the absolute
 * token count (derived from the context window when only a percent is known).
 */
export function contextMeetsMinimum(
  threshold: Threshold,
  contextPercent: number | null,
  contextTokens: number | null,
): boolean {
  if (contextPercent === null) return false;
  if ("percent" in threshold) return contextPercent >= threshold.percent;
  // The token form is unmeasurable without an absolute token count; a 0% context
  // is the only case that is safely comparable, so require the caller to supply it.
  if (contextTokens === null || contextTokens === undefined) return false;
  return contextTokens >= threshold.tokens;
}

function formatThresholdLabel(threshold: Threshold): string {
  return "percent" in threshold
    ? `${threshold.percent}% of the context window`
    : `${threshold.tokens.toLocaleString("en-US")} tokens`;
}

function baseGates(
  config: ColdStartConfig,
  optedIn: boolean,
  contextPercent: number | null,
  contextTokens: number | null,
): Gates {
  const contextOk = contextMeetsMinimum(config.minContext, contextPercent, contextTokens);
  return {
    enabled: config.enabled,
    optedIn,
    contextOk,
    cooldownOk: true,
    inFlight: false,
  };
}

interface GateInput {
  config: ColdStartConfig;
  model: ModelRef | undefined;
  /** Context usage percent 0..100, or null when unknown. */
  contextPercent: number | null;
  inFlight: boolean;
  /** Millis since the last compaction, or null when none has happened. */
  sinceLastCompactionMs: number | null;
  /** Absolute context token count, required by the token form of minContext. */
  contextTokens?: number | null | undefined;
}

interface GateResult {
  gates: Gates;
  skip?: SkipReason | undefined;
  contextPercent: number | null;
}

/** The gates both tiers share, in report order. */
function sharedGates(input: GateInput): GateResult {
  const { config, model, contextPercent, inFlight, sinceLastCompactionMs } = input;
  const gates = baseGates(
    config,
    isOptedInGlob(qualifyModelRef(model), config.optIn),
    contextPercent,
    input.contextTokens ?? null,
  );

  if (!gates.enabled) {
    return { gates, contextPercent, skip: { kind: "disabled", detail: "extension disabled" } };
  }
  if (model === undefined) {
    return { gates, contextPercent, skip: { kind: "no-model", detail: "no active model" } };
  }
  if (!gates.optedIn) {
    return {
      gates,
      contextPercent,
      skip: {
        kind: "not-opted-in",
        detail: `${qualifyModelRef(model)} matches none of the ${config.optIn.length} opt-in pattern(s)`,
      },
    };
  }
  if (contextPercent === null) {
    return {
      gates,
      contextPercent,
      skip: { kind: "no-context-usage", detail: "context usage is unknown" },
    };
  }
  if (!gates.contextOk) {
    return {
      gates,
      contextPercent,
      skip: {
        kind: "context-below-minimum",
        detail: `context ${contextPercent.toFixed(1)}% is below the minimum (${formatThresholdLabel(config.minContext)})`,
      },
    };
  }
  if (inFlight) {
    return {
      gates: { ...gates, inFlight: true },
      contextPercent,
      skip: { kind: "in-flight", detail: "a compaction is already running" },
    };
  }
  gates.cooldownOk = sinceLastCompactionMs === null || sinceLastCompactionMs >= config.cooldownMs;
  if (!gates.cooldownOk) {
    return {
      gates,
      contextPercent,
      skip: {
        kind: "cooldown",
        detail: `last compaction was ${Math.round(sinceLastCompactionMs ?? 0)} ms ago (< ${config.cooldownMs} ms)`,
      },
    };
  }
  return { gates, contextPercent };
}

/** Tier A: a model change whose destination is opted in. */
export function evaluateModelSelect(input: {
  config: ColdStartConfig;
  model: ModelRef | undefined;
  previousModel: ModelRef | undefined;
  source: "set" | "cycle" | "restore";
  contextPercent: number | null;
  contextTokens?: number | null;
  inFlight: boolean;
  sinceLastCompactionMs: number | null;
}): TriggerEvaluation {
  const { config, model, previousModel, source, contextPercent } = input;
  const shared = sharedGates(input);
  const base: TriggerEvaluation = {
    tier: "A",
    shouldCompact: false,
    gates: shared.gates,
    contextPercent: shared.contextPercent,
  };
  if (shared.skip !== undefined) return { ...base, skip: shared.skip };

  // No "is this really a lane change?" gate: a model selection on an opted-in
  // model is *always* a cold prefix. A cross-lane selection names a lane that has
  // never seen this conversation; a same-model re-selection leaves the slot with
  // at most its own prompt, which compaction rewrites anyway; and a restore runs
  // in a new process whose slot is gone. All three are the same fact.
  if (source === "restore" && !config.onRestore) {
    return {
      ...base,
      skip: {
        kind: "restore",
        detail: "session restore starts on a cold lane; opt-in with onRestore=true to include restores",
      },
    };
  }
  const laneChange = qualifyModelRef(model) !== qualifyModelRef(previousModel);
  return {
    ...base,
    shouldCompact: true,
    reason: `${
      source === "restore"
        ? `restored onto ${qualifyModelRef(model)}`
        : laneChange
          ? `switched to ${qualifyModelRef(model)} from ${qualifyModelRef(previousModel) ?? "no previous model"}`
          : `model selection re-selected ${qualifyModelRef(model)}`
    }; that lane has zero cache for ${Math.round(contextPercent ?? 0)}% of context`,
  };
}

/** Tier B: measured evidence that the just-finished call was re-prefilled. */
export function evaluateTurnEnd(input: {
  config: ColdStartConfig;
  model: ModelRef | undefined;
  usage: Partial<UsageCounts> | undefined;
  contextPercent: number | null;
  contextTokens?: number | null;
  inFlight: boolean;
  sinceLastCompactionMs: number | null;
  /** True when the model changed after the previous assistant message. */
  modelChangedSinceLastMessage?: boolean;
}): TriggerEvaluation {
  const { config, model, usage, contextPercent, modelChangedSinceLastMessage } = input;
  const counts = usageCounts(usage);
  const promptTokens = promptTokensOf(counts);
  const hitRatio = hitRatioOf(counts);
  const shared = sharedGates(input);
  const base: TriggerEvaluation = {
    tier: "B",
    shouldCompact: false,
    gates: shared.gates,
    hitRatio,
    promptTokens,
    cacheRead: counts.cacheRead,
    contextPercent: shared.contextPercent,
  };
  if (shared.skip !== undefined) return { ...base, skip: shared.skip };

  if (counts.input + counts.cacheRead + counts.cacheWrite === 0) {
    return { ...base, skip: { kind: "no-usage", detail: "the message reported no prompt tokens" } };
  }

  const verdict = isColdCall(counts, config.coldFloor, config.minPromptTokens);
  // A model change between assistant messages means this lane prefilled the
  // whole prefix, so the call is cold whatever the ratio says. SPEC §3.2.
  const forcedByLaneChange = modelChangedSinceLastMessage === true;
  if (!verdict.cold && !forcedByLaneChange) {
    const skipKind =
      verdict.promptTokens < config.minPromptTokens ? "prompt-below-noise-floor" : "warm";
    return {
      ...base,
      hitRatio: verdict.hitRatio,
      promptTokens: verdict.promptTokens,
      skip: {
        kind: skipKind,
        detail:
          skipKind === "warm"
            ? `cache hit ${pct(verdict.hitRatio)} of ${num(verdict.promptTokens)} prompt tokens is at or above the floor`
            : `prompt of ${num(verdict.promptTokens)} tokens is under the ${num(config.minPromptTokens)} noise floor`,
      },
    };
  }
  if (forcedByLaneChange) {
    return {
      ...base,
      hitRatio: verdict.hitRatio,
      promptTokens: verdict.promptTokens,
      shouldCompact: true,
      reason: `model changed mid-run, so ${num(verdict.promptTokens)} prompt tokens were re-prefilled (cache hit ${pct(verdict.hitRatio)})`,
    };
  }

  const floorLabel =
    "percent" in config.coldFloor ? `${config.coldFloor.percent}%` : `${num(config.coldFloor.tokens ?? 0)} tokens`;
  return {
    ...base,
    hitRatio: verdict.hitRatio,
    promptTokens: verdict.promptTokens,
    shouldCompact: true,
    reason: `cache hit ${pct(verdict.hitRatio)} of ${num(verdict.promptTokens)} prompt tokens is below the ${floorLabel} floor`,
  };
}

function pct(ratio: number | undefined): string {
  return ratio === undefined ? "n/a" : `${(ratio * 100).toFixed(1)}%`;
}

function num(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

/** Rolling record of every trigger evaluation, newest last. */
export interface DecisionRecord {
  at: number;
  tier: TriggerTier;
  action: "compact" | "skip";
  detail: string;
  hitRatio?: number | undefined;
  promptTokens?: number | undefined;
  contextPercent?: number | null | undefined;
  model?: string | undefined;
}

/**
 * Decides whether a *skip* deserves a user-visible notice.
 *
 * Routine skips must never notify: Tier B evaluates every turn, so a per-turn
 * notice ("context 18.1% is below the minimum") becomes a wall of entries in the
 * session log, which pi renders permanently — there is no fading toast to use.
 * The decision log always records every evaluation; this only gates the notices.
 *
 * Policy: Tier B skips are silent. A Tier A skip (a user-initiated model change)
 * announces once per skip kind, and stays quiet when the same kind repeats inside
 * the window. Compaction firings and failures never go through this.
 */
/**
 * True when the summarizer stopped because it ran out of output room rather than
 * finishing. `stopReason: "length"` is authoritative; the token-count test covers
 * providers that only report a capped usage figure. An aborted call is not a cap.
 */
export function hitOutputCap(response: AssistantMessage, budget: number, signal: AbortSignal): boolean {
  if (signal.aborted) return false;
  if (response.stopReason === "length") return true;
  const spent = response.usage?.output ?? 0;
  return spent >= budget;
}

export class SkipAnnouncer {
  private readonly announced = new Map<string, number>();

  constructor(private readonly repeatMs: number = 10 * 60_000) {}

  shouldAnnounce(tier: TriggerTier, skip: SkipReason | undefined, now: number = Date.now()): boolean {
    if (skip === undefined) return false;
    if (tier === "B") return false;
    const key = `${tier}:${skip.kind}`;
    const last = this.announced.get(key);
    if (last !== undefined && now - last < this.repeatMs) return false;
    this.announced.set(key, now);
    return true;
  }

  /** Forget a kind, so the next occurrence announces again (used on config change). */
  reset(): void {
    this.announced.clear();
  }
}

export class DecisionLog {
  private readonly entries: DecisionRecord[] = [];

  constructor(private readonly capacity: number = 20) {}

  push(record: DecisionRecord): void {
    this.entries.push(record);
    while (this.entries.length > this.capacity) this.entries.shift();
  }

  /** Newest last. */
  all(): readonly DecisionRecord[] {
    return this.entries;
  }

  latest(count: number): readonly DecisionRecord[] {
    return this.entries.slice(Math.max(0, this.entries.length - count));
  }

  last(): DecisionRecord | undefined {
    return this.entries.at(-1);
  }

  countByAction(action: DecisionRecord["action"]): number {
    return this.entries.filter((entry) => entry.action === action).length;
  }

  clear(): void {
    this.entries.length = 0;
  }
}

/** Format a ratio as a percent string, for status lines. */
export function formatRatio(ratio: number | undefined): string {
  return pct(ratio);
}

/** Format a token count with thousands separators. */
export function formatTokens(value: number | undefined): string {
  return value === undefined ? "n/a" : num(value);
}
