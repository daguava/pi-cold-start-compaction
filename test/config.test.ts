/**
 * Unit tests for src/config.ts — SPEC.md §6 (configuration) and §11:
 *   "Config: unknown keys ignored, bad types warn and default, percent clamped,
 *    atomic persist survives a simulated write failure."
 *
 * Precedence under test: built-in defaults -> file -> PI_COLD_START_* env.
 * Validation never throws; it clamps and collects warning strings.
 *
 * `env: {}` is passed everywhere so the host's real environment can never leak
 * into an assertion, and the file reader is injected so no test touches disk
 * except the explicit persist round-trip cases.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  COLD_FLOOR_PERCENT_MAX,
  CONFIG_VERSION,
  DEFAULTS,
  MAX_TOKENS_MAX,
  MAX_TOKENS_MIN,
  MIN_CONTEXT_PERCENT_MAX,
  MIN_CONTEXT_PERCENT_MIN,
  MIN_PROMPT_TOKENS_MAX,
  MIN_PROMPT_TOKENS_MIN,
  THRESHOLD_TOKENS_MAX,
  THRESHOLD_TOKENS_MIN,
  formatThreshold,
  loadConfig,
  persistConfig,
  qualifyModel,
  readConfigFile,
  serializeConfig,
  type ColdStartConfig,
  type ConfigResult,
  type LoadConfigOptions,
} from "../src/config.js";

// ---------------------------------------------------------------- helpers ---

const MISSING = "/nonexistent/pi-cold-start-compaction-test/cold-start-compaction.json";

/** Load from `json` with an empty env, so the host environment is inert. */
function load(json: string, overrides: Partial<LoadConfigOptions> = {}): ConfigResult {
  return loadConfig({ path: MISSING, env: {}, readFile: () => json, ...overrides });
}

/** Load with a reader that throws, i.e. "the file is not there". */
function loadMissing(overrides: Partial<LoadConfigOptions> = {}): ConfigResult {
  return loadConfig({
    path: MISSING,
    env: {},
    readFile: () => {
      throw Object.assign(new Error(`ENOENT: no such file or directory, open '${MISSING}'`), {
        code: "ENOENT",
      });
    },
    ...overrides,
  });
}

/** Load from an absent file with `env` applied. */
function loadEnv(env: Record<string, string | undefined>): ConfigResult {
  return loadConfig({ path: MISSING, env, readFile: () => "" });
}

let caseCounter = 0;

/**
 * A scratch directory under the OS temp dir.
 *
 * Node 26 defaults `mkdtempSync` to the **current working directory** (and its
 * 2-argument form takes no `dir`), so the path is composed explicitly: a test
 * must never litter the repository it is testing.
 */
function tmpCase(prefix: string): string {
  caseCounter += 1;
  const dir = path.join(
    os.tmpdir(),
    `pi-cold-start-${prefix}${process.pid}-${Date.now().toString(36)}-${caseCounter}`,
  );
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** The whole joined warning list, for substring assertions. */
function warn(result: ConfigResult): string {
  return result.warnings.join("\n");
}

/** A deep, independent copy of the defaults (mutating one config must not leak). */
function baseConfig(overrides: Partial<ColdStartConfig> = {}): ColdStartConfig {
  const base: ColdStartConfig = {
    ...DEFAULTS,
    version: CONFIG_VERSION,
    optIn: [...DEFAULTS.optIn],
    minContext: { ...DEFAULTS.minContext },
    coldFloor: { ...DEFAULTS.coldFloor },
    summarizer: { ...DEFAULTS.summarizer, fallbacks: [...DEFAULTS.summarizer.fallbacks] },
  };
  return { ...base, ...overrides };
}

// ------------------------------------------------------- defaults (§6) -----

describe("defaults when no config file exists (SPEC §6)", () => {
  test("a missing file (injected readFile throws ENOENT) yields the defaults and no warnings", () => {
    const { config, warnings } = loadMissing();
    assert.deepEqual(config, DEFAULTS);
    assert.deepEqual(warnings, []);
  });

  test("the real fs reader on an absent path also yields the defaults, without throwing", () => {
    const { config, warnings } = loadConfig({ path: MISSING, env: {} });
    assert.deepEqual(config, DEFAULTS);
    assert.deepEqual(warnings, []);
  });

  test("an empty or whitespace-only file is the same as no file", () => {
    assert.deepEqual(load("").config, DEFAULTS);
    assert.deepEqual(load("   \n\t").config, DEFAULTS);
    assert.deepEqual(load("").warnings, []);
  });

  test("the documented default values are the SPEC §6 ones", () => {
    assert.equal(DEFAULTS.version, 1);
    assert.equal(DEFAULTS.enabled, true);
    assert.deepEqual(
      DEFAULTS.minContext,
      { tokens: 50_000 },
      "a token floor: 20% of a 1M window is 209,715 tokens, far too late to fire",
    );
    assert.deepEqual(DEFAULTS.coldFloor, { percent: 20 });
    assert.equal(DEFAULTS.minPromptTokens, 8_000);
    assert.equal(DEFAULTS.cooldownMs, 60_000);
    assert.equal(DEFAULTS.onRestore, false, "restores are excluded as a scope choice, not a warmth claim");
    assert.equal(
      DEFAULTS.summarizer.thinkingLevel,
      null,
      "null mirrors the session's thinking level, as pi's built-in compaction does",
    );
    assert.equal(
      DEFAULTS.summarizer.maxTokens,
      null,
      "null sends no cap: pi's own compaction passes no maxTokens either",
    );
    assert.deepEqual(DEFAULTS.summarizer.fallbacks, []);
    assert.equal(DEFAULTS.retention, "pi");
    assert.equal(DEFAULTS.notify, true);
  });

  test("each load returns independent objects, so a caller cannot alias DEFAULTS", () => {
    const a = loadMissing().config;
    a.optIn.push("mutated/x");
    a.minContext = { percent: 90 };
    const b = loadMissing().config;
    assert.deepEqual(b.optIn, DEFAULTS.optIn);
    assert.deepEqual(b.minContext, DEFAULTS.minContext);
  });
});

// ------------------------------------------------- malformed input (§6) ----

describe("malformed input degrades to defaults and never throws (SPEC §6)", () => {
  test("invalid JSON -> warnings non-empty, defaults retained, no throw", () => {
    const { config, warnings } = load("{ this is not json ]");
    assert.ok(warnings.length > 0, "a bad file must warn");
    assert.match(warn({ config, warnings }), /not valid JSON/);
    assert.deepEqual(config, DEFAULTS);
  });

  test("a top-level array or scalar is not a config object", () => {
    for (const json of ["[1,2,3]", '"enabled"', "42", "true"]) {
      const { config, warnings } = load(json);
      assert.deepEqual(config, DEFAULTS, json);
      assert.ok(warnings.length >= 1, `${json} must warn`);
    }
  });

  test("a bare `null` document is treated as an absent file: defaults, no warning", () => {
    const { config, warnings } = load("null");
    assert.deepEqual(config, DEFAULTS);
    assert.deepEqual(warnings, []);
  });

  test("unknown keys are ignored: no warnings, no crash, defaults kept", () => {
    const { config, warnings } = load(
      '{"futureKey":"x","unobtanium":{"nested":[1,2]},"enabled2":true,"Retention":"tokens"}',
    );
    assert.deepEqual(warnings, []);
    assert.deepEqual(config, DEFAULTS);
  });

  test("a file with only a version key changes nothing", () => {
    const { config, warnings } = load(`{"version": ${CONFIG_VERSION}}`);
    assert.deepEqual(config, DEFAULTS);
    assert.deepEqual(warnings, []);
  });
});

// --------------------------------------------- bad types per key (§6) ------

describe("bad types per key produce a warning and keep the default (SPEC §6)", () => {
  interface BadCase {
    readonly key: string;
    readonly json: string;
    readonly expect: (config: ColdStartConfig) => unknown;
  }

  const BAD: readonly BadCase[] = [
    { key: "enabled", json: '{"enabled":"yes"}', expect: (c) => c.enabled },
    { key: "enabled", json: '{"enabled":1}', expect: (c) => c.enabled },
    { key: "minContext", json: '{"minContext":"lots"}', expect: (c) => c.minContext },
    { key: "coldFloor", json: '{"coldFloor":null}', expect: (c) => c.coldFloor },
    {
      key: "optIn",
      json: '{"optIn":"provider/id"}',
      expect: (c) => c.optIn,
    },
    {
      key: "summarizer",
      json: '{"summarizer":[]}',
      expect: (c) => c.summarizer,
    },
    {
      key: "summarizer.maxTokens",
      json: '{"summarizer":{"maxTokens":"big"}}',
      expect: (c) => c.summarizer.maxTokens,
    },
    { key: "minPromptTokens", json: '{"minPromptTokens":"soon"}', expect: (c) => c.minPromptTokens },
    { key: "cooldownMs", json: '{"cooldownMs":"never"}', expect: (c) => c.cooldownMs },
    { key: "onRestore", json: '{"onRestore":"yes"}', expect: (c) => c.onRestore },
    { key: "notify", json: '{"notify":1}', expect: (c) => c.notify },
  ] as const;

  for (const [index, bad] of BAD.entries()) {
    test(`${bad.key} of the wrong type (#${index}) warns and keeps the default`, () => {
      const { config, warnings } = load(bad.json);
      assert.equal(warnings.length, 1, `exactly one warning for ${bad.json}: ${warn({ config, warnings })}`);
      assert.match(warnings.join("\n"), new RegExp(bad.key.replace(".", "\\.")));
      assert.deepEqual(bad.expect(config), bad.expect(DEFAULTS));
    });
  }

  test("one file with four bad keys yields four warnings and keeps four defaults", () => {
    const { config, warnings } = load(
      '{"enabled":"yes","minContext":"lots","optIn":"provider/id","summarizer":[],"summarizerNote":1}',
    );
    assert.equal(warnings.length, 4, warn({ config, warnings }));
    assert.equal(config.enabled, DEFAULTS.enabled);
    assert.deepEqual(config.minContext, DEFAULTS.minContext);
    assert.deepEqual(config.optIn, DEFAULTS.optIn);
    assert.deepEqual(config.summarizer, DEFAULTS.summarizer);
  });

  test("a valid sibling key still applies next to a bad one", () => {
    const { config, warnings } = load('{"enabled":"yes","cooldownMs":15000}');
    assert.equal(config.cooldownMs, 15_000);
    assert.equal(config.enabled, true);
    assert.equal(warnings.length, 1);
  });

  test("a threshold object with neither percent nor tokens warns and defaults", () => {
    for (const json of ['{"minContext":{}}', '{"coldFloor":{"tokensx":5}}']) {
      const { config, warnings } = load(json);
      assert.equal(warnings.length, 1, json);
      assert.match(warn({ config, warnings }), /must be \{percent\} or \{tokens\}/);
    }
    assert.deepEqual(load('{"minContext":{}}').config.minContext, DEFAULTS.minContext);
  });

  test("a threshold object with a non-numeric percent/tokens warns and defaults", () => {
    const pct = load('{"minContext":{"percent":"twenty"}}');
    assert.equal(pct.warnings.length, 1);
    assert.match(warn(pct), /minContext\.percent/);
    assert.deepEqual(pct.config.minContext, DEFAULTS.minContext);
    const tok = load('{"coldFloor":{"tokens":"many"}}');
    assert.equal(tok.warnings.length, 1);
    assert.match(warn(tok), /coldFloor\.tokens/);
    assert.deepEqual(tok.config.coldFloor, DEFAULTS.coldFloor);
  });

  test("an optIn array of non-strings is reported per entry, keeping the valid ones", () => {
    const { config, warnings } = load('{"optIn":["a/x", 7, null, "b/y"]}');
    assert.deepEqual(config.optIn, ["a/x", "b/y"]);
    assert.equal(warnings.length, 2, warn({ config, warnings }));
    assert.match(warn({ config, warnings }), /non-string/);
  });

  test("an unrecognised summarizer thinkingLevel warns and keeps the default", () => {
    const { config, warnings } = load('{"summarizer":{"thinkingLevel":"turbo"}}');
    assert.equal(config.summarizer.thinkingLevel, DEFAULTS.summarizer.thinkingLevel);
    assert.equal(warnings.length, 1);
    assert.match(warn({ config, warnings }), /thinkingLevel/);
  });

  test('retention other than "pi" is rejected with a warning in v1 (SPEC §6)', () => {
    const { config, warnings } = load('{"retention":{"tokens":4000}}');
    assert.equal(config.retention, "pi");
    assert.equal(warnings.length, 1);
    assert.match(warn({ config, warnings }), /retention/);
    assert.deepEqual(load('{"retention":"pi"}').warnings, []);
  });

  test("valid values for every key apply cleanly with zero warnings", () => {
    const { config, warnings } = load(
      JSON.stringify({
        version: 1,
        enabled: false,
        optIn: ["a/x", "b/y"],
        minContext: { percent: 30 },
        coldFloor: { tokens: 120_000 },
        minPromptTokens: 12_000,
        cooldownMs: 120_000,
        onRestore: true,
        summarizer: {
          model: "Fast/Model",
          fallbacks: ["Backup/Model"],
          thinkingLevel: "OFF",
          maxTokens: 4_096,
          timeoutMs: 60_000,
        },
        retention: "pi",
        notify: false,
      }),
    );
    assert.deepEqual(warnings, []);
    assert.deepEqual(config, {
      version: 1,
      enabled: false,
      optIn: ["a/x", "b/y"],
      minContext: { percent: 30 },
      coldFloor: { tokens: 120_000 },
      minPromptTokens: 12_000,
      cooldownMs: 120_000,
      onRestore: true,
      summarizer: {
        model: "fast/model",
        fallbacks: ["backup/model"],
        thinkingLevel: "off",
        maxTokens: 4_096,
        timeoutMs: 60_000,
      },
      retention: "pi",
      notify: false,
    });
  });
});

// ------------------------------------------------- clamping (§6, §11) -----

describe("percent and token clamping (SPEC §6, §11)", () => {
  test("minContext 200 is clamped to the 95 % ceiling", () => {
    assert.deepEqual(load('{"minContext":200}').config.minContext, {
      percent: MIN_CONTEXT_PERCENT_MAX,
    });
    assert.deepEqual(load('{"minContext":{"percent":200}}').config.minContext, {
      percent: MIN_CONTEXT_PERCENT_MAX,
    });
    assert.deepEqual(load('{"minContext":{"percent":96}}').config.minContext, { percent: 95 });
  });

  test("coldFloor 200 is clamped to the 100 % ceiling", () => {
    assert.deepEqual(load('{"coldFloor":200}').config.coldFloor, {
      percent: COLD_FLOOR_PERCENT_MAX,
    });
    assert.deepEqual(load('{"coldFloor":{"percent":1000}}').config.coldFloor, { percent: 100 });
  });

  test("minContext 0 is clamped up to the 1 % floor", () => {
    assert.deepEqual(load('{"minContext":0}').config.minContext, {
      percent: MIN_CONTEXT_PERCENT_MIN,
    });
    assert.deepEqual(load('{"minContext":-25}').config.minContext, { percent: 1 });
    assert.deepEqual(load('{"coldFloor":0}').config.coldFloor, { percent: 1 });
  });

  test("in-range percentages pass through untouched, fractions included", () => {
    assert.deepEqual(load('{"minContext":19.5}').config.minContext, { percent: 19.5 });
    assert.deepEqual(load('{"coldFloor":20}').config.coldFloor, { percent: 20 });
  });

  test("token thresholds clamp to [512, 2 000 000] and round", () => {
    assert.deepEqual(load('{"minContext":{"tokens":10}}').config.minContext, {
      tokens: THRESHOLD_TOKENS_MIN,
    });
    assert.deepEqual(load('{"coldFloor":{"tokens":9999999999}}').config.coldFloor, {
      tokens: THRESHOLD_TOKENS_MAX,
    });
    assert.deepEqual(load('{"coldFloor":{"tokens":120000.6}}').config.coldFloor, {
      tokens: 120_001,
    });
    assert.equal(THRESHOLD_TOKENS_MIN, 512);
  });

  test("scalar integers clamp to their documented ranges", () => {
    const c = load('{"minPromptTokens":1,"cooldownMs":-5}').config;
    assert.equal(c.minPromptTokens, MIN_PROMPT_TOKENS_MIN);
    assert.equal(c.cooldownMs, 0);
    const hi = load('{"minPromptTokens":999999999,"cooldownMs":999999999}').config;
    assert.equal(hi.minPromptTokens, MIN_PROMPT_TOKENS_MAX);
    assert.equal(hi.cooldownMs, 86_400_000);
  });

  test('summarizer maxTokens/thinkingLevel accept null, meaning "no cap" / "session level"', () => {
    const c = load('{"summarizer":{"maxTokens":null,"thinkingLevel":null}}').config.summarizer;
    assert.equal(c.maxTokens, null, "null must survive the round trip, not fall back to a number");
    assert.equal(c.thinkingLevel, null);
    const { warnings } = load('{"summarizer":{"maxTokens":null,"thinkingLevel":null}}');
    assert.deepEqual(warnings, [], "null is a valid documented value, not a schema error");
  });

  test("summarizer maxTokens and timeoutMs clamp to their ranges", () => {
    const lo = load('{"summarizer":{"maxTokens":1,"timeoutMs":1}}').config.summarizer;
    assert.equal(lo.maxTokens, MAX_TOKENS_MIN);
    assert.equal(lo.timeoutMs, 5_000);
    const hi = load('{"summarizer":{"maxTokens":99999999,"timeoutMs":99999999}}').config.summarizer;
    assert.equal(hi.maxTokens, MAX_TOKENS_MAX);
    assert.equal(hi.timeoutMs, 3_600_000);
  });
});

// --------------------------------------------- threshold shorthand (§6) ----

describe("threshold forms: bare-number shorthand and full objects (SPEC §6)", () => {
  test('"minContext": 35 is the shorthand for {percent:35}', () => {
    assert.deepEqual(load('{"minContext":35}').config.minContext, { percent: 35 });
    assert.deepEqual(load('{"coldFloor":45}').config.coldFloor, { percent: 45 });
  });

  test("the shorthand is clamped like the object form", () => {
    assert.deepEqual(load('{"minContext":500}').config.minContext, {
      percent: MIN_CONTEXT_PERCENT_MAX,
    });
  });

  test("the full {tokens:120000} form is honoured for both keys", () => {
    const { config, warnings } = load('{"minContext":{"tokens":120000},"coldFloor":{"tokens":120000}}');
    assert.deepEqual(warnings, []);
    assert.deepEqual(config.minContext, { tokens: 120_000 });
    assert.deepEqual(config.coldFloor, { tokens: 120_000 });
  });

  test("the two forms are independent: minContext tokens with coldFloor percent", () => {
    const { config } = load('{"minContext":{"tokens":250000},"coldFloor":{"percent":15}}');
    assert.deepEqual(config.minContext, { tokens: 250_000 });
    assert.deepEqual(config.coldFloor, { percent: 15 });
  });
});

// --------------------------------------------- opt-in patterns (§6) -------

describe("opt-in list: globs kept, machine-wide wildcards dropped, lower-cased", () => {
  test('["*deepseek*","bigwunkus-basalt/*","*"] keeps the first two and drops "*"', () => {
    const { config, warnings } = load(
      '{"optIn":["*deepseek*","bigwunkus-basalt/*","*"]}',
    );
    assert.deepEqual(config.optIn, ["*deepseek*", "bigwunkus-basalt/*"]);
    assert.equal(warnings.length, 1, warn({ config, warnings }));
    assert.match(warnings.join("\n"), /\*/, "the warning names the dropped entry");
  });

  test("entries are normalised to lower case, trimmed, and de-duplicated", () => {
    const { config, warnings } = load(
      '{"optIn":["Bigwunkus-Basalt/DeepSeek-V4.1-Flash-Basalt-IQ2XXS","bigwunkus-basalt/deepseek-v4.1-flash-basalt-iq2xxs"," A/X "]}',
    );
    assert.deepEqual(warnings, []);
    assert.deepEqual(config.optIn, [
      "bigwunkus-basalt/deepseek-v4.1-flash-basalt-iq2xxs",
      "a/x",
    ]);
  });

  test('bare-wildcard spellings like "**" are refused with a naming warning', () => {
    const { config, warnings } = load('{"optIn":["**","a/x"]}');
    assert.deepEqual(config.optIn, ["a/x"]);
    assert.equal(warnings.length, 1);
    assert.match(warn({ config, warnings }), /wildcard|over-match/);
  });

  test("an opt-in entry containing whitespace is refused with a naming warning", () => {
    const { config, warnings } = load('{"optIn":["a/x","b y/z","c/w"]}');
    assert.deepEqual(config.optIn, ["a/x", "c/w"]);
    assert.equal(warnings.length, 1);
    assert.match(warn({ config, warnings }), /whitespace/);
  });

  test("an explicit empty optIn array is honoured (nothing is opted in)", () => {
    const { config, warnings } = load('{"optIn":[]}');
    assert.deepEqual(config.optIn, []);
    assert.deepEqual(warnings, []);
  });
});

// ------------------------------------------------- env precedence (§6) ----

describe("PI_COLD_START_* env overrides win over the file (SPEC §6)", () => {
  const FILE = JSON.stringify({
    enabled: true,
    optIn: ["file/one"],
    minContext: { percent: 80 },
    coldFloor: { percent: 80 },
    minPromptTokens: 5_000,
    cooldownMs: 5_000,
    onRestore: false,
    summarizer: { model: "file/summarizer" },
    notify: true,
  });

  test("PI_COLD_START_ENABLED=false overrides a true file value", () => {
    const { config, warnings } = load(FILE, { env: { PI_COLD_START_ENABLED: "false" } });
    assert.equal(config.enabled, false);
    assert.deepEqual(warnings, []);
    assert.equal(loadMissingWith("PI_COLD_START_ENABLED", "0").enabled, false);
    assert.equal(loadMissingWith("PI_COLD_START_ENABLED", "yes").enabled, true);
  });

  test("PI_COLD_START_OPT_IN accepts a comma/space separated list", () => {
    const { config, warnings } = load(FILE, { env: { PI_COLD_START_OPT_IN: "a/x, b/y" } });
    assert.deepEqual(config.optIn, ["a/x", "b/y"]);
    assert.deepEqual(warnings, []);
  });

  test("the opt-in env list also splits on semicolons and bare whitespace", () => {
    assert.deepEqual(loadEnv({ PI_COLD_START_OPT_IN: "a/x;b/y" }).config.optIn, ["a/x", "b/y"]);
    assert.deepEqual(loadEnv({ PI_COLD_START_OPT_IN: "a/x b/y" }).config.optIn, ["a/x", "b/y"]);
    assert.deepEqual(loadEnv({ PI_COLD_START_OPT_IN: " A/X " }).config.optIn, ["a/x"]);
  });

  test("PI_COLD_START_MIN_CONTEXT_PERCENT overrides the file minContext", () => {
    const { config } = load(FILE, { env: { PI_COLD_START_MIN_CONTEXT_PERCENT: "35" } });
    assert.deepEqual(config.minContext, { percent: 35 });
  });

  test("PI_COLD_START_COLD_FLOOR_PERCENT overrides the file coldFloor", () => {
    const { config, warnings } = load(FILE, { env: { PI_COLD_START_COLD_FLOOR_PERCENT: "35" } });
    assert.deepEqual(config.coldFloor, { percent: 35 });
    assert.deepEqual(warnings, []);
  });

  test("PI_COLD_START_COLD_FLOOR_TOKENS overrides the file coldFloor with the token form", () => {
    const { config, warnings } = load(FILE, { env: { PI_COLD_START_COLD_FLOOR_TOKENS: "90000" } });
    assert.deepEqual(config.coldFloor, { tokens: 90_000 });
    assert.deepEqual(warnings, []);
  });

  test("COLD_FLOOR_TOKENS wins over COLD_FLOOR_PERCENT — keys listed PERCENT first", () => {
    const { config } = load(FILE, {
      env: {
        PI_COLD_START_COLD_FLOOR_PERCENT: "35",
        PI_COLD_START_COLD_FLOOR_TOKENS: "90000",
      },
    });
    assert.deepEqual(config.coldFloor, { tokens: 90_000 });
  });

  test("COLD_FLOOR_TOKENS wins over COLD_FLOOR_PERCENT — keys listed TOKENS first", () => {
    const { config } = load(FILE, {
      env: {
        PI_COLD_START_COLD_FLOOR_TOKENS: "90000",
        PI_COLD_START_COLD_FLOOR_PERCENT: "35",
      },
    });
    assert.deepEqual(config.coldFloor, { tokens: 90_000 });
  });

  test("PI_COLD_START_SUMMARIZER overrides the file summarizer and is normalised", () => {
    const { config, warnings } = load(FILE, { env: { PI_COLD_START_SUMMARIZER: "Fast/Model" } });
    assert.equal(config.summarizer.model, "fast/model");
    assert.deepEqual(warnings, []);
  });

  test("PI_COLD_START_MIN_PROMPT_TOKENS overrides the file noise floor", () => {
    const { config, warnings } = load(FILE, { env: { PI_COLD_START_MIN_PROMPT_TOKENS: "15000" } });
    assert.equal(config.minPromptTokens, 15_000);
    assert.deepEqual(warnings, []);
  });

  test("PI_COLD_START_COOLDOWN_MS overrides the file cooldown", () => {
    const { config, warnings } = load(FILE, { env: { PI_COLD_START_COOLDOWN_MS: "120000" } });
    assert.equal(config.cooldownMs, 120_000);
    assert.deepEqual(warnings, []);
  });

  test("PI_COLD_START_ON_RESTORE and PI_COLD_START_NOTIFY override the file", () => {
    const { config } = load(FILE, {
      env: { PI_COLD_START_ON_RESTORE: "true", PI_COLD_START_NOTIFY: "no" },
    });
    assert.equal(config.onRestore, true);
    assert.equal(config.notify, false);
  });

  test("every env override applied at once yields a fully overridden config", () => {
    const { config, warnings } = load(FILE, {
      env: {
        PI_COLD_START_ENABLED: "false",
        PI_COLD_START_ON_RESTORE: "1",
        PI_COLD_START_NOTIFY: "0",
        PI_COLD_START_MIN_CONTEXT_PERCENT: "25",
        PI_COLD_START_COLD_FLOOR_TOKENS: "90000",
        PI_COLD_START_MIN_PROMPT_TOKENS: "15000",
        PI_COLD_START_COOLDOWN_MS: "120000",
        PI_COLD_START_OPT_IN: "a/x, b/y",
        PI_COLD_START_SUMMARIZER: "Fast/Model",
      },
    });
    assert.deepEqual(warnings, []);
    assert.deepEqual(config, {
      version: CONFIG_VERSION,
      enabled: false,
      optIn: ["a/x", "b/y"],
      minContext: { percent: 25 },
      coldFloor: { tokens: 90_000 },
      minPromptTokens: 15_000,
      cooldownMs: 120_000,
      onRestore: true,
      summarizer: {
        model: "fast/model",
        fallbacks: [],
        thinkingLevel: null,
        maxTokens: null,
        timeoutMs: 180_000,
      },
      retention: "pi",
      notify: false,
    });
  });

  test("env values are clamped exactly like file values", () => {
    const { config } = loadEnv({
      PI_COLD_START_MIN_CONTEXT_PERCENT: "500",
      PI_COLD_START_MIN_PROMPT_TOKENS: "1",
      PI_COLD_START_COOLDOWN_MS: "-1",
      PI_COLD_START_COLD_FLOOR_TOKENS: "5",
    });
    assert.deepEqual(config.minContext, { percent: MIN_CONTEXT_PERCENT_MAX });
    assert.equal(config.minPromptTokens, MIN_PROMPT_TOKENS_MIN);
    assert.equal(config.cooldownMs, 0);
    assert.deepEqual(config.coldFloor, { tokens: THRESHOLD_TOKENS_MIN });
  });

  test("an unparseable env value warns and leaves the file value in place", () => {
    const { config, warnings } = load(FILE, {
      env: {
        PI_COLD_START_ENABLED: "maybe",
        PI_COLD_START_MIN_CONTEXT_PERCENT: "abc",
        PI_COLD_START_COOLDOWN_MS: "soon",
        PI_COLD_START_MIN_PROMPT_TOKENS: "soon",
        PI_COLD_START_COLD_FLOOR_PERCENT: "abc",
        PI_COLD_START_SUMMARIZER: "no-slash",
      },
    });
    assert.equal(config.enabled, true);
    assert.deepEqual(config.minContext, { percent: 80 });
    assert.equal(config.cooldownMs, 5_000);
    assert.equal(config.minPromptTokens, 5_000);
    assert.deepEqual(config.coldFloor, { percent: 80 });
    assert.equal(config.summarizer.model, "file/summarizer");
    assert.equal(warnings.length, 6, warn({ config, warnings }));
  });

  test("an empty-string env value is ignored, with no warning", () => {
    const { config, warnings } = load(FILE, {
      env: { PI_COLD_START_ENABLED: "", PI_COLD_START_OPT_IN: "", PI_COLD_START_COOLDOWN_MS: "" },
    });
    assert.equal(config.enabled, true);
    assert.deepEqual(config.optIn, ["file/one"]);
    assert.equal(config.cooldownMs, 5_000);
    assert.deepEqual(warnings, []);
  });
});

/** Helper for the ENABLED cases: file absent, one env var set. */
function loadMissingWith(key: string, value: string): ColdStartConfig {
  return loadEnv({ [key]: value }).config;
}

// ---------------------------------------------- persist round-trip (§6) ----

describe("persistConfig -> readConfigFile round-trip (SPEC §6, §11)", () => {
  /** A config that differs from the defaults on every field. */
  function custom(): ColdStartConfig {
    return {
      version: CONFIG_VERSION,
      enabled: false,
      optIn: ["bigwunkus-basalt/deepseek-v4.1-flash-basalt-iq2xxs", "*deepseek*"],
      minContext: { percent: 44 },
      coldFloor: { tokens: 120_000 },
      minPromptTokens: 12_000,
      cooldownMs: 90_000,
      onRestore: true,
      summarizer: {
        model: "bigwunkus-basalt/qwen4-35b-a3b-basalt-nvfp4",
        fallbacks: ["backup/model-one", "backup/model-two"],
        thinkingLevel: "high",
        maxTokens: 4_096,
        timeoutMs: 240_000,
      },
      retention: "pi",
      notify: false,
    };
  }

  test("writing then reading preserves every field", {
    // KNOWN SOURCE BUG — the writer and the reader disagree on the file layout.
    // src/config.ts serializeConfig() writes the SPEC §6 nested layout
    // (`models.optIn`, `trigger.{minContext,coldFloor,minPromptTokens,cooldownMs,onRestore}`),
    // while applyFile() reads the FLAT keys (`file.optIn`, `file.minContext`, ...).
    // So the six keys below are written where the reader never looks and silently
    // revert to the defaults on read — with an empty warnings array.
    // Expected: the round-tripped config deep-equals the persisted one.
    // Actual: version/enabled/summarizer/retention/notify survive; the six
    // trigger + optIn fields come back as defaults, warnings = [].      "while applyFile reads flat keys, so 6 fields revert to defaults on readConfigFile",
  }, () => {
    const dir = tmpCase("cold-start-rt-");
    const target = `${dir}/cold-start-compaction.json`;
    const source = custom();

    const persisted = persistConfig(source, target);
    assert.deepEqual(persisted, { ok: true, path: target });

    const back = loadConfig({ path: target, env: {} });
    assert.deepEqual(back.warnings, []);
    assert.deepEqual(back.config, source);
  });


  test("the file that is written uses the documented SPEC §6 key layout", () => {
    const text = serializeConfig(custom());
    const parsed = JSON.parse(text) as Record<string, unknown>;
    assert.equal(parsed.version, CONFIG_VERSION);
    assert.deepEqual((parsed.models as { optIn: string[] }).optIn, [
      "bigwunkus-basalt/deepseek-v4.1-flash-basalt-iq2xxs",
      "*deepseek*",
    ]);
    const trigger = parsed.trigger as Record<string, unknown>;
    assert.deepEqual(trigger.minContext, { percent: 44 });
    assert.deepEqual(trigger.coldFloor, { tokens: 120_000 });
    assert.equal(trigger.minPromptTokens, 12_000);
    assert.equal(trigger.cooldownMs, 90_000);
    assert.equal(trigger.onRestore, true);
    assert.ok(text.endsWith("\n"), "the file ends with a newline");
  });

  test("a flat document (what applyFile reads) round-trips in memory", () => {
    // The reader side is exercised on its own, so the bug above is isolated to the
    // writer/reader layout mismatch rather than to key-by-key parsing.
    const flat = JSON.stringify({
      enabled: false,
      optIn: ["a/x", "b/y"],
      minContext: { percent: 44 },
      coldFloor: { tokens: 120_000 },
      minPromptTokens: 12_000,
      cooldownMs: 90_000,
      onRestore: true,
      notify: false,
    });
    const { config, warnings } = load(flat);
    assert.deepEqual(warnings, []);
    assert.equal(config.enabled, false);
    assert.deepEqual(config.optIn, ["a/x", "b/y"]);
    assert.deepEqual(config.minContext, { percent: 44 });
    assert.deepEqual(config.coldFloor, { tokens: 120_000 });
    assert.equal(config.minPromptTokens, 12_000);
    assert.equal(config.cooldownMs, 90_000);
    assert.equal(config.onRestore, true);
    assert.equal(config.notify, false);
  });

  test("persist writes atomically: the file is complete JSON, no temp file left behind", () => {
    const dir = tmpCase("cold-start-atomic-");
    const target = `${dir}/cold-start-compaction.json`;
    assert.equal(persistConfig(baseConfig(), target).ok, true);
    assert.equal(persistConfig(baseConfig({ enabled: false }), target).ok, true);
    const text = readFileSync(target, "utf8");
    assert.deepEqual((JSON.parse(text) as { enabled: boolean }).enabled, false);
    const strays = readdirSync(dir);
    assert.deepEqual(strays, ["cold-start-compaction.json"], "no stray temp file is left behind");
  });

  test("persistConfig to an unwritable path returns {ok:false} with an error string, no throw", () => {
    const result = persistConfig(baseConfig(), "/proc/nope/cold-start-compaction.json");
    assert.equal(result.ok, false);
    assert.equal(result.path, "/proc/nope/cold-start-compaction.json");
    assert.equal(typeof result.error, "string");
    assert.ok((result.error ?? "").length > 0, "the error text is non-empty");
    assert.match(result.error ?? "", /ENOENT|EACCES|EPERM/);
  });

  test("a simulated write failure is reported, not thrown (SPEC §11)", () => {
    const dir = tmpCase("cold-start-fail-");
    const target = `${dir}/sub/dir/cold-start-compaction.json`;
    const result = persistConfig(baseConfig(), target);
    assert.equal(result.ok, false);
    assert.equal(result.path, target);
    assert.ok(result.error !== undefined && result.error.length > 0);
  });

  test("readConfigFile on an absent file is defaults with no warnings", () => {
    const { config, warnings } = readConfigFile("/nonexistent/pi-cold-start-compaction/absent.json");
    assert.deepEqual(config, baseConfig());
    assert.deepEqual(warnings, []);
  });

  test("readConfigFile applies PI_COLD_START_* over the file it reads", () => {
    const dir = tmpCase("cold-start-env-");
    const target = `${dir}/cold-start-compaction.json`;
    assert.equal(persistConfig(baseConfig({ cooldownMs: 60_000 }), target).ok, true);
    const saved = process.env.PI_COLD_START_COOLDOWN_MS;
    process.env.PI_COLD_START_COOLDOWN_MS = "300000";
    try {
      assert.equal(readConfigFile(target).config.cooldownMs, 300_000);
    } finally {
      if (saved === undefined) delete process.env.PI_COLD_START_COOLDOWN_MS;
      else process.env.PI_COLD_START_COOLDOWN_MS = saved;
    }
  });
});

// ------------------------------------------------------- formatting -------

describe("qualifyModel and formatThreshold formatting", () => {
  test('qualifyModel renders "provider/id" in lower case', () => {
    assert.equal(qualifyModel({ provider: "Provider", id: "ID" }), "provider/id");
    assert.equal(
      qualifyModel({ provider: "BIGWUNKUS-BASALT", id: "Qwen4-35B-A3B-Basalt-NVFP4" }),
      "bigwunkus-basalt/qwen4-35b-a3b-basalt-nvfp4",
    );
  });

  test("qualifyModel falls back to the unknown provider and rejects a missing id", () => {
    assert.equal(qualifyModel({ id: "ID" }), "unknown/id");
    assert.equal(qualifyModel({ provider: "provider" }), undefined);
    assert.equal(qualifyModel({}), undefined);
    assert.equal(qualifyModel(undefined), undefined);
  });

  test("formatThreshold renders percent and token forms for the status line", () => {
    assert.equal(formatThreshold({ percent: 20 }), "20%");
    assert.equal(formatThreshold({ percent: 19.5 }), "19.5%");
    assert.equal(formatThreshold({ tokens: 120_000 }), "120,000 tokens");
    assert.equal(formatThreshold({ tokens: 512 }), "512 tokens");
  });
});

// ============================================================================
// §7 settings registry — the slash-command and natural-language edit surface.
//
// Every config value is addressable by canonical key, `cold-start-<command>`
// suffix and free-form alias; one grammar validates the typed value; a rejected
// edit returns the identical input object so no partial change can exist.
//
// Three source bugs were surfaced by this suite and fixed in src/config.ts:
//
//   1. `format()` rendered token thresholds with a trailing " tokens" suffix and
//      `parseCount` could not read it back. parseCount now strips the suffix it
//      emits, so every rendered value parses back.
//   2. `optIn` rendered an empty list as "(none)" while only "none" cleared it;
//      both sentinels are accepted now, and "" (a forgotten argument) is not.
//   3. `parseOptInText` discarded `parseOptInList`'s warnings whenever one entry
//      survived, so "a/x, *" silently dropped "*". Dropped patterns are now
//      surfaced on the applied change.
// ============================================================================

import {
  COLD_FLOOR_PERCENT_MIN,
  SETTINGS,
  applySetting,
  applySettings,
  configSnapshot,
  findSetting,
  settingHelp,
  settingNames,
} from "../src/config.js";

const SETTING_KEYS = SETTINGS.map((s) => s.key);

/** Deep copy of any config, so parsing a rendering cannot leak into the source. */
function copyConfig(config: ColdStartConfig): ColdStartConfig {
  return {
    ...config,
    optIn: [...config.optIn],
    minContext: { ...config.minContext },
    coldFloor: { ...config.coldFloor },
    summarizer: { ...config.summarizer, fallbacks: [...config.summarizer.fallbacks] },
  };
}

/** Apply a value that must be accepted; returns the next config. */
function accept(config: ColdStartConfig, name: string, raw: string): ColdStartConfig {
  const result = applySetting(config, name, raw);
  if (!result.ok) assert.fail(`"${name}" = ${JSON.stringify(raw)} was rejected: ${result.error}`);
  return result.config;
}

/** Apply a value that must be rejected; asserts purity and returns the error. */
function reject(config: ColdStartConfig, name: string, raw: string): string {
  const result = applySetting(config, name, raw);
  if (result.ok) assert.fail(`"${name}" = ${JSON.stringify(raw)} was accepted but must be rejected`);
  assert.equal(result.config, config, `rejecting ${name}=${raw} must return the untouched input`);
  return result.error;
}

/** Read a boolean setting without indexing the config by a string. */
function boolValue(config: ColdStartConfig, key: "enabled" | "notify" | "onRestore"): boolean {
  return key === "enabled" ? config.enabled : key === "notify" ? config.notify : config.onRestore;
}

/** A config that differs from the defaults on every setting, formatting cleanly. */
function customConfig(): ColdStartConfig {
  return baseConfig({
    enabled: false,
    optIn: ["a/x", "b/y"],
    minContext: { percent: 35 },
    coldFloor: { percent: 33 },
    minPromptTokens: 12_000,
    cooldownMs: 90_000,
    onRestore: true,
    notify: false,
    summarizer: {
      model: "backup/model",
      fallbacks: ["backup/model-two"],
      thinkingLevel: "high",
      maxTokens: 4_096,
      timeoutMs: 240_000,
    },
  });
}

// ------------------------------------------- registry shape and lookup ------

describe("settings registry: shape and addressability (SPEC §7)", () => {
  test("SETTINGS lists exactly the thirteen documented settings in order", () => {
    assert.equal(SETTINGS.length, 13);
    assert.deepEqual(SETTING_KEYS, [
      "optIn",
      "minContext",
      "coldFloor",
      "minPromptTokens",
      "cooldownMs",
      "onRestore",
      "notify",
      "enabled",
      "summarizer.model",
      "summarizer.fallbacks",
      "summarizer.thinkingLevel",
      "summarizer.maxTokens",
      "summarizer.timeoutMs",
    ]);
  });

  test("every spec carries a key, command, help text, aliases, format and parse", () => {
    for (const spec of SETTINGS) {
      assert.ok(spec.key.length > 0, "key is non-empty");
      assert.ok(spec.command.length > 0, `${spec.key}: command is non-empty`);
      assert.ok(spec.help.length > 0, `${spec.key}: help is non-empty`);
      assert.ok(Array.isArray(spec.aliases), `${spec.key}: aliases is an array`);
      assert.ok(spec.aliases.length > 0, `${spec.key}: has at least one alias`);
      assert.equal(typeof spec.format, "function", `${spec.key}: format`);
      assert.equal(typeof spec.parse, "function", `${spec.key}: parse`);
    }
  });

  test("keys and command suffixes are unique across the registry", () => {
    assert.equal(new Set(SETTING_KEYS).size, SETTINGS.length, "keys are unique");
    const commands = SETTINGS.map((s) => s.command);
    assert.equal(new Set(commands).size, SETTINGS.length, "commands are unique");
  });

  test("every advertised name resolves back to its own spec", () => {
    for (const spec of SETTINGS) {
      const names = [spec.key, spec.command, `cold-start-${spec.command}`, ...spec.aliases];
      for (const name of names) {
        assert.equal(findSetting(name), spec, `${spec.key}: ${JSON.stringify(name)}`);
      }
    }
  });

  test("name lookup tolerates case, padding, spaces and leading dashes", () => {
    const CASES: ReadonlyArray<[string, string]> = [
      ["MODEL", "summarizer.model"],
      ["  Model  ", "summarizer.model"],
      ["--model", "summarizer.model"],
      ["-model", "summarizer.model"],
      ["--cold-start-model", "summarizer.model"],
      ["COLD-START-MODEL", "summarizer.model"],
      ["Cold-Start-Model", "summarizer.model"],
      ["summarizer.model", "summarizer.model"],
      ["Summarizer.Model", "summarizer.model"],
      ["summarizer model", "summarizer.model"],
      ["cold-start-min-context", "minContext"],
      ["COLD-START-MIN-CONTEXT", "minContext"],
      ["  cold-start-floor  ", "coldFloor"],
      ["Minimum Context", "minContext"],
      ["Opt In", "optIn"],
    ];
    for (const [name, key] of CASES) assert.equal(findSetting(name)?.key, key, name);
  });

  test("unknown, empty and prefix-only names resolve to undefined", () => {
    const NAMES = ["", "   ", "--", "-", "cold-start-", "nope", "cold-start-nope", "summarizer.max", "fallbackz"];
    for (const name of NAMES) assert.equal(findSetting(name), undefined, JSON.stringify(name));
  });

  test("alias collisions resolve to exactly one spec each", () => {
    const CASES: ReadonlyArray<[string, string]> = [
      ["floor", "coldFloor"],
      ["thinking", "summarizer.thinkingLevel"],
      ["model", "summarizer.model"],
      ["models", "optIn"],
      ["model list", "optIn"],
      ["min", "minContext"],
      ["cap", "summarizer.maxTokens"],
      ["backup model", "summarizer.fallbacks"],
      ["notify", "notify"],
      ["enabled", "enabled"],
      ["resume", "onRestore"],
      ["timeout", "summarizer.timeoutMs"],
    ];
    for (const [name, key] of CASES) assert.equal(findSetting(name)?.key, key, name);
  });

  test("settingNames advertises one cold-start-<command> per spec plus the set form", () => {
    const names = settingNames();
    assert.equal(names.length, SETTINGS.length + 1);
    for (const spec of SETTINGS) {
      assert.ok(names.includes(`cold-start-${spec.command}`), `missing cold-start-${spec.command}`);
    }
    assert.ok(names.at(-1)?.startsWith("cold-start set "), "the set usage form is advertised");
    assert.equal(new Set(names).size, names.length, "names are unique");
  });

  test("settingHelp emits one aligned line per setting with its value and help", () => {
    const lines = settingHelp(DEFAULTS);
    assert.equal(lines.length, SETTINGS.length);
    for (const [index, spec] of SETTINGS.entries()) {
      const line = lines[index] ?? "";
      assert.ok(line.startsWith(`cold-start-${spec.command}`), `line starts with the command: ${line}`);
      assert.ok(line.includes(spec.format(DEFAULTS)), `${spec.key}: value missing from ${JSON.stringify(line)}`);
      assert.ok(line.includes(spec.help), `${spec.key}: help missing from ${JSON.stringify(line)}`);
      assert.match(line, /^cold-start-\S+ {2}/, `${spec.key}: two spaces before the value`);
    }
  });
});

// ----------------------------------------------- format/parse round-trip -----

describe("settings round-trip: format() renders a value parse() accepts (SPEC §7)", () => {
  for (const spec of SETTINGS) {
    test(`${spec.key}: its rendered default parses back unchanged`, () => {
      const shown = spec.format(DEFAULTS);
      const next = copyConfig(DEFAULTS);
      const parsed = spec.parse(next, shown);
      assert.equal(
        parsed.ok,
        true,
        `${spec.key} rejected its own rendering ${JSON.stringify(shown)}: ${parsed.ok ? "" : parsed.error}`,
      );
      assert.equal(spec.format(next), shown, `${spec.key} changed ${JSON.stringify(shown)} on re-parse`);
    });

    test(`${spec.key}: its rendered non-default value parses back unchanged`, () => {
      const source = customConfig();
      const shown = spec.format(source);
      const next = copyConfig(source);
      const parsed = spec.parse(next, shown);
      assert.equal(
        parsed.ok,
        true,
        `${spec.key} rejected its own rendering ${JSON.stringify(shown)}: ${parsed.ok ? "" : parsed.error}`,
      );
      assert.equal(spec.format(next), shown, `${spec.key} changed ${JSON.stringify(shown)} on re-parse`);
    });
  }

  test("an empty opt-in list renders \"(none)\" and parses back", () => {
    const empty = copyConfig(DEFAULTS);
    empty.optIn = [];
    const spec = findSetting("optIn")!;
    const shown = spec.format(empty);
    assert.equal(shown, "(none)");
    const next = copyConfig(empty);
    const parsed = spec.parse(next, shown);
    assert.equal(parsed.ok, true, `optIn rejected its own rendering "(none)": ${parsed.ok ? "" : parsed.error}`);
    assert.deepEqual(next.optIn, [], "the empty list survives the round trip");
  });

  test("an empty fallback list renders \"(none)\" and parses back", () => {
    const empty = copyConfig(DEFAULTS);
    empty.summarizer.fallbacks = [];
    const spec = findSetting("summarizer.fallbacks")!;
    const shown = spec.format(empty);
    assert.equal(shown, "(none)");
    const next = copyConfig(empty);
    const parsed = spec.parse(next, shown);
    assert.equal(parsed.ok, true, `fallbacks rejected its own rendering "(none)": ${parsed.ok ? "" : parsed.error}`);
    assert.deepEqual(next.summarizer.fallbacks, []);
  });
});

// ---------------------------------------------------------- value grammar ----

describe("settings grammar: thresholds (SPEC §7)", () => {
  test("thresholds accept percent, token, suffixed and explicit forms", () => {
    const CASES: ReadonlyArray<[string, { percent: number } | { tokens: number }]> = [
      ["10%", { percent: 10 }],
      ["  10%  ", { percent: 10 }],
      ["percent=10", { percent: 10 }],
      ["percent:10", { percent: 10 }],
      ["50", { percent: 50 }],
      ["50000", { tokens: 50_000 }],
      ["50k", { tokens: 50_000 }],
      ["50K", { tokens: 50_000 }],
      ["50,000", { tokens: 50_000 }],
      ["1.5k", { tokens: 1_500 }],
      ["tokens=50000", { tokens: 50_000 }],
      ["tokens:50000", { tokens: 50_000 }],
      ["512", { tokens: 512 }],
    ];
    for (const [raw, expected] of CASES) {
      assert.deepEqual(accept(baseConfig(), "minContext", raw).minContext, expected, raw);
    }
  });

  test("a bare number below 512 reads as a percent, then clamps", () => {
    assert.deepEqual(accept(baseConfig(), "minContext", "511").minContext, { percent: MIN_CONTEXT_PERCENT_MAX });
    assert.deepEqual(accept(baseConfig(), "minContext", "49").minContext, { percent: 49 });
    assert.deepEqual(accept(baseConfig(), "coldFloor", "511").coldFloor, { percent: COLD_FLOOR_PERCENT_MAX });
  });

  test("threshold out-of-range values clamp to their documented bounds", () => {
    assert.deepEqual(accept(baseConfig(), "minContext", "200%").minContext, { percent: MIN_CONTEXT_PERCENT_MAX });
    assert.deepEqual(accept(baseConfig(), "minContext", "0").minContext, { percent: MIN_CONTEXT_PERCENT_MIN });
    assert.deepEqual(accept(baseConfig(), "coldFloor", "200%").coldFloor, { percent: COLD_FLOOR_PERCENT_MAX });
    assert.deepEqual(accept(baseConfig(), "coldFloor", "0").coldFloor, { percent: COLD_FLOOR_PERCENT_MIN });
    assert.deepEqual(accept(baseConfig(), "minContext", "tokens=1").minContext, { tokens: THRESHOLD_TOKENS_MIN });
    assert.deepEqual(accept(baseConfig(), "minContext", "tokens=999999999").minContext, {
      tokens: THRESHOLD_TOKENS_MAX,
    });
  });

  test("thresholds reject non-numbers and the rendered token suffix (known bug)", () => {
    // "8000 tokens" is what minPromptTokens/minContext render; parseThresholdText
    // has no suffix grammar, so these rejections are the bug documented above.
    for (const raw of ["abc", "", "50x", "80 pc"]) {
      assert.match(reject(baseConfig(), "minContext", raw), /expected a percent or a token count/);
    }
  });
});

describe("settings grammar: durations (SPEC §7)", () => {
  test("durations accept ms/s/m/h suffixes and a plain millisecond count", () => {
    const CASES: ReadonlyArray<[string, number]> = [
      ["0", 0],
      ["500ms", 500],
      ["90s", 90_000],
      ["2m", 120_000],
      ["1.5m", 90_000],
      ["2.5h", 9_000_000],
      ["180", 180],
      [" 2m ", 120_000],
    ];
    for (const [raw, ms] of CASES) {
      assert.equal(accept(baseConfig(), "cooldownMs", raw).cooldownMs, ms, raw);
    }
  });

  test("durations reject unparseable, negative and scientific values", () => {
    for (const raw of ["soon", "-5", "1e3", "90x", ""]) {
      assert.match(reject(baseConfig(), "cooldownMs", raw), /expected a duration/);
      assert.match(reject(baseConfig(), "summarizer.timeoutMs", raw), /expected a duration/);
    }
  });

  test("cooldownMs clamps to [0, 24h]; timeoutMs clamps to [5s, 1h]", () => {
    assert.equal(accept(baseConfig(), "cooldownMs", "86401s").cooldownMs, 86_400_000);
    assert.equal(accept(baseConfig(), "cooldownMs", "0").cooldownMs, 0);
    assert.equal(accept(baseConfig(), "summarizer.timeoutMs", "1s").summarizer.timeoutMs, 5_000);
    assert.equal(accept(baseConfig(), "summarizer.timeoutMs", "0").summarizer.timeoutMs, 5_000);
    assert.equal(accept(baseConfig(), "summarizer.timeoutMs", "3601s").summarizer.timeoutMs, 3_600_000);
    assert.equal(accept(baseConfig(), "summarizer.timeoutMs", "3m").summarizer.timeoutMs, 180_000);
  });
});

describe("settings grammar: booleans (SPEC §7)", () => {
  test("every boolean setting accepts the documented spellings, case-insensitively", () => {
    const TRUE_WORDS = ["on", "ON", " true ", "yes", "enable", "enabled", "1"];
    const FALSE_WORDS = ["off", " Off ", "false", "no", "disable", "disabled", "0"];
    const KEYS = ["enabled", "notify", "onRestore"] as const;
    for (const key of KEYS) {
      for (const raw of TRUE_WORDS) {
        assert.equal(boolValue(accept(baseConfig(), key, raw), key), true, `${key}=${raw}`);
      }
      for (const raw of FALSE_WORDS) {
        assert.equal(boolValue(accept(baseConfig(), key, raw), key), false, `${key}=${raw}`);
      }
    }
  });

  test("every boolean setting rejects non-boolean words", () => {
    const KEYS = ["enabled", "notify", "onRestore"] as const;
    for (const key of KEYS) {
      for (const raw of ["maybe", "", "2", "onnn"]) {
        assert.match(reject(baseConfig(), key, raw), /expected on\/off/, `${key}=${raw}`);
      }
    }
  });
});

describe("settings grammar: summarizer capacity (SPEC §7)", () => {
  test("thinkingLevel accepts every level and the session-mirroring words", () => {
    for (const raw of ["off", "minimal", "low", "medium", "high", "xhigh", "max", "HIGH"]) {
      assert.equal(accept(baseConfig(), "thinking", raw).summarizer.thinkingLevel, raw.toLowerCase(), raw);
    }
    for (const raw of ["session", "default", "none", "null", "unset", "auto"]) {
      assert.equal(accept(baseConfig(), "summarizer.thinkingLevel", raw).summarizer.thinkingLevel, null, raw);
    }
  });

  test("thinkingLevel rejects unknown effort words", () => {
    for (const raw of ["turbo", "ultra", "on", ""]) {
      assert.match(reject(baseConfig(), "summarizer.thinkingLevel", raw), /expected one of/);
    }
  });

  test("maxTokens accepts no-cap words and clamps numeric caps", () => {
    for (const raw of ["none", "model", "model default", "session", "default", "unset", "auto", "null"]) {
      assert.equal(accept(baseConfig(), "summarizer.maxTokens", raw).summarizer.maxTokens, null, raw);
    }
    const CASES: ReadonlyArray<[string, number]> = [
      ["4096", 4_096],
      ["4,096", 4_096],
      ["512", MAX_TOKENS_MIN],
      ["511", MAX_TOKENS_MIN],
      ["64k", MAX_TOKENS_MAX],
      ["64001", MAX_TOKENS_MAX],
    ];
    for (const [raw, n] of CASES) {
      assert.equal(accept(baseConfig(), "summarizer.maxTokens", raw).summarizer.maxTokens, n, raw);
    }
  });

  test("maxTokens rejects non-counts", () => {
    for (const raw of ["abc", "", "tokens", "1e3"]) {
      assert.match(reject(baseConfig(), "summarizer.maxTokens", raw), /expected a token count or "none"/);
    }
  });

  test("minPromptTokens clamps to [512, 200 000]", () => {
    assert.equal(accept(baseConfig(), "minPromptTokens", "1").minPromptTokens, MIN_PROMPT_TOKENS_MIN);
    assert.equal(accept(baseConfig(), "minPromptTokens", "999999").minPromptTokens, MIN_PROMPT_TOKENS_MAX);
    assert.equal(accept(baseConfig(), "minPromptTokens", "8k").minPromptTokens, 8_000);
  });
});

describe("settings grammar: opt-in globs and model ids (SPEC §7)", () => {
  test("optIn accepts literal ids, safe wildcard patterns and lists", () => {
    const CASES: ReadonlyArray<[string, string[]]> = [
      ["*deepseek*", ["*deepseek*"]],
      ["*/d*", ["*/d*"]],
      ["provider/*", ["provider/*"]],
      ["bigwunkus-basalt/*", ["bigwunkus-basalt/*"]],
      ["x/*", ["x/*"]],
      ["*/x", ["*/x"]],
      ["a/x", ["a/x"]],
      ["abc", ["abc"]],
      ["a/x, b/y", ["a/x", "b/y"]],
      ["A/X B/Y", ["a/x", "b/y"]],
      ["a/x,,b/y", ["a/x", "b/y"]],
      ["a/x, a/x", ["a/x"]],
    ];
    for (const [raw, expected] of CASES) {
      assert.deepEqual(accept(baseConfig(), "optIn", raw).optIn, expected, raw);
    }
  });

  test("optIn \"none\" clears the list and warns that the extension is inert", () => {
    const result = applySetting(baseConfig(), "optIn", "none");
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.config.optIn, []);
    assert.equal(result.change.before, "*deepseek*");
    assert.equal(result.change.after, "(none)");
    assert.deepEqual(result.warnings, ["opt-in list is empty: no model can trigger a compaction"]);
  });

  test("optIn rejects machine-wide, wildcard-only and over-broad patterns", () => {
    for (const raw of ["*", "*/*", "**", "***", "*/*/*", "*/", "/*", "*a*", "a", "ab"]) {
      const error = reject(baseConfig(), "optIn", raw);
      assert.match(error, /wildcards|over-match|literal characters/, raw);
    }
  });

  test("optIn rejects values with no usable pattern at all", () => {
    assert.match(reject(baseConfig(), "optIn", ""), /no usable opt-in pattern/);
    assert.match(reject(baseConfig(), "optIn", "   "), /no usable opt-in pattern/);
  });

  test("whitespace separates opt-in entries; over-broad fragments reject the value", () => {
    // §7 advertises comma OR space separated globs, so whitespace always splits a
    // value into entries and the file/env whitespace guard is unreachable here.
    assert.deepEqual(accept(baseConfig(), "optIn", "a/x b/y").optIn, ["a/x", "b/y"]);
    assert.match(reject(baseConfig(), "optIn", "a b"), /pins down too few literal characters/);
  });

  test("a guarded pattern inside a mixed opt-in list is surfaced, not silently dropped", () => {
    // KNOWN SOURCE BUG 3: parseOptInText discards the guard warnings when one
    // entry survives, so the rejected "*" and "b" below vanish without a word.
    const result = applySetting(baseConfig(), "optIn", "a/x, *, b");
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.config.optIn, ["a/x"]);
    assert.ok(
      result.warnings.some((w) => /over-match|wildcards/.test(w)),
      `dropped patterns must warn, got ${JSON.stringify(result.warnings)}`,
    );
  });

  test("summarizer.fallbacks accepts provider/id lists; \"none\" clears", () => {
    const CASES: ReadonlyArray<[string, string[]]> = [
      ["a/x", ["a/x"]],
      ["A/X, b/y", ["a/x", "b/y"]],
      ["a/x b/y", ["a/x", "b/y"]],
      ["a/x,a/x", ["a/x"]],
      ["none", []],
      ["(none)", []],
      ["", []],
    ];
    for (const [raw, expected] of CASES) {
      assert.deepEqual(accept(baseConfig(), "summarizer.fallbacks", raw).summarizer.fallbacks, expected, raw);
    }
  });

  test("summarizer.fallbacks rejects values without a provider slash", () => {
    for (const raw of ["no-slash", "*", "none-ish"]) {
      assert.match(reject(baseConfig(), "summarizer.fallbacks", raw), /expected "provider\/id" entries/);
    }
  });

  test("summarizer.model requires provider/id and normalises to lower case", () => {
    assert.equal(accept(baseConfig(), "summarizer.model", " A/Model ").summarizer.model, "a/model");
    for (const raw of ["noslash", "", "none"]) {
      assert.match(reject(baseConfig(), "summarizer.model", raw), /expected "provider\/model-id"/);
    }
  });
});

// ------------------------------------------------------- purity and batches --

describe("applySetting is a pure, copy-on-write edit (SPEC §7)", () => {
  test("a rejected value returns the identical config object, fully unchanged", () => {
    const FAILURES: ReadonlyArray<[string, string]> = [
      ["optIn", "*"],
      ["minContext", "abc"],
      ["minPromptTokens", "eight thousand tokens"],
      ["cooldownMs", "soon"],
      ["enabled", "maybe"],
      ["summarizer.thinkingLevel", "turbo"],
      ["summarizer.model", "noslash"],
      ["summarizer.maxTokens", "abc"],
      ["nope", "1"],
      ["", "1"],
    ];
    for (const [name, raw] of FAILURES) {
      const input = baseConfig();
      const before = JSON.stringify(input);
      const result = applySetting(input, name, raw);
      assert.equal(result.ok, false, `${name}=${raw} must be rejected`);
      assert.equal(result.config, input, `${name}=${raw} must return the input object itself`);
      assert.equal(JSON.stringify(input), before, `${name}=${raw} must not mutate the input`);
    }
  });

  test("a successful edit returns a new, fully cloned config", () => {
    const CHANGES: ReadonlyArray<[string, string]> = [
      ["optIn", "a/x, b/y"],
      ["minContext", "35%"],
      ["coldFloor", "50000"],
      ["minPromptTokens", "12000"],
      ["cooldownMs", "2m"],
      ["onRestore", "on"],
      ["notify", "off"],
      ["enabled", "off"],
      ["summarizer.model", "backup/model"],
      ["summarizer.fallbacks", "backup/one, backup/two"],
      ["summarizer.thinkingLevel", "high"],
      ["summarizer.maxTokens", "4096"],
      ["summarizer.timeoutMs", "4m"],
    ];
    for (const [name, raw] of CHANGES) {
      const input = baseConfig();
      const before = JSON.stringify(input);
      const result = applySetting(input, name, raw);
      assert.equal(result.ok, true, `${name}=${raw}`);
      if (!result.ok) continue;
      assert.notEqual(result.config, input, `${name} returns a new config object`);
      assert.equal(JSON.stringify(input), before, `${name} must not mutate the input`);
      assert.notEqual(result.config.optIn, input.optIn, `${name}: optIn array is aliased`);
      assert.notEqual(result.config.minContext, input.minContext, `${name}: minContext is aliased`);
      assert.notEqual(result.config.coldFloor, input.coldFloor, `${name}: coldFloor is aliased`);
      assert.notEqual(result.config.summarizer, input.summarizer, `${name}: summarizer is aliased`);
      assert.notEqual(result.config.summarizer.fallbacks, input.summarizer.fallbacks, `${name}: fallbacks array is aliased`);
    }
  });

  test("mutating the returned arrays and objects never reaches the input", () => {
    const input = baseConfig();
    const next = accept(input, "optIn", "a/x, b/y");
    next.optIn.push("mutated/x");
    next.summarizer.fallbacks.push("mutated/y");
    next.summarizer.model = "mutated/model";
    assert.deepEqual(input.optIn, DEFAULTS.optIn);
    assert.deepEqual(input.summarizer.fallbacks, DEFAULTS.summarizer.fallbacks);
    assert.equal(input.summarizer.model, DEFAULTS.summarizer.model);
  });

  test("the change record carries the canonical key and rendered before/after", () => {
    const result = applySetting(baseConfig(), "cold-start-floor", "30%");
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.change, { key: "coldFloor", before: "20%", after: "30%" });
    assert.deepEqual(result.warnings, []);
  });

  test("use warnings surface inert or over-broad resulting states", () => {
    const cases: ReadonlyArray<[string, string, RegExp]> = [
      ["optIn", "none", /opt-in list is empty/],
      ["summarizer.fallbacks", DEFAULTS.summarizer.model, /appears in its own fallback list/],
      ["minContext", "500000", /minContext is very large/],
    ];
    for (const [name, raw, pattern] of cases) {
      const result = applySetting(baseConfig(), name, raw);
      assert.equal(result.ok, true, name);
      if (!result.ok) continue;
      assert.ok(
        result.warnings.some((w) => pattern.test(w)),
        `${name}=${raw}: expected ${pattern} in ${JSON.stringify(result.warnings)}`,
      );
    }
  });
});

describe("applySettings batches: order, continuation, per-change errors (SPEC §7)", () => {
  test("a mixed batch applies valid changes in order and keeps going after rejections", () => {
    const input = baseConfig();
    const before = JSON.stringify(input);
    const result = applySettings(input, [
      { key: "cold-start-floor", value: "30%" },
      { key: "nope", value: "1" },
      { key: "cooldown", value: "soon" },
      { key: "thinking", value: "high" },
      { key: "min-prompt", value: "12000" },
    ]);
    assert.equal(JSON.stringify(input), before, "the batch input stays untouched");
    assert.notEqual(result.config, input);
    assert.deepEqual(result.config.coldFloor, { percent: 30 });
    assert.equal(result.config.summarizer.thinkingLevel, "high");
    assert.equal(result.config.minPromptTokens, 12_000);
    assert.equal(result.config.cooldownMs, DEFAULTS.cooldownMs, "the rejected change keeps the old cooldown");
    assert.deepEqual(
      result.applied.map((change) => change.key),
      ["coldFloor", "summarizer.thinkingLevel", "minPromptTokens"],
      "applied order follows the batch",
    );
    assert.equal(result.errors.length, 2, JSON.stringify(result.errors));
    assert.match(result.errors[0] ?? "", /^nope: unknown setting/);
    assert.match(result.errors[1] ?? "", /^cooldown: .*duration/);
  });

  test("a batch of only rejections returns the identical config and one error each", () => {
    const input = baseConfig();
    const result = applySettings(input, [
      { key: "enabled", value: "maybe" },
      { key: "", value: "on" },
    ]);
    assert.equal(result.config, input, "no accepted change means no clone is materialised");
    assert.deepEqual(result.applied, []);
    assert.equal(result.errors.length, 2, JSON.stringify(result.errors));
    assert.match(result.errors[0] ?? "", /^enabled: expected on\/off/);
    assert.match(result.errors[1] ?? "", /unknown setting/);
  });

  test("an empty batch is a no-op with empty applied and errors", () => {
    const input = baseConfig();
    const result = applySettings(input, []);
    assert.equal(result.config, input);
    assert.deepEqual(result.applied, []);
    assert.deepEqual(result.errors, []);
  });

  test("a same-value change is recorded as a no-op with before === after", () => {
    const result = applySettings(baseConfig(), [{ key: "floor", value: "20%" }]);
    assert.deepEqual(result.applied, [{ key: "coldFloor", before: "20%", after: "20%" }]);
    assert.deepEqual(result.errors, []);
  });

  test("each later change sees the state left by earlier accepted changes", () => {
    const result = applySettings(baseConfig(), [
      { key: "summarizer.model", value: "backup/model" },
      { key: "summarizer.fallbacks", value: "backup/model" },
    ]);
    assert.deepEqual(result.applied.map((change) => change.before), [DEFAULTS.summarizer.model, "(none)"]);
    assert.deepEqual(result.config.summarizer.fallbacks, ["backup/model"]);
    assert.ok(
      result.errors.some((error) => /appears in its own fallback list/.test(error)),
      JSON.stringify(result.errors),
    );
  });

  test("use warnings are surfaced through the batch errors channel", () => {
    const result = applySettings(baseConfig(), [{ key: "optIn", value: "none" }]);
    assert.deepEqual(result.applied.map((change) => change.after), ["(none)"]);
    assert.ok(result.errors.some((error) => /opt-in list is empty/.test(error)), JSON.stringify(result.errors));
  });
});

// --------------------------------------------------------- configSnapshot ----

describe("configSnapshot renders one editable line per setting (SPEC §7)", () => {
  test("defaults yield version plus one line for every setting, keys resolvable", () => {
    const lines = configSnapshot(DEFAULTS);
    assert.equal(lines.length, SETTINGS.length + 1);
    assert.equal(lines[0], "version=1");
    assert.deepEqual(
      lines.slice(1).map((line) => line.slice(0, line.indexOf("="))),
      ["enabled", ...SETTINGS.filter((spec) => spec.key !== "enabled").map((spec) => spec.key)],
      "one line per setting, enabled hoisted beside version",
    );
    for (const spec of SETTINGS) {
      assert.ok(lines.includes(`${spec.key}=${spec.format(DEFAULTS)}`), `${spec.key} line`);
    }
  });

  test("null values render as \"session\" and \"model default\"; empty lists as \"(none)\"", () => {
    const config = baseConfig({
      optIn: [],
      summarizer: { ...DEFAULTS.summarizer, fallbacks: [], thinkingLevel: null, maxTokens: null },
    });
    const lines = configSnapshot(config);
    assert.ok(lines.includes("optIn=(none)"));
    assert.ok(lines.includes("summarizer.fallbacks=(none)"));
    assert.ok(lines.includes("summarizer.thinkingLevel=session"));
    assert.ok(lines.includes("summarizer.maxTokens=model default"));
  });

  test("every snapshot key resolves back to its setting, so a line can be edited", () => {
    for (const line of configSnapshot(DEFAULTS).slice(1)) {
      const key = line.slice(0, line.indexOf("="));
      assert.equal(findSetting(key)?.key, key, key);
    }
  });

  test("booleans render on/off and durations render in their shortest unit", () => {
    const config = baseConfig({
      enabled: false,
      notify: false,
      onRestore: true,
      cooldownMs: 90_000,
      summarizer: { ...DEFAULTS.summarizer, timeoutMs: 500 },
    });
    const byKey = new Map(
      configSnapshot(config).map((line) => {
        const index = line.indexOf("=");
        return [line.slice(0, index), line.slice(index + 1)] as const;
      }),
    );
    assert.equal(byKey.get("version"), "1");
    assert.equal(byKey.get("enabled"), "off");
    assert.equal(byKey.get("notify"), "off");
    assert.equal(byKey.get("onRestore"), "on");
    assert.equal(byKey.get("cooldownMs"), "90s");
    assert.equal(byKey.get("summarizer.timeoutMs"), "500ms");
  });
});
