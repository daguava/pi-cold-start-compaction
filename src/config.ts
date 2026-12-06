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
