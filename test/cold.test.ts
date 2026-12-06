/**
 * Unit tests for src/cold.ts — SPEC.md §11 "Test plan" (pure unit section):
 *
 *   - Hit ratio: cold `0/40000`, warm `39800/40000`, boundary at exactly 20%.
 *   - Floor forms: percent vs tokens produce the same verdict on a calibrated prompt.
 *   - Noise floor: 6000-token cold prompt is ignored; 9000-token cold prompt fires.
 *   - Model change between assistant messages forces cold; identical model does not.
 *   - Gate table: each of enabled, opt-in, minContext, cooldown, in-flight independently
 *     blocks; all-pass fires exactly once.
 *   - Restore source skipped by default, fires with `onRestore: true`.
 *
 * Pure module: no Pi runtime, no I/O, no timers.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";

import {
  DecisionLog,
  compileOptInPattern,
  contextMeetsMinimum,
  evaluateModelSelect,
  evaluateTurnEnd,
  expectedNextPrefixOf,
  formatRatio,
  formatTokens,
  hitRatioOf,
  isColdCall,
  isExactOptInPattern,
  isOptedIn,
  isOptedInGlob,
  invalidOptInPatterns,
  promptTokensOf,
  qualifyModelRef,
  SkipAnnouncer,
  thresholdRatio,
  thresholdTokens,
  usageCounts,
  type DecisionRecord,
  type ModelRef,
  type SkipReason,
  type TriggerEvaluation,
  type UsageCounts,
} from "../src/cold.js";

import { DEFAULTS, type ColdStartConfig, type Threshold } from "../src/config.js";

type SkipKind = SkipReason["kind"];
type ModelSelectInput = Parameters<typeof evaluateModelSelect>[0];
type TurnEndInput = Parameters<typeof evaluateTurnEnd>[0];

// ---------------------------------------------------------------- helpers ---

/** Opt-in roster used by every gate/trigger test. */
const OPT_IN: readonly string[] = ["test/alpha", "test/beta"];

const ALPHA: ModelRef = { provider: "test", id: "alpha" };
const BETA: ModelRef = { provider: "test", id: "beta" };
/** Deliberately absent from OPT_IN. */
const GAMMA: ModelRef = { provider: "test", id: "gamma" };

/** A fresh, independent config so no test can mutate a shared object. */
function config(overrides: Partial<ColdStartConfig> = {}): ColdStartConfig {
  const base: ColdStartConfig = {
    ...DEFAULTS,
    enabled: true,
    optIn: [...OPT_IN],
    minContext: { percent: 20 },
    coldFloor: { percent: 20 },
    minPromptTokens: 8000,
    cooldownMs: 60_000,
    onRestore: false,
    summarizer: { ...DEFAULTS.summarizer, fallbacks: [...DEFAULTS.summarizer.fallbacks] },
  };
  return { ...base, ...overrides };
}

/** Usage counters; every omitted field is 0, mirroring `usageCounts`. */
function usage(
  seed: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } = {},
): UsageCounts {
  return {
    input: seed.input ?? 0,
    output: seed.output ?? 0,
    cacheRead: seed.cacheRead ?? 0,
    cacheWrite: seed.cacheWrite ?? 0,
  };
}

/** Cold evidence at the default floor: 40 000 prompt tokens, zero cache reads. */
const COLD_USAGE: UsageCounts = usage({ input: 40_000, output: 200 });
/** Warm evidence: 39 800 of a 40 000-token prompt served from cache. */
const WARM_USAGE: UsageCounts = usage({ cacheRead: 39_800, input: 200, output: 200 });

/** Tier A call with all gates passing: beta -> alpha at 30 % context. */
function tierA(overrides: Partial<ModelSelectInput> = {}): TriggerEvaluation {
  return evaluateModelSelect({
    config: config(),
    model: ALPHA,
    previousModel: BETA,
    source: "set",
    contextPercent: 30,
    inFlight: false,
    sinceLastCompactionMs: null,
    ...overrides,
  });
}

/** Tier B call with all gates passing and cold usage. */
function tierB(overrides: Partial<TurnEndInput> = {}): TriggerEvaluation {
  return evaluateTurnEnd({
    config: config(),
    model: ALPHA,
    usage: COLD_USAGE,
    contextPercent: 30,
    inFlight: false,
    sinceLastCompactionMs: null,
    ...overrides,
  });
}

function assertFires(ev: TriggerEvaluation): void {
  assert.equal(ev.shouldCompact, true, `expected a fire, got skip ${ev.skip?.kind ?? "none"}`);
  assert.equal(ev.skip, undefined);
  assert.ok(ev.reason !== undefined && ev.reason.length > 0, "a fire carries a reason");
}

function assertSkips(ev: TriggerEvaluation, kind: SkipKind): void {
  assert.equal(ev.shouldCompact, false);
  assert.equal(ev.skip?.kind, kind, `skip detail: ${ev.skip?.detail ?? "none"}`);
  assert.ok(ev.skip !== undefined && ev.skip.detail.length > 0, "a skip carries a detail");
}

interface GateCase {
  readonly label: string;
  readonly expected: SkipKind;
  readonly a: Partial<ModelSelectInput>;
  readonly b: Partial<TurnEndInput>;
}

/** Each row blocks on exactly one gate; every other gate stays open. */
const BLOCKING_GATES: readonly GateCase[] = [
  {
    label: "enabled=false",
    expected: "disabled",
    a: { config: config({ enabled: false }) },
    b: { config: config({ enabled: false }) },
  },
  {
    label: "model not in optIn",
    expected: "not-opted-in",
    a: { model: GAMMA },
    b: { model: GAMMA },
  },
  {
    label: "context below minContext",
    expected: "context-below-minimum",
    a: { contextPercent: 10 },
    b: { contextPercent: 10 },
  },
  {
    label: "inFlight=true",
    expected: "in-flight",
    a: { inFlight: true },
    b: { inFlight: true },
  },
  {
    label: "cooldown not elapsed",
    expected: "cooldown",
    a: { sinceLastCompactionMs: 1_000 },
    b: { sinceLastCompactionMs: 1_000 },
  },
];

// --------------------------------------------------- hit-ratio math (§11) ---

describe("hit-ratio math — cold 0/40000, warm 39800/40000, 20 % floor boundary", () => {
  test("promptTokensOf counts cacheRead + input + cacheWrite", () => {
    assert.equal(promptTokensOf(COLD_USAGE), 40_000);
    assert.equal(promptTokensOf(WARM_USAGE), 40_000);
    assert.equal(
      promptTokensOf(usage({ cacheRead: 1_000, input: 2_000, cacheWrite: 3_000, output: 999 })),
      6_000,
      "output is never part of the prompt",
    );
  });

  test("hitRatioOf is cacheRead over prompt, capped at 1; undefined for an empty prompt", () => {
    assert.equal(hitRatioOf(COLD_USAGE), 0);
    assert.equal(hitRatioOf(WARM_USAGE), 0.995);
    assert.equal(hitRatioOf(usage({ cacheRead: 10, input: 0 })), 1);
    assert.equal(hitRatioOf(usage()), undefined);
  });

  test("cold cacheRead 0 / prompt 40000 -> cold", () => {
    const verdict = isColdCall(COLD_USAGE, { percent: 20 }, 8_000);
    assert.equal(verdict.promptTokens, 40_000);
    assert.equal(verdict.hitRatio, 0);
    assert.equal(verdict.cold, true);
  });

  test("warm 39800/40000 -> not cold", () => {
    const verdict = isColdCall(WARM_USAGE, { percent: 20 }, 8_000);
    assert.equal(verdict.promptTokens, 40_000);
    assert.equal(verdict.hitRatio, 0.995);
    assert.equal(verdict.cold, false);
  });

  test("exactly at the 20 % floor boundary -> NOT cold (the floor is 'below', strict)", () => {
    const boundary = usage({ cacheRead: 8_000, input: 32_000 });
    const verdict = isColdCall(boundary, { percent: 20 }, 8_000);
    assert.equal(verdict.hitRatio, 0.2);
    assert.equal(verdict.cold, false);
    // One token more cached stays warm; one token less crosses the strict floor.
    assert.equal(isColdCall(usage({ cacheRead: 8_001, input: 31_999 }), { percent: 20 }, 8_000).cold, false);
    assert.equal(isColdCall(usage({ cacheRead: 7_999, input: 32_001 }), { percent: 20 }, 8_000).cold, true);
  });

  test("the same three cases through Tier B: cold fires, warm and boundary skip 'warm'", () => {
    assertFires(tierB({ usage: COLD_USAGE }));
    assertSkips(tierB({ usage: WARM_USAGE }), "warm");
    assertSkips(tierB({ usage: usage({ cacheRead: 8_000, input: 32_000 }) }), "warm");
  });

  test("unknown usage (all zeros) -> not cold, skip kind 'no-usage'", () => {
    const ev = tierB({ usage: usage() });
    assertSkips(ev, "no-usage");
    assert.equal(ev.hitRatio, undefined, "an empty prompt has no ratio");
    assert.equal(tierB({ usage: undefined }).skip?.kind, "no-usage");
    assert.equal(isColdCall(usage(), { percent: 20 }, 8_000).cold, false);
  });

  test("usageCounts normalises missing, negative and non-finite fields to 0", () => {
    assert.deepEqual(usageCounts({ input: 5 }), { input: 5, output: 0, cacheRead: 0, cacheWrite: 0 });
    assert.deepEqual(usageCounts(undefined), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    assert.deepEqual(
      usageCounts({ input: -3, cacheRead: Number.NaN, cacheWrite: Number.POSITIVE_INFINITY }),
      { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    );
  });

  test("expectedNextPrefixOf reports the prompt the next call must re-prefill", () => {
    assert.equal(expectedNextPrefixOf(COLD_USAGE), 40_000);
  });

  test("formatRatio / formatTokens render status strings", () => {
    assert.equal(formatRatio(0.995), "99.5%");
    assert.equal(formatRatio(undefined), "n/a");
    assert.equal(formatTokens(40_000), "40,000");
    assert.equal(formatTokens(undefined), "n/a");
  });
});

// ------------------------------------------------ floor forms (§11) ---------

describe("floor forms — percent and tokens agree on a 400 000-token prompt (20 % == 80 000)", () => {
  const PERCENT_FLOOR: Threshold = { percent: 20 };
  const TOKEN_FLOOR: Threshold = { tokens: 80_000 };
  const CALIBRATED_PROMPT = 400_000;

  function calibrated(cacheRead: number): UsageCounts {
    return usage({ cacheRead, input: CALIBRATED_PROMPT - cacheRead });
  }

  test("thresholdRatio / thresholdTokens read only their own denomination", () => {
    assert.equal(thresholdRatio(PERCENT_FLOOR), 0.2);
    assert.equal(thresholdTokens(PERCENT_FLOOR), undefined);
    assert.equal(thresholdTokens(TOKEN_FLOOR), 80_000);
    assert.equal(thresholdRatio(TOKEN_FLOOR), undefined);
  });

  for (const [label, cacheRead] of [
    ["cold (0 cached)", 0],
    ["boundary (80 000 cached == 20 %)", 80_000],
    ["warm (100 000 cached == 25 %)", 100_000],
    ["just under the floor (79 999 cached)", 79_999],
  ] as const) {
    test(`both forms agree: ${label}`, () => {
      const counts = calibrated(cacheRead);
      assert.equal(promptTokensOf(counts), CALIBRATED_PROMPT);
      const byPercent = isColdCall(counts, PERCENT_FLOOR, 8_000).cold;
      const byTokens = isColdCall(counts, TOKEN_FLOOR, 8_000).cold;
      assert.equal(byTokens, byPercent);
      // And the expected verdict spelled out, so agreement cannot be "both wrong".
      assert.equal(byPercent, cacheRead < CALIBRATED_PROMPT * 0.2);
    });
  }

  test("the two forms produce the same Tier B decision on the calibrated prompt", () => {
    const counts = calibrated(0);
    const percent = tierB({ config: config({ coldFloor: PERCENT_FLOOR }), usage: counts });
    const tokens = tierB({ config: config({ coldFloor: TOKEN_FLOOR }), usage: counts });
    assert.equal(percent.shouldCompact, true);
    assert.equal(tokens.shouldCompact, percent.shouldCompact);
    assert.equal(tokens.promptTokens, percent.promptTokens);
  });
});

// ------------------------------------------------ noise floor (§11) ---------

describe("noise floor — 6000-token cold prompt ignored, 9000-token cold prompt fires", () => {
  test("prompt 6000 with cacheRead 0 -> not cold, skip kind 'prompt-below-noise-floor'", () => {
    const small = usage({ input: 6_000 });
    const verdict = isColdCall(small, { percent: 20 }, 8_000);
    assert.equal(verdict.cold, false);
    assert.equal(verdict.promptTokens, 6_000);
    assertSkips(tierB({ usage: small }), "prompt-below-noise-floor");
  });

  test("prompt 9000 with cacheRead 0 -> cold, fires", () => {
    const big = usage({ input: 9_000 });
    assert.equal(isColdCall(big, { percent: 20 }, 8_000).cold, true);
    assertFires(tierB({ usage: big }));
  });

  test("the noise floor is configurable: raising it to 10 000 silences the 9000 prompt", () => {
    assertSkips(
      tierB({ config: config({ minPromptTokens: 10_000 }), usage: usage({ input: 9_000 }) }),
      "prompt-below-noise-floor",
    );
  });
});

// ------------------------------------- model change mid-run (§11) -----------

describe("model change between assistant messages (SPEC §3.2) — forces cold; identical model does not", () => {
  test("same model (flag absent / false): a warm turn stays a 'warm' skip", () => {
    assertSkips(tierB({ usage: WARM_USAGE }), "warm");
    assertSkips(tierB({ usage: WARM_USAGE, modelChangedSinceLastMessage: false }), "warm");
  });

  test("modelChangedSinceLastMessage: true forces cold in Tier B", () => {
    // SPEC §3.2: a lane change between assistant messages means the engine
    // prefilled the whole prefix, so the call is cold whatever the ratio reports.
    assertFires(tierB({ usage: WARM_USAGE, modelChangedSinceLastMessage: true }));
  });

  test("a lane change forces cold on a warm turn and annotates an already-cold one", () => {
    assertFires(tierB({ usage: WARM_USAGE, modelChangedSinceLastMessage: true }));
    assertFires(tierB({ usage: COLD_USAGE, modelChangedSinceLastMessage: true }));
    assert.match(tierB({ usage: WARM_USAGE, modelChangedSinceLastMessage: true }).reason ?? "", /model changed mid-run/);
  });
});

// ------------------------------------------------ gate table (§11) ----------

describe("gate table (SPEC §3, §11) — each gate independently blocks, both tiers", () => {
  for (const gate of BLOCKING_GATES) {
    test(`Tier A · gate ${gate.label} blocks`, () => {
      const ev = tierA(gate.a);
      assert.equal(ev.tier, "A");
      assertSkips(ev, gate.expected);
    });

    test(`Tier B · gate ${gate.label} blocks`, () => {
      const ev = tierB(gate.b);
      assert.equal(ev.tier, "B");
      assertSkips(ev, gate.expected);
    });
  }

  test("Tier A · all-pass fires", () => {
    assertFires(tierA());
  });

  test("Tier B · all-pass fires", () => {
    assertFires(tierB());
  });

  test("all-pass fires exactly once across the whole table, per tier", () => {
    const firesA = BLOCKING_GATES.filter((g) => tierA(g.a).shouldCompact).length;
    const firesB = BLOCKING_GATES.filter((g) => tierB(g.b).shouldCompact).length;
    assert.equal(firesA, 0, "no single blocked gate may fire");
    assert.equal(firesB, 0);
    assert.equal(tierA().shouldCompact, true, "and the all-pass case fires");
    assert.equal(tierB().shouldCompact, true);
  });

  test("the gate snapshot is reported on the evaluation, including the blocking flag", () => {
    const open = tierA();
    assert.deepEqual(open.gates, {
      enabled: true,
      optedIn: true,
      contextOk: true,
      cooldownOk: true,
      inFlight: false,
    });
    assert.equal(tierA({ inFlight: true }).gates.inFlight, true);
    assert.equal(tierA({ sinceLastCompactionMs: 1_000 }).gates.cooldownOk, false);
    assert.equal(tierA({ sinceLastCompactionMs: 60_000 }).shouldCompact, true, "elapsed == cooldownMs is elapsed");
    assert.equal(tierA({ sinceLastCompactionMs: null }).shouldCompact, true, "never compacted => no cooldown");
    assert.equal(tierA({ config: config({ cooldownMs: 0 }) , sinceLastCompactionMs: 0 }).shouldCompact, true);
    assert.equal(tierA({ config: config({ enabled: false }) }).gates.enabled, false);
    assert.equal(tierA({ model: GAMMA }).gates.optedIn, false);
    assert.equal(tierA({ contextPercent: 10 }).gates.contextOk, false);
  });

  test("unknown context usage is its own skip, before the context minimum", () => {
    assertSkips(tierA({ contextPercent: null }), "no-context-usage");
    assertSkips(tierB({ contextPercent: null }), "no-context-usage");
  });

  test("no active model is its own skip", () => {
    assertSkips(tierA({ model: undefined }), "no-model");
    assertSkips(tierB({ model: undefined }), "no-model");
  });

  test("gate order: disabled beats every later gate", () => {
    assert.equal(
      tierA({ config: config({ enabled: false }), model: GAMMA, contextPercent: 1, inFlight: true }).skip?.kind,
      "disabled",
    );
  });
});

// ------------------------------------------------ Tier A (§11) --------------

describe("Tier A (SPEC §3.1) — proactive compaction on a model swap into an opted-in model", () => {
  test("switching INTO an opted-in model at 30 % context fires", () => {
    const ev = tierA();
    assert.equal(ev.tier, "A");
    assertFires(ev);
    assert.equal(ev.contextPercent, 30);
    assert.match(ev.reason ?? "", /switched to test\/alpha/);
    assert.match(ev.reason ?? "", /from test\/beta/);
  });

  test("switching to a NON-opted model does not fire", () => {
    assertSkips(tierA({ model: GAMMA, previousModel: ALPHA }), "not-opted-in");
  });

  test("swapping AWAY from an opted-in model to a non-opted one does nothing (SPEC §3.1)", () => {
    assertSkips(tierA({ model: GAMMA, previousModel: ALPHA }), "not-opted-in");
  });

  test("re-selecting the same model fires Tier A — a model selection is always a cold prefix", () => {
    const ev = tierA({ model: ALPHA, previousModel: ALPHA });
    assertFires(ev);
    assert.match(ev.reason ?? "", /model selection re-selected test\/alpha/);
  });

  test("same-model identity is qualified, so provider casing is irrelevant to the re-selection", () => {
    const ev = tierA({ model: { provider: "TEST", id: "Alpha" }, previousModel: ALPHA });
    assertFires(ev);
    assert.match(ev.reason ?? "", /re-selected test\/alpha/);
  });

  test("no previous model is a real swap, not a same-model skip", () => {
    const ev = tierA({ previousModel: undefined });
    assertFires(ev);
    assert.match(ev.reason ?? "", /no previous model/);
  });

  test('source "restore" is skipped with onRestore=false', () => {
    const ev = tierA({ source: "restore" });
    assertSkips(ev, "restore");
    assert.match(ev.skip?.detail ?? "", /onRestore=true to include restores/);
  });

  test('source "restore" fires with onRestore=true', () => {
    assertFires(tierA({ source: "restore", config: config({ onRestore: true }) }));
  });

  for (const source of ["set", "cycle"] as const) {
    test(`source "${source}" is not gated by onRestore`, () => {
      assertFires(tierA({ source }));
    });
  }

  test("context below minContext does not fire", () => {
    assertSkips(tierA({ contextPercent: 19 }), "context-below-minimum");
    // The gate is `>=`, so a context exactly at the minimum qualifies.
    assertFires(tierA({ contextPercent: 20 }));
  });

  test("the minContext minimum is the configured value, not a hard 20 %", () => {
    assertSkips(tierA({ contextPercent: 30, config: config({ minContext: { percent: 35 } }) }), "context-below-minimum");
    assertFires(tierA({ contextPercent: 40, config: config({ minContext: { percent: 35 } }) }));
  });
});

// ------------------------- Tier A + token-form minContext (§11 / §6) --------

describe("Tier A with a token-form minContext requires contextTokens", () => {
  const TOKEN_MIN: Threshold = { tokens: 100_000 };

  test("a percent-only call (no contextTokens) must not fire when the token form is configured", () => {
    assertSkips(tierA({ config: config({ minContext: TOKEN_MIN }), contextPercent: 50 }), "context-below-minimum");
  });

  test("contextTokens at or above the token minimum fires, below it does not", () => {
    const base = { config: config({ minContext: TOKEN_MIN }), contextPercent: 50 } as const;
    assertFires(tierA({ ...base, contextTokens: 100_000 }));
    assertFires(tierA({ ...base, contextTokens: 200_000 }));
    assertSkips(tierA({ ...base, contextTokens: 99_999 }), "context-below-minimum");
  });

  test("an explicit null contextTokens behaves like an absent one", () => {
    assertSkips(
      tierA({ config: config({ minContext: TOKEN_MIN }), contextPercent: 50, contextTokens: null }),
      "context-below-minimum",
    );
  });

  test("Tier B applies the same token-form rule", () => {
    assertSkips(tierB({ config: config({ minContext: TOKEN_MIN }), contextPercent: 50 }), "context-below-minimum");
    assertFires(tierB({ config: config({ minContext: TOKEN_MIN }), contextPercent: 50, contextTokens: 150_000 }));
  });

  test("contextMeetsMinimum: percent form compares the percent, null context never qualifies", () => {
    assert.equal(contextMeetsMinimum({ percent: 20 }, 20, null), true);
    assert.equal(contextMeetsMinimum({ percent: 20 }, 19.99, null), false);
    assert.equal(contextMeetsMinimum({ percent: 20 }, null, 999_999), false);
    assert.equal(contextMeetsMinimum({ tokens: 100 }, 50, 100), true);
    assert.equal(contextMeetsMinimum({ tokens: 100 }, 50, 99), false);
    assert.equal(contextMeetsMinimum({ tokens: 100 }, 50, null), false);
  });
});

// ------------------------------------------- qualification (§3, §6) ---------

describe("qualification is case-insensitive on both sides", () => {
  test('qualifyModelRef lower-cases "Provider/ID" to "provider/id"', () => {
    assert.equal(qualifyModelRef({ provider: "Provider", id: "ID" }), "provider/id");
    assert.equal(qualifyModelRef({ provider: "BIGWUNKUS-BASALT", id: "Qwen4-35B-A3B" }), "bigwunkus-basalt/qwen4-35b-a3b");
    assert.equal(qualifyModelRef(undefined), undefined);
  });

  test("config entry 'provider/id' matches model Provider/ID", () => {
    assert.equal(isOptedIn({ provider: "Provider", id: "ID" }, ["provider/id"]), true);
  });

  test("config entry 'Provider/ID' matches model provider/id", () => {
    assert.equal(isOptedIn({ provider: "provider", id: "id" }, ["Provider/ID"]), true);
  });

  test("both sides upper-cased still match", () => {
    assert.equal(isOptedIn({ provider: "PROVIDER", id: "ID" }, ["providER/id"]), true);
  });

  test("no match without the provider, and undefined model never qualifies", () => {
    assert.equal(isOptedIn({ provider: "other", id: "id" }, ["provider/id"]), false);
    assert.equal(isOptedIn({ provider: "provider", id: "id" }, []), false);
    assert.equal(isOptedIn(undefined, ["provider/id"]), false);
  });

  test("the opt-in gate uses the case-insensitive form end to end", () => {
    assertFires(
      tierA({
        config: config({ optIn: ["TEST/ALPHA", "Test/Beta"] }),
        model: { provider: "Test", id: "Alpha" },
        previousModel: BETA,
      }),
    );
  });
});

// ------------------------------------------------- opt-in globs (§6) ------

describe("opt-in glob matcher — isOptedInGlob / compileOptInPattern / invalidOptInPatterns", () => {
  const DEEPSEEK_IQ2XXS = "bigwunkus-basalt/deepseek-v4.1-flash-basalt-iq2xxs";
  const DEEPSEEK_IQ1M = "bigwunkus-basalt/deepseek-v4.1-flash-basalt-iq1m";
  /** Zero characters before "deepseek" in the id part. */
  const DEEPSEEK_BARE = "sparkus/deepseek";
  const QWEN = "bigwunkus-basalt/qwen4-35b-a3b-basalt-nvfp4";

  test('"*deepseek*" matches the three deepseek ids, including one with zero characters before the word', () => {
    for (const qualified of [DEEPSEEK_IQ2XXS, DEEPSEEK_IQ1M, DEEPSEEK_BARE]) {
      assert.equal(isOptedInGlob(qualified, ["*deepseek*"]), true, qualified);
    }
  });

  test('"*deepseek*" does NOT match the qwen lane', () => {
    assert.equal(isOptedInGlob(QWEN, ["*deepseek*"]), false);
  });

  test('"bigwunkus-basalt/*" matches every model on that provider and none on another', () => {
    assert.equal(isOptedInGlob(DEEPSEEK_IQ2XXS, ["bigwunkus-basalt/*"]), true);
    assert.equal(isOptedInGlob(QWEN, ["bigwunkus-basalt/*"]), true);
    assert.equal(isOptedInGlob("sparkus-basalt/deepseek-v4.1-flash", ["bigwunkus-basalt/*"]), false);
  });

  test("the dot is literal, not a regex wildcard: \"deepseek.\" does not match \"deepseekX\"", () => {
    assert.equal(isOptedInGlob("provider/deepseekX", ["deepseek."]), false);
    assert.equal(isOptedInGlob("provider/deepseekx.q", ["deepseek."]), false);
    assert.equal(isOptedInGlob("provider/deepseek.", ["deepseek."]), true, "the literal dot does match");
    assert.equal(compileOptInPattern("deepseek.")?.test("provider/deepseekx"), false);
  });

  test("exact ids still match exactly, and case-insensitively on both sides", () => {
    assert.equal(isOptedInGlob(DEEPSEEK_IQ2XXS, [DEEPSEEK_IQ2XXS]), true);
    assert.equal(isOptedInGlob(DEEPSEEK_IQ2XXS.toUpperCase(), [DEEPSEEK_IQ2XXS]), true);
    assert.equal(isOptedInGlob(DEEPSEEK_IQ2XXS, [DEEPSEEK_IQ2XXS.toUpperCase()]), true);
    assert.equal(isOptedInGlob(DEEPSEEK_IQ2XXS, [DEEPSEEK_IQ1M]), false);
    assert.equal(isExactOptInPattern(DEEPSEEK_IQ2XXS), true);
    assert.equal(isExactOptInPattern("*deepseek*"), false);
  });

  test("a pattern without a slash is also tested against the bare model id", () => {
    assert.equal(isOptedInGlob("anyprovider/deepseek-v4.1-flash", ["deepseek-v4.1-flash"]), true);
    assert.equal(isOptedInGlob("test/alpha", ["alpha"]), true);
    assert.equal(isOptedInGlob("test/alpha2", ["alpha"]), false, "exact bare ids are anchored, not prefixes");
    assert.equal(isOptedInGlob("test/alpha", ["test/alp"]), false, "a qualified exact id is not a prefix");
  });

  test("matching is anchored at both ends of the qualified id", () => {
    assert.equal(compileOptInPattern("deepseek")?.test("xdeepseekx"), false);
    assert.equal(compileOptInPattern("*deepseek*")?.test("xdeepseekx"), true);
  });

  test("invalidOptInPatterns rejects bare-wildcard and whitespace patterns", () => {
    assert.deepEqual(invalidOptInPatterns(["*", "**", " * ", "a b/c", "*deepseek*"]), ["*", "**", " * ", "a b/c"]);
    assert.deepEqual(invalidOptInPatterns(["*deepseek*", "provider/*", "a/b*"]), []);
    assert.equal(compileOptInPattern("*"), null, "a bare wildcard would opt in the whole machine");
    assert.equal(compileOptInPattern("**"), null);
    assert.equal(compileOptInPattern("a b/c"), null, "whitespace is rejected");
    assert.ok(compileOptInPattern("*deepseek*") instanceof RegExp);
  });

  test("the over-matcher guard: sweeps need a literal provider, id families need literals", () => {
    assert.equal(compileOptInPattern("bigwunkus-basalt/*") instanceof RegExp, true, "a sweep behind a literal provider is fine");
    assert.equal(compileOptInPattern("*/deepseek*") instanceof RegExp, true, "a qualified id family is fine");
    assert.equal(compileOptInPattern("*/*"), null, "a wildcarded provider with an all-wildcard id is machine-wide");
    assert.equal(compileOptInPattern("*/d*") instanceof RegExp, true, "the id part pins a literal, so it is an id family");
    assert.equal(compileOptInPattern("*deepseek*") instanceof RegExp, true, "the documented id-family form");
    assert.equal(compileOptInPattern("*a*"), null, "an unqualified pattern needs real literal mass");
    assert.equal(compileOptInPattern("**"), null);
    assert.equal(isOptedInGlob(QWEN, ["bigwunkus-basalt/*"]), true);
    assert.equal(isOptedInGlob("sparkus-llama/qwen-3.8-27b-q4k", ["bigwunkus-basalt/*"]), false);
  });

  test('"*/*" is refused as a machine-wide opt-in', () => {
    // The guard strips wildcards and separators together, so "*/*" reduces to nothing.
    assert.deepEqual(invalidOptInPatterns(["*", "*/*", "a b/c", "*deepseek*"]), ["*", "*/*", "a b/c"]);
    assert.equal(compileOptInPattern("*/*"), null);
    assert.equal(isOptedInGlob(DEEPSEEK_IQ2XXS, ["*/*"]), false, "a machine-wide pattern must not opt in");
  });

  test("no model, an empty pattern list and rejected patterns never opt in", () => {
    assert.equal(isOptedInGlob(undefined, ["*deepseek*"]), false);
    assert.equal(isOptedInGlob(DEEPSEEK_IQ2XXS, []), false);
    assert.equal(isOptedInGlob(DEEPSEEK_IQ2XXS, ["*", "**"]), false, "rejected patterns are skipped, not wildcards");
    assert.equal(isOptedInGlob(DEEPSEEK_IQ2XXS, ["a b/c"]), false);
  });

  test("a '*/*' opt-in entry does not opt in every model on the machine", {
    // Same root cause as the "*/*" refusal test above (src/cold.ts:174).
    // Expected: false — the safety comment at :173 says this must be refused.
    // Actual: true, because it compiles to /^.*\/.*$/i and every qualified id has a slash.      "defeating the documented opt-in safety gate",
  }, () => {
    assert.equal(isOptedInGlob(DEEPSEEK_IQ2XXS, ["*/*"]), false);
    assert.equal(isOptedInGlob(QWEN, ["*/*"]), false);
  });

  test("the gate table's \"not opted in\" case still works with a wildcard roster, per tier", () => {
    const wildcard = config({ optIn: ["*deepseek*"] });
    const deepseek: ModelRef = {
      provider: "bigwunkus-basalt",
      id: "DeepSeek-V4.1-Flash-Basalt-IQ2XXS",
    };
    assertFires(tierA({ config: wildcard, model: deepseek }));
    assertSkips(tierA({ config: wildcard, model: GAMMA }), "not-opted-in");
    assertSkips(tierB({ config: wildcard, model: GAMMA }), "not-opted-in");
    assert.equal(tierA({ config: wildcard, model: GAMMA }).gates.optedIn, false);
  });
});

// ------------------------------------------------ DecisionLog (§3.3) -------

function record(index: number, action: DecisionRecord["action"] = "skip"): DecisionRecord {
  return {
    at: 1_700_000_000_000 + index,
    tier: index % 2 === 0 ? "A" : "B",
    action,
    detail: `decision ${index}`,
  };
}

describe("DecisionLog (SPEC §3.3) — rolling record, newest last", () => {
  test("capacity eviction: pushing 25 into capacity 20 keeps 20, newest last", () => {
    const log = new DecisionLog(20);
    for (let i = 0; i < 25; i += 1) log.push(record(i));
    const all = log.all();
    assert.equal(all.length, 20);
    assert.equal(all.at(0)?.detail, "decision 5", "the five oldest were evicted");
    assert.equal(all.at(-1)?.detail, "decision 24", "newest last");
    const details = all.map((r) => r.detail);
    assert.deepEqual(details, Array.from({ length: 20 }, (_unused, i) => `decision ${i + 5}`));
  });

  test("the default capacity is 20", () => {
    const log = new DecisionLog();
    for (let i = 0; i < 25; i += 1) log.push(record(i));
    assert.equal(log.all().length, 20);
  });

  test("latest(n) returns a newest-last slice of at most n", () => {
    const log = new DecisionLog(10);
    for (let i = 0; i < 6; i += 1) log.push(record(i));
    assert.deepEqual(
      log.latest(3).map((r) => r.detail),
      ["decision 3", "decision 4", "decision 5"],
    );
    assert.deepEqual(log.latest(1).map((r) => r.detail), ["decision 5"]);
    assert.equal(log.latest(0).length, 0);
    assert.equal(log.latest(99).length, 6, "more than held clamps to all");
    assert.equal(log.latest(-5).length, 0);
  });

  test("last() is the newest entry, undefined when empty", () => {
    const empty = new DecisionLog(5);
    assert.equal(empty.last(), undefined);
    empty.push(record(0));
    empty.push(record(1));
    assert.equal(empty.last()?.detail, "decision 1");
  });

  test("countByAction counts compact and skip records separately", () => {
    const log = new DecisionLog(20);
    log.push(record(0, "compact"));
    log.push(record(1, "compact"));
    log.push(record(2, "skip"));
    assert.equal(log.countByAction("compact"), 2);
    assert.equal(log.countByAction("skip"), 1);
    log.push(record(3, "skip"));
    assert.equal(log.countByAction("skip"), 2);
  });

  test("eviction keeps the counts consistent with what is retained", () => {
    const log = new DecisionLog(4);
    for (let i = 0; i < 10; i += 1) log.push(record(i, i < 8 ? "compact" : "skip"));
    assert.equal(log.all().length, 4);
    assert.equal(log.countByAction("compact"), 2, "records 6 and 7 survive the eviction");
    assert.equal(log.countByAction("skip"), 2);
  });

  test("clear() empties the log without touching capacity", () => {
    const log = new DecisionLog(3);
    log.push(record(0));
    log.clear();
    assert.equal(log.all().length, 0);
    assert.equal(log.countByAction("skip"), 0);
    log.push(record(1));
    assert.equal(log.all().length, 1);
  });

  test("records carry the status fields /cold-start status shows", () => {
    const log = new DecisionLog(5);
    log.push({
      at: 1,
      tier: "B",
      action: "compact",
      detail: "cache hit 0.0 % is below the 20 % floor",
      hitRatio: 0,
      promptTokens: 40_000,
      contextPercent: 42.5,
      model: "test/alpha",
    });
    const r = log.last();
    assert.equal(r?.tier, "B");
    assert.equal(r?.promptTokens, 40_000);
    assert.equal(r?.contextPercent, 42.5);
    assert.equal(r?.model, "test/alpha");
  });
});

// --------------------------------------------------- Tier B extras ---------

describe("Tier B (SPEC §3.2) — reactive compaction on measured cold evidence", () => {
  test("the fire reason quotes the measured hit ratio and the floor", () => {
    const ev = tierB();
    assert.match(ev.reason ?? "", /cache hit 0\.0%/);
    assert.match(ev.reason ?? "", /below the 20% floor/);
    assert.equal(ev.promptTokens, 40_000);
    assert.equal(ev.cacheRead, 0);
    assert.equal(ev.hitRatio, 0);
  });

  test("a token-denominated floor is named in the reason", () => {
    const ev = tierB({
      config: config({ coldFloor: { tokens: 80_000 } }),
      usage: usage({ cacheRead: 0, input: 400_000 }),
    });
    assertFires(ev);
    assert.match(ev.reason ?? "", /80,000 tokens floor/);
  });

  test("a warm turn reports the measured prompt tokens on the skip", () => {
    const ev = tierB({ usage: WARM_USAGE });
    assert.equal(ev.promptTokens, 40_000);
    assert.equal(ev.hitRatio, 0.995);
    assert.match(ev.skip?.detail ?? "", /cache hit 99\.5% of 40,000/);
  });

  test("providers without telemetry (cacheRead permanently 0) stay silent below the context minimum", () => {
    // SPEC §13: no evidence => no action; the minContext gate is what keeps fresh
    // sessions quiet, not the ratio.
    assertSkips(tierB({ usage: COLD_USAGE, contextPercent: 5 }), "context-below-minimum");
    assertFires(tierB({ usage: COLD_USAGE, contextPercent: 25 }));
  });
});

// ------------------------------------- skip announcements (§3.3) ------------

describe("SkipAnnouncer — routine skips stay out of the session log", () => {
  const skip = (kind: SkipReason["kind"]): SkipReason => ({ kind, detail: "d" });

  test("Tier B skips never announce, because they run once per turn", () => {
    const announcer = new SkipAnnouncer();
    for (let i = 0; i < 20; i++) {
      assert.equal(announcer.shouldAnnounce("B", skip("context-below-minimum"), 1_000 + i), false);
    }
    assert.equal(announcer.shouldAnnounce("B", skip("warm"), 1_000), false);
    assert.equal(announcer.shouldAnnounce("B", undefined, 1_000), false);
  });

  test("a Tier A skip announces once, then stays quiet inside the window", () => {
    const announcer = new SkipAnnouncer(10 * 60_000);
    assert.equal(announcer.shouldAnnounce("A", skip("not-opted-in"), 0), true);
    assert.equal(announcer.shouldAnnounce("A", skip("not-opted-in"), 5_000), false);
    assert.equal(announcer.shouldAnnounce("A", skip("not-opted-in"), 599_999), false);
    assert.equal(announcer.shouldAnnounce("A", skip("not-opted-in"), 600_000), true, "window elapsed");
  });

  test("a different skip kind announces immediately", () => {
    const announcer = new SkipAnnouncer(10 * 60_000);
    assert.equal(announcer.shouldAnnounce("A", skip("not-opted-in"), 0), true);
    assert.equal(announcer.shouldAnnounce("A", skip("context-below-minimum"), 1), true);
    assert.equal(announcer.shouldAnnounce("A", skip("cooldown"), 2), true);
  });

  test("reset() re-arms every kind", () => {
    const announcer = new SkipAnnouncer(10 * 60_000);
    assert.equal(announcer.shouldAnnounce("A", skip("cooldown"), 0), true);
    assert.equal(announcer.shouldAnnounce("A", skip("cooldown"), 1), false);
    announcer.reset();
    assert.equal(announcer.shouldAnnounce("A", skip("cooldown"), 2), true);
  });

  test("an absent skip never announces", () => {
    assert.equal(new SkipAnnouncer().shouldAnnounce("A", undefined, 0), false);
  });
});
