/**
 * Configuration for pi-cold-start-compaction.
 *
 * File: ~/.pi/agent/cold-start-compaction.json  (created on first persist)
 * Precedence: built-in defaults -> file -> PI_COLD_START_* environment.
 *
 * Validation never throws: bad values degrade to defaults and collect warning
 * strings the caller surfaces once. Unknown keys are ignored (forward-compatible).
 */

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** A threshold expressed as a percent of the context window. */
export interface PercentThreshold {
  percent: number;
}

/** A threshold expressed as an absolute token count. */
export interface TokenThreshold {
  tokens: number;
}

export type Threshold = PercentThreshold | TokenThreshold;

export interface ColdStartConfig {
  version: number;
  enabled: boolean;
  /** Provider-qualified model ids ("provider/id") whose sessions are managed. */
  optIn: string[];
  /** Minimum context usage before any compaction is considered. */
  minContext: Threshold;
  /** Cache-hit ratio (or cached token count) below which a call counts as cold. */
  coldFloor: Threshold;
  /** Prompt sizes under this are too small to read a hit ratio off (noise floor). */
  minPromptTokens: number;
  /** Anti-back-to-back guard: no second compaction within this window. */
  cooldownMs: number;
  /** Fire on session resume ("restore"). Off by default; a resumed slot may be warm. */
  onRestore: boolean;
  summarizer: {
    /** Provider-qualified id of the fast model that writes summaries. */
    model: string;
    /** Tried in order when the primary cannot be resolved or does not fit. */
    fallbacks: string[];
    /**
     * Reasoning effort for the summarizer call. `null` mirrors the session's own
     * thinking level, which is what pi's built-in compaction does.
     */
    thinkingLevel: string | null;
    /**
     * Output cap for the summary call. `null` sends no cap, matching pi's own
     * compaction (it passes no `maxTokens`, so the model's output limit applies).
     */
    maxTokens: number | null;
    timeoutMs: number;
  };
  /** v1 always defers to pi's keepRecentTokens policy. */
  retention: "pi";
  notify: boolean;
}

export interface ConfigResult {
  config: ColdStartConfig;
  warnings: string[];
}

export const CONFIG_VERSION = 1;

export const DEFAULTS: ColdStartConfig = {
  version: CONFIG_VERSION,
  enabled: true,
  optIn: ["*deepseek*"],
  // A percent floor is meaningless on a 1M-token window: 20% there means 209,715
  // tokens of context before anything may fire. A token floor is portable across
  // window sizes, which is why it is the default; percent stays supported.
  minContext: { tokens: 50_000 },
  coldFloor: { percent: 20 },
  minPromptTokens: 8000,
  cooldownMs: 60_000,
  onRestore: false,
  summarizer: {
    model: "bigwunkus-basalt/qwen4-35b-a3b-basalt-nvfp4",
    fallbacks: [],
    thinkingLevel: null,
    maxTokens: null,
    timeoutMs: 180_000,
  },
  retention: "pi",
  notify: true,
};

export const MIN_CONTEXT_PERCENT_MIN = 1;
export const MIN_CONTEXT_PERCENT_MAX = 95;
export const COLD_FLOOR_PERCENT_MIN = 1;
export const COLD_FLOOR_PERCENT_MAX = 100;
export const THRESHOLD_TOKENS_MIN = 512;
export const THRESHOLD_TOKENS_MAX = 2_000_000;
export const MIN_PROMPT_TOKENS_MIN = 512;
export const MIN_PROMPT_TOKENS_MAX = 200_000;
export const COOLDOWN_MS_MIN = 0;
export const COOLDOWN_MS_MAX = 86_400_000;
export const MAX_TOKENS_MIN = 512;
export const MAX_TOKENS_MAX = 64_000;
export const TIMEOUT_MS_MIN = 5_000;
export const TIMEOUT_MS_MAX = 3_600_000;

export const THINKING_LEVELS: readonly string[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/** Path override for isolation (tests, smoke harnesses, alternate profiles). */
export const CONFIG_PATH_ENV = "PI_COLD_START_CONFIG";

export function configPath(env: Record<string, string | undefined> = process.env): string {
  const override = env[CONFIG_PATH_ENV];
  if (override !== undefined && override.trim() !== "") return override.trim();
  return path.join(os.homedir(), ".pi", "agent", "cold-start-compaction.json");
}

export interface LoadConfigOptions {
  /** Absolute path to the config file. Default: configPath(). */
  path?: string | undefined;
  /** Env map. Default: process.env. */
  env?: Record<string, string | undefined> | undefined;
  /** File reader, injectable for tests. */
  readFile?: ((p: string) => string) | undefined;
}

/** Parse a threshold from `{percent}` / `{tokens}` / bare number (shorthand = percent). */
function parseThreshold(
  raw: unknown,
  opts: {
    key: string;
    percentMin: number;
    percentMax: number;
    default: Threshold;
    warnings: string[];
  },
): Threshold {
  const { key, percentMin, percentMax, default: fallback, warnings } = opts;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const v = Math.min(percentMax, Math.max(percentMin, raw));
    return { percent: v };
  }
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if ("percent" in obj) {
      const v = obj.percent;
      if (typeof v === "number" && Number.isFinite(v)) {
        return { percent: Math.min(percentMax, Math.max(percentMin, v)) };
      }
      warnings.push(`"${key}.percent" is not a number — using default`);
      return fallback;
    }
    if ("tokens" in obj) {
      const v = obj.tokens;
      if (typeof v === "number" && Number.isFinite(v)) {
        return {
          tokens: Math.min(THRESHOLD_TOKENS_MAX, Math.max(THRESHOLD_TOKENS_MIN, Math.round(v))),
        };
      }
      warnings.push(`"${key}.tokens" is not a number — using default`);
      return fallback;
    }
    warnings.push(`"${key}" must be {percent} or {tokens} — using default`);
    return fallback;
  }
  if (raw !== undefined) warnings.push(`"${key}" has an unsupported shape — using default`);
  return fallback;
}

function parseModelId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const v = raw.trim().toLowerCase();
  return v.includes("/") && v.length > 1 ? v : undefined;
}

function parseModelList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    const id = parseModelId(item);
    if (id !== undefined && !out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * Opt-in entries: provider/id ids, optionally with a leading, trailing or inner
 * wildcard, e.g. "star-deepseek-star" written as a glob, a provider sweep ending
 * in a wildcard, or a cross-provider id family. Normalised to lower case for
 * matching. Entries containing whitespace, and entries that are nothing but
 * wildcards, are rejected with a warning: the latter would opt in every model on
 * the machine.
 */
function parseOptInList(raw: unknown, warnings: string[], key: string): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      warnings.push(`"${key}" contains a non-string entry — skipped`);
      continue;
    }
    const v = item.trim().toLowerCase();
    if (v === "") continue;

    if (/\s/.test(v)) {
      warnings.push(`"${key}" entry "${item}" contains whitespace — skipped`);
      continue;
    }
    if (typeof v === "string" && v.replace(/[*/]/g, "") === "") {
      warnings.push(
        `"${key}" entry "${item}" is nothing but wildcards and separators and would match every model — skipped`,
      );
      continue;
    }
    if (typeof v === "string") {
      const lastSlash = v.lastIndexOf("/");
      const providerPart = lastSlash === -1 ? "" : v.slice(0, lastSlash);
      const idPart = lastSlash === -1 ? v : v.slice(lastSlash + 1);
      const literalMass = idPart.replace(/[*]/g, "").length;
      const sweepNeedsLiteralProvider =
        literalMass === 0 && (lastSlash === -1 || providerPart.replace(/[*]/g, "") === "");
      if (sweepNeedsLiteralProvider || (lastSlash === -1 && literalMass < 3)) {
        warnings.push(
          `"${key}" entry "${item}" pins down too few literal characters in the model-id part and would over-match — skipped`,
        );
        continue;
      }
    }
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

function parseBool(raw: unknown): boolean | undefined {
  if (typeof raw === "boolean") return raw;
  return undefined;
}

function parseBoundedInt(
  raw: unknown,
  min: number,
  max: number,
): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.min(max, Math.max(min, Math.round(raw)));
  }
  return undefined;
}

/**
 * The persisted file groups keys into `models` and `trigger` (SPEC §6) while the
 * parser reads them flat. Merge the grouped form back into one flat document so a
 * file this extension wrote reloads intact; a flat document passes through
 * unchanged, so hand-written flat configs keep working.
 */
function unwrapConfigSections(file: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...file };
  for (const section of ["models", "trigger"] as const) {
    const raw = file[section];
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      merged[key] = value;
    }
  }
  delete merged.models;
  delete merged.trigger;
  return merged;
}

/** Apply the JSON file's contents over `config`, pushing warnings for bad values. */
export function applyFile(
  parsed: unknown,
  config: ColdStartConfig,
  warnings: string[],
): void {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    warnings.push("config file is not a JSON object — using defaults");
    return;
  }
  const file = unwrapConfigSections(parsed as Record<string, unknown>);

  const enabled = parseBool(file.enabled);
  if (enabled !== undefined) config.enabled = enabled;
  else if ("enabled" in file) warnings.push('"enabled" is not a boolean — using default');

  if ("optIn" in file) {
    const list = parseOptInList(file.optIn, warnings, "optIn");
    if (list !== undefined) config.optIn = list;
    else
      warnings.push(
        '"optIn" must be an array of "provider/id" patterns (\`*\` wildcards allowed) — using default',
      );
  }

  config.minContext = parseThreshold(file.minContext, {
    key: "minContext",
    percentMin: MIN_CONTEXT_PERCENT_MIN,
    percentMax: MIN_CONTEXT_PERCENT_MAX,
    default: config.minContext,
    warnings,
  });
  config.coldFloor = parseThreshold(file.coldFloor, {
    key: "coldFloor",
    percentMin: COLD_FLOOR_PERCENT_MIN,
    percentMax: COLD_FLOOR_PERCENT_MAX,
    default: config.coldFloor,
    warnings,
  });

  const minPrompt = parseBoundedInt(
    file.minPromptTokens,
    MIN_PROMPT_TOKENS_MIN,
    MIN_PROMPT_TOKENS_MAX,
  );
  if (minPrompt !== undefined) config.minPromptTokens = minPrompt;
  else if ("minPromptTokens" in file)
    warnings.push('"minPromptTokens" is not a number — using default');

  const cooldown = parseBoundedInt(file.cooldownMs, COOLDOWN_MS_MIN, COOLDOWN_MS_MAX);
  if (cooldown !== undefined) config.cooldownMs = cooldown;
  else if ("cooldownMs" in file) warnings.push('"cooldownMs" is not a number — using default');

  const onRestore = parseBool(file.onRestore);
  if (onRestore !== undefined) config.onRestore = onRestore;
  else if ("onRestore" in file) warnings.push('"onRestore" is not a boolean — using default');

  if ("summarizer" in file) {
    const raw = file.summarizer;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      warnings.push('"summarizer" must be an object — using defaults');
    } else {
      const s = raw as Record<string, unknown>;
      const model = parseModelId(s.model);
      if (model !== undefined) config.summarizer.model = model;
      else if ("model" in s)
        warnings.push('"summarizer.model" must be "provider/id" — using default');

      if ("fallbacks" in s) {
        const list = parseModelList(s.fallbacks);
        if (list !== undefined) config.summarizer.fallbacks = list;
        else warnings.push('"summarizer.fallbacks" must be an array — using default');
      }

      if ("thinkingLevel" in s) {
        const v = s.thinkingLevel;
        if (v === null) config.summarizer.thinkingLevel = null;
        else if (typeof v === "string" && THINKING_LEVELS.includes(v.toLowerCase())) {
          config.summarizer.thinkingLevel = v.toLowerCase();
        } else {
          warnings.push(
            `"summarizer.thinkingLevel" must be one of ${THINKING_LEVELS.join(", ")} or null (session level) — using default`,
          );
        }
      }

      if (s.maxTokens === null) config.summarizer.maxTokens = null;
      else {
        const maxTokens = parseBoundedInt(s.maxTokens, MAX_TOKENS_MIN, MAX_TOKENS_MAX);
        if (maxTokens !== undefined) config.summarizer.maxTokens = maxTokens;
        else if ("maxTokens" in s) warnings.push('"summarizer.maxTokens" is not a number — using no cap');
      }

      const timeoutMs = parseBoundedInt(s.timeoutMs, TIMEOUT_MS_MIN, TIMEOUT_MS_MAX);
      if (timeoutMs !== undefined) config.summarizer.timeoutMs = timeoutMs;
      else if ("timeoutMs" in s) warnings.push('"summarizer.timeoutMs" is not a number — using default');
    }
  }

  if ("retention" in file && file.retention !== "pi") {
    warnings.push('"retention" only supports "pi" in v1 — pi\'s keepRecentTokens policy applies');
  }

  const notify = parseBool(file.notify);
  if (notify !== undefined) config.notify = notify;
  else if ("notify" in file) warnings.push('"notify" is not a boolean — using default');
}

function envBool(
  env: Record<string, string | undefined>,
  key: string,
  config: ColdStartConfig,
  warnings: string[],
  target: "enabled" | "onRestore" | "notify",
): void {
  const raw = env[key];
  if (raw === undefined || raw === "") return;
  const v = raw.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes") config[target] = true;
  else if (v === "0" || v === "false" || v === "no") config[target] = false;
  else warnings.push(`${key}=${raw} is not a boolean — ignoring`);
}

function envInt(
  env: Record<string, string | undefined>,
  key: string,
  warnings: string[],
  min: number,
  max: number,
  apply: (v: number) => void,
): void {
  const raw = env[key];
  if (raw === undefined || raw === "") return;
  const v = Number(raw);
  if (!Number.isFinite(v)) {
    warnings.push(`${key}=${raw} is not a number — ignoring`);
    return;
  }
  apply(Math.min(max, Math.max(min, Math.round(v))));
}

export function applyEnv(
  env: Record<string, string | undefined>,
  config: ColdStartConfig,
  warnings: string[],
): void {
  envBool(env, "PI_COLD_START_ENABLED", config, warnings, "enabled");
  envBool(env, "PI_COLD_START_ON_RESTORE", config, warnings, "onRestore");
  envBool(env, "PI_COLD_START_NOTIFY", config, warnings, "notify");

  const minPct = env.PI_COLD_START_MIN_CONTEXT_PERCENT;
  if (minPct !== undefined && minPct !== "") {
    const v = Number(minPct);
    if (Number.isFinite(v)) {
      config.minContext = {
        percent: Math.min(MIN_CONTEXT_PERCENT_MAX, Math.max(MIN_CONTEXT_PERCENT_MIN, v)),
      };
    } else warnings.push(`PI_COLD_START_MIN_CONTEXT_PERCENT=${minPct} is not a number — ignoring`);
  }

  const minTokens = env.PI_COLD_START_MIN_CONTEXT_TOKENS;
  if (minTokens !== undefined && minTokens !== "") {
    const v = Number(minTokens);
    if (Number.isFinite(v)) {
      config.minContext = {
        tokens: Math.min(THRESHOLD_TOKENS_MAX, Math.max(THRESHOLD_TOKENS_MIN, Math.round(v))),
      };
    } else warnings.push(`PI_COLD_START_MIN_CONTEXT_TOKENS=${minTokens} is not a number — ignoring`);
  }

  const floorPct = env.PI_COLD_START_COLD_FLOOR_PERCENT;
  if (floorPct !== undefined && floorPct !== "") {
    const v = Number(floorPct);
    if (Number.isFinite(v)) {
      config.coldFloor = {
        percent: Math.min(COLD_FLOOR_PERCENT_MAX, Math.max(COLD_FLOOR_PERCENT_MIN, v)),
      };
    } else warnings.push(`PI_COLD_START_COLD_FLOOR_PERCENT=${floorPct} is not a number — ignoring`);
  }

  const floorTokens = env.PI_COLD_START_COLD_FLOOR_TOKENS;
  if (floorTokens !== undefined && floorTokens !== "") {
    const v = Number(floorTokens);
    if (Number.isFinite(v)) {
      config.coldFloor = {
        tokens: Math.min(THRESHOLD_TOKENS_MAX, Math.max(THRESHOLD_TOKENS_MIN, Math.round(v))),
      };
    } else warnings.push(`PI_COLD_START_COLD_FLOOR_TOKENS=${floorTokens} is not a number — ignoring`);
  }

  envInt(env, "PI_COLD_START_MIN_PROMPT_TOKENS", warnings, MIN_PROMPT_TOKENS_MIN, MIN_PROMPT_TOKENS_MAX, (v) => {
    config.minPromptTokens = v;
  });
  envInt(env, "PI_COLD_START_COOLDOWN_MS", warnings, COOLDOWN_MS_MIN, COOLDOWN_MS_MAX, (v) => {
    config.cooldownMs = v;
  });

  const optIn = env.PI_COLD_START_OPT_IN;
  if (optIn !== undefined && optIn !== "") {
    const list = parseOptInList(optIn.split(/[,;\s]+/), warnings, "PI_COLD_START_OPT_IN");
    if (list !== undefined && list.length > 0) config.optIn = list;
    else warnings.push("PI_COLD_START_OPT_IN contains no valid \"provider/id\" pattern — ignoring");
  }

  const summarizer = env.PI_COLD_START_SUMMARIZER;
  if (summarizer !== undefined && summarizer !== "") {
    const id = parseModelId(summarizer);
    if (id !== undefined) config.summarizer.model = id;
    else warnings.push(`PI_COLD_START_SUMMARIZER=${summarizer} is not "provider/id" — ignoring`);
  }
}

function cloneDefaults(): ColdStartConfig {
  return {
    ...DEFAULTS,
    optIn: [...DEFAULTS.optIn],
    minContext: { ...DEFAULTS.minContext },
    coldFloor: { ...DEFAULTS.coldFloor },
    summarizer: { ...DEFAULTS.summarizer, fallbacks: [...DEFAULTS.summarizer.fallbacks] },
  };
}

export function loadConfig(options: LoadConfigOptions = {}): ConfigResult {
  const warnings: string[] = [];
  const file = options.path ?? configPath();
  const env = options.env ?? process.env;
  const read = options.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  const config = cloneDefaults();

  let raw: string;
  try {
    raw = read(file);
  } catch {
    raw = ""; // a missing config file is the normal case
  }

  if (raw.trim() !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      warnings.push(`config file is not valid JSON — using defaults: ${file}`);
      parsed = null;
    }
    if (parsed !== null) applyFile(parsed, config, warnings);
  }

  applyEnv(env, config, warnings);
  return { config, warnings };
}

/** JSON text for the config file, in the documented key order. */
export function serializeConfig(config: ColdStartConfig): string {
  const out = {
    version: CONFIG_VERSION,
    enabled: config.enabled,
    models: { optIn: config.optIn },
    trigger: {
      minContext: config.minContext,
      coldFloor: config.coldFloor,
      minPromptTokens: config.minPromptTokens,
      cooldownMs: config.cooldownMs,
      onRestore: config.onRestore,
    },
    summarizer: { ...config.summarizer },
    retention: config.retention,
    notify: config.notify,
  };
  return `${JSON.stringify(out, null, 2)}\n`;
}

export interface PersistResult {
  ok: boolean;
  path: string;
  error?: string | undefined;
}

/**
 * Atomic write: temp file in the same directory, then rename. A failed write
 * leaves the previous file intact and reports the error instead of throwing.
 */
export function persistConfig(config: ColdStartConfig, target?: string): PersistResult {
  const file = target ?? configPath();
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, serializeConfig(config), "utf8");
    renameSync(tmp, file);
    return { ok: true, path: file };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, path: file, error: message };
  }
}

/** Read a persisted config file back into a full config (used by tests and /cold-start). */
export function readConfigFile(target?: string): ConfigResult {
  return loadConfig({ path: target });
}

/** "provider/id" for a model-like object, or undefined when it has no id. */
export function qualifyModel(model: { provider?: string; id?: string } | undefined): string | undefined {
  if (model === undefined || model.id === undefined) return undefined;
  const provider = model.provider ?? "unknown";
  return `${provider.toLowerCase()}/${model.id.toLowerCase()}`;
}

export function formatThreshold(threshold: Threshold): string {
  return "percent" in threshold
    ? `${threshold.percent}%`
    : `${threshold.tokens.toLocaleString("en-US")} tokens`;
}

/** Deep copy of a config, so a rejected edit can never leak into the live one. */
function cloneConfig(config: ColdStartConfig): ColdStartConfig {
  return {
    ...config,
    optIn: [...config.optIn],
    minContext: { ...config.minContext },
    coldFloor: { ...config.coldFloor },
    summarizer: { ...config.summarizer, fallbacks: [...config.summarizer.fallbacks] },
  };
}

// ------------------------------- settings registry (§7 slash surface) --------

/**
 * One setting, addressable three ways: its canonical key (`summarizer.model`), its
 * slash-command suffix (`cold-start-model`'s `model`), and the free-form aliases a
 * natural-language instruction may use. `parse` validates and mutates in place;
 * callers always hand it a clone, so a rejected value leaves the config untouched.
 */
export interface SettingSpec {
  key: string;
  command: string;
  aliases: readonly string[];
  help: string;
  /** The current value, rendered the way a user would type it back. */
  format(config: ColdStartConfig): string;
  parse(config: ColdStartConfig, raw: string): SettingParse;
}

export type SettingParse = { ok: true; warnings?: string[] } | { ok: false; error: string };

export interface AppliedChange {
  key: string;
  before: string;
  after: string;
}

export type SettingApply =
  | { ok: true; config: ColdStartConfig; change: AppliedChange; warnings: string[] }
  | { ok: false; config: ColdStartConfig; error: string };

export interface BatchApply {
  config: ColdStartConfig;
  applied: AppliedChange[];
  errors: string[];
}

/** `50000`, `50k`, `1.5M`, `50,000` — plain counts with a human suffix. */
function parseCount(raw: string): number | undefined {
  // Tolerate the words this module itself renders ("50,000 tokens"), so a shown
  // value can be typed straight back.
  const t = raw
    .trim()
    .toLowerCase()
    .replace(/[_,]/g, "")
    .replace(/\s*(tokens?|tok|percent|%)$/, "");
  const m = /^(\d+(?:\.\d+)?)\s*([km])?$/.exec(t);
  if (m === null) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return undefined;
  const scale = m[2] === "k" ? 1_000 : m[2] === "m" ? 1_000_000 : 1;
  return Math.round(n * scale);
}

/** `120000`, `120s`, `2m`, `1.5m`, `500ms`, `0` — plain numbers mean milliseconds. */
function parseDurationMs(raw: string): number | undefined {
  const t = raw.trim().toLowerCase().replace(/[_,]/g, "");
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/.exec(t);
  if (m === null) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return undefined;
  const scale = m[2] === "s" ? 1_000 : m[2] === "m" ? 60_000 : m[2] === "h" ? 3_600_000 : 1;
  return Math.round(n * scale);
}

const TRUE_WORDS = ["on", "true", "yes", "enable", "enabled", "1"];
const FALSE_WORDS = ["off", "false", "no", "disable", "disabled", "0"];
const UNSET_WORDS = ["session", "default", "none", "null", "unset", "auto"];

function parseBoolText(raw: string): boolean | undefined {
  const t = raw.trim().toLowerCase();
  if (TRUE_WORDS.includes(t)) return true;
  if (FALSE_WORDS.includes(t)) return false;
  return undefined;
}

/**
 * A threshold typed the way people say it: `10%` is a percent, `50000` or `50k`
 * is a token floor, and `percent=10` / `tokens=50000` are explicit. A bare number
 * under 100 reads as a percent, which is how the gates are usually described.
 */
function parseThresholdText(
  raw: string,
  opts: { key: string; percentMin: number; percentMax: number },
): Threshold | undefined {
  const t = raw.trim().toLowerCase();
  const explicit = /^(percent|tokens)\s*[=:]\s*(.+)$/.exec(t);
  const body = explicit !== null ? (explicit[2] ?? "").trim() : t;
  const asPercent = explicit?.[1] === "percent" || (!explicit && body.endsWith("%"));
  const bare = body.replace(/%$/, "").trim();

  if (explicit?.[1] === "tokens") {
    const n = parseCount(bare);
    if (n === undefined) return undefined;
    return { tokens: Math.min(THRESHOLD_TOKENS_MAX, Math.max(THRESHOLD_TOKENS_MIN, n)) };
  }
  if (asPercent) {
    const n = parseCount(bare);
    if (n === undefined) return undefined;
    return { percent: Math.min(opts.percentMax, Math.max(opts.percentMin, n)) };
  }
  const n = parseCount(bare);
  if (n === undefined) return undefined;
  if (n >= THRESHOLD_TOKENS_MIN) {
    return { tokens: Math.min(THRESHOLD_TOKENS_MAX, n) };
  }
  return { percent: Math.min(opts.percentMax, Math.max(opts.percentMin, n)) };
}

function splitList(raw: string): string[] {
  return raw
    .split(/[,\s]+/)
    .map((v) => v.trim().toLowerCase())
    .filter((v) => v !== "");
}

function parseGlobListText(raw: string, key: string): { values: string[]; warnings: string[] } {
  // The formatter renders an empty list as "(none)", so both sentinels clear it.
  const t = raw.trim().toLowerCase();
  if (t === "none" || t === "(none)") return { values: [], warnings: [] };
  const warnings: string[] = [];
  const values = parseOptInList(splitList(raw), warnings, key) ?? [];
  return { values, warnings };
}

function formatThresholdForUser(threshold: Threshold): string {
  return "tokens" in threshold ? `${threshold.tokens} tokens` : `${threshold.percent}%`;
}

function formatMs(ms: number): string {
  if (ms === 0) return "0";
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  if (ms % 1_000 === 0) return `${ms / 1_000}s`;
  return `${ms}ms`;
}

function parseOptInText(config: ColdStartConfig, raw: string): SettingParse {
  const { values, warnings } = parseGlobListText(raw, "optIn");
  // A rejected entry is never silent: if anything was dropped, say so, even when
  // the rest of the list was accepted (a silently narrowed opt-in list reads as
  // "it just never fires").
  if (values.length === 0 && warnings.length > 0) return { ok: false, error: warnings.join("; ") };
  if (values.length === 0) {
    const t = raw.trim().toLowerCase();
    // "" is a forgotten argument, not a request to clear; only sentinels clear.
    if (t === "none" || t === "(none)") {
      config.optIn = [];
      return { ok: true };
    }
    return { ok: false, error: "no usable opt-in pattern in that value" };
  }
  config.optIn = values;
  return warnings.length > 0 ? { ok: true, warnings } : { ok: true };
}

export const SETTINGS: readonly SettingSpec[] = [
  {
    key: "optIn",
    command: "opt-in",
    aliases: ["optin", "opt-in", "models", "model list", "opt in", "optins"],
    help: `models that opt in to a cold-start compaction — exact ids or "*" patterns; "none" clears`,
    format: (c) => (c.optIn.length === 0 ? "(none)" : c.optIn.join(", ")),
    parse: parseOptInText,
  },
  {
    key: "minContext",
    command: "min-context",
    aliases: ["mincontext", "minimum context", "min context", "context floor", "minimum", "min"],
    help: `skip sessions smaller than this ("10%", "50000", "50k")`,
    format: (c) => formatThresholdForUser(c.minContext),
    parse: (c, raw) => {
      const v = parseThresholdText(raw, { key: "minContext", percentMin: MIN_CONTEXT_PERCENT_MIN, percentMax: MIN_CONTEXT_PERCENT_MAX });
      if (v === undefined) return { ok: false, error: `expected a percent or a token count, got "${raw}"` };
      c.minContext = v;
      return { ok: true };
    },
  },
  {
    key: "coldFloor",
    command: "floor",
    aliases: ["coldfloor", "cold floor", "floor", "cache floor", "cold threshold"],
    help: `Tier B cold verdict: a cache-hit ratio below this is cold ("20%") or fewer cached tokens ("5000")`,
    format: (c) => formatThresholdForUser(c.coldFloor),
    parse: (c, raw) => {
      const v = parseThresholdText(raw, { key: "coldFloor", percentMin: COLD_FLOOR_PERCENT_MIN, percentMax: COLD_FLOOR_PERCENT_MAX });
      if (v === undefined) return { ok: false, error: `expected a percent or a token count, got "${raw}"` };
      c.coldFloor = v;
      return { ok: true };
    },
  },
  {
    key: "minPromptTokens",
    command: "min-prompt",
    aliases: ["minprompttokens", "min prompt", "noise floor", "prompt floor"],
    help: `never compact a prompt smaller than this many tokens`,
    format: (c) => `${c.minPromptTokens} tokens`,
    parse: (c, raw) => {
      const n = parseCount(raw);
      if (n === undefined) return { ok: false, error: `expected a token count, got "${raw}"` };
      c.minPromptTokens = Math.min(MIN_PROMPT_TOKENS_MAX, Math.max(MIN_PROMPT_TOKENS_MIN, n));
      return { ok: true };
    },
  },
  {
    key: "cooldownMs",
    command: "cooldown",
    aliases: ["cooldown", "cooldownms", "cool down", "cooldown period", "backoff"],
    help: `minimum gap between compactions ("90s", "2m", 0 disables)`,
    format: (c) => formatMs(c.cooldownMs),
    parse: (c, raw) => {
      const ms = parseDurationMs(raw);
      if (ms === undefined) return { ok: false, error: `expected a duration like "90s" or "2m", got "${raw}"` };
      c.cooldownMs = Math.min(COOLDOWN_MS_MAX, Math.max(COOLDOWN_MS_MIN, ms));
      return { ok: true };
    },
  },
  {
    key: "onRestore",
    command: "on-restore",
    aliases: ["onrestore", "on restore", "resume", "on resume"],
    help: `also fire when a session is restored (a restored slot may still be warm)`,
    format: (c) => (c.onRestore ? "on" : "off"),
    parse: (c, raw) => {
      const b = parseBoolText(raw);
      if (b === undefined) return { ok: false, error: `expected on/off, got "${raw}"` };
      c.onRestore = b;
      return { ok: true };
    },
  },
  {
    key: "notify",
    command: "notify",
    aliases: ["notifications", "notify", "announce", "messages"],
    help: `show notices when a compaction starts, finishes or fails`,
    format: (c) => (c.notify ? "on" : "off"),
    parse: (c, raw) => {
      const b = parseBoolText(raw);
      if (b === undefined) return { ok: false, error: `expected on/off, got "${raw}"` };
      c.notify = b;
      return { ok: true };
    },
  },
  {
    key: "enabled",
    command: "enabled",
    aliases: ["enabled", "armed", "enable"],
    help: `arm or disarm the extension (same as /cold-start on|off)`,
    format: (c) => (c.enabled ? "on" : "off"),
    parse: (c, raw) => {
      const b = parseBoolText(raw);
      if (b === undefined) return { ok: false, error: `expected on/off, got "${raw}"` };
      c.enabled = b;
      return { ok: true };
    },
  },
  {
    key: "summarizer.model",
    command: "model",
    aliases: ["summarizer", "summary model", "summarizer model", "model"],
    help: `provider/id of the fast model that writes summaries`,
    format: (c) => c.summarizer.model,
    parse: (c, raw) => {
      const id = parseModelId(raw);
      if (id === undefined) return { ok: false, error: `expected "provider/model-id", got "${raw}"` };
      c.summarizer.model = id;
      return { ok: true };
    },
  },
  {
    key: "summarizer.fallbacks",
    command: "fallbacks",
    aliases: ["fallback", "fallbacks", "summarizer fallbacks", "backup model"],
    help: `ordered provider/id fallbacks, comma separated; "none" clears`,
    format: (c) => (c.summarizer.fallbacks.length === 0 ? "(none)" : c.summarizer.fallbacks.join(", ")),
    parse: (c, raw) => {
      const t = raw.trim().toLowerCase();
      if (t === "" || t === "none" || t === "(none)") {
        c.summarizer.fallbacks = [];
        return { ok: true };
      }
      const ids = parseModelList(splitList(raw));
      if (ids === undefined || ids.length === 0) {
        return { ok: false, error: `expected "provider/id" entries, got "${raw}"` };
      }
      c.summarizer.fallbacks = ids;
      return { ok: true };
    },
  },
  {
    key: "summarizer.thinkingLevel",
    command: "thinking",
    aliases: ["thinking", "thinkinglevel", "thinking level", "reasoning", "effort"],
    help: `summarizer reasoning effort; "session" mirrors the session level, "off" sends none`,
    format: (c) => c.summarizer.thinkingLevel ?? "session",
    parse: (c, raw) => {
      const t = raw.trim().toLowerCase();
      if (UNSET_WORDS.includes(t)) {
        c.summarizer.thinkingLevel = null;
        return { ok: true };
      }
      if (!THINKING_LEVELS.includes(t)) {
        return { ok: false, error: `expected one of ${THINKING_LEVELS.join(", ")}, or "session", got "${raw}"` };
      }
      c.summarizer.thinkingLevel = t;
      return { ok: true };
    },
  },
  {
    key: "summarizer.maxTokens",
    command: "max-tokens",
    aliases: ["maxtokens", "max tokens", "cap", "output cap", "summary cap"],
    help: `summary output cap; "none"/"model" sends no cap, exactly like pi's own compaction`,
    format: (c) => (c.summarizer.maxTokens === null ? "model default" : `${c.summarizer.maxTokens} tokens`),
    parse: (c, raw) => {
      const t = raw.trim().toLowerCase();
      // "model default" is how this setting renders, so it must parse back.
      if (UNSET_WORDS.includes(t) || t === "model" || t === "model default") {
        c.summarizer.maxTokens = null;
        return { ok: true };
      }
      const n = parseCount(raw);
      if (n === undefined) return { ok: false, error: `expected a token count or "none", got "${raw}"` };
      c.summarizer.maxTokens = Math.min(MAX_TOKENS_MAX, Math.max(MAX_TOKENS_MIN, n));
      return { ok: true };
    },
  },
  {
    key: "summarizer.timeoutMs",
    command: "timeout",
    aliases: ["timeout", "timeoutms", "summary timeout"],
    help: `give up on a summary call after this long ("180s", "3m")`,
    format: (c) => formatMs(c.summarizer.timeoutMs),
    parse: (c, raw) => {
      const ms = parseDurationMs(raw);
      if (ms === undefined) return { ok: false, error: `expected a duration like "180s", got "${raw}"` };
      c.summarizer.timeoutMs = Math.min(TIMEOUT_MS_MAX, Math.max(TIMEOUT_MS_MIN, ms));
      return { ok: true };
    },
  },
];

/**
 * Conditions that will not fail validation but leave the extension inert or
 * unexpectedly broad — worth echoing back after a change.
 */
function useWarnings(config: ColdStartConfig): string[] {
  const out: string[] = [];
  if (config.enabled && config.optIn.length === 0) {
    out.push("opt-in list is empty: no model can trigger a compaction");
  }
  if (config.summarizer.fallbacks.includes(config.summarizer.model)) {
    out.push("the summarizer also appears in its own fallback list");
  }
  if (config.minContext !== undefined && "tokens" in config.minContext && config.minContext.tokens > 400_000) {
    out.push("minContext is very large: few sessions will ever qualify");
  }
  return out;
}

/** Normalise a name: case, whitespace, a leading "--", and a "cold-start-" prefix. */
function normaliseSettingName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/^--?/, "")
    .replace(/^cold-start-?/, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Resolve a key, command suffix or alias to its setting. Undefined when unknown. */
export function findSetting(name: string): SettingSpec | undefined {
  const n = normaliseSettingName(name);
  if (n === "") return undefined;
  const dotted = n.replace(/\s+/g, "");
  for (const spec of SETTINGS) {
    if (normaliseSettingName(spec.key) === n || spec.key.toLowerCase() === dotted) return spec;
    if (normaliseSettingName(spec.command) === n) return spec;
    for (const alias of spec.aliases) {
      if (normaliseSettingName(alias) === n) return spec;
    }
  }
  return undefined;
}

/** Every addressable name, for help text and unknown-name diagnostics. */
export function settingNames(): string[] {
  return SETTINGS.map((s) => `cold-start-${s.command}`).concat(["cold-start set <key> <value>"]);
}

/** `cold-start-floor  20%   Tier B cold verdict…` — one line per setting. */
export function settingHelp(config: ColdStartConfig): string[] {
  const pad = SETTINGS.reduce((n, s) => Math.max(n, `cold-start-${s.command}`.length), 0);
  return SETTINGS.map((s) => {
    const name = `cold-start-${s.command}`.padEnd(pad);
    return `${name}  ${s.format(config).padEnd(14)}  ${s.help}`;
  });
}

/**
 * Apply one change to a clone. A rejected value returns the config untouched, so a
 * caller can retry or report without any risk of a partial edit.
 */
export function applySetting(config: ColdStartConfig, name: string, raw: string): SettingApply {
  const spec = findSetting(name);
  if (spec === undefined) {
    return {
      ok: false,
      config,
      error: `unknown setting "${name}" — see ${settingNames().slice(0, 3).join(", ")} …`,
    };
  }
  const next = cloneConfig(config);
  const before = spec.format(next);
  const parsed = spec.parse(next, raw);
  if (!parsed.ok) return { ok: false, config, error: parsed.error };
  const after = spec.format(next);
  const warnings = [...(parsed.warnings ?? []), ...useWarnings(next)];
  return { ok: true, config: next, change: { key: spec.key, before, after }, warnings };
}

/**
 * Apply a batch in order, cloning once per accepted change and keeping going after
 * rejections: an NL instruction often mixes one valid change with one guess.
 */
export function applySettings(
  config: ColdStartConfig,
  changes: ReadonlyArray<{ key: string; value: string }>,
): BatchApply {
  let current = config;
  const applied: AppliedChange[] = [];
  const errors: string[] = [];
  for (const change of changes) {
    const result = applySetting(current, change.key, change.value);
    if (!result.ok) {
      errors.push(`${change.key}: ${result.error}`);
      continue;
    }
    current = result.config;
    applied.push(result.change);
    errors.push(...result.warnings);
  }
  return { config: current, applied, errors };
}

/** `optIn=*deepseek*`, `summarizer.model=…` — the state an NL instruction edits. */
export function configSnapshot(config: ColdStartConfig): string[] {
  const lines = ["version=" + String(config.version), "enabled=" + (config.enabled ? "on" : "off")];
  for (const spec of SETTINGS) {
    if (spec.key === "enabled") continue;
    lines.push(`${spec.key}=${spec.format(config)}`);
  }
  return lines;
}
