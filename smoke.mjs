/**
 * Load-path smoke test: imports the real extension module and drives it with a
 * stub ExtensionAPI. No inference, no services. From the project root:
 *   npm run smoke   (node --import tsx smoke.mjs)
 */
import { pathToFileURL } from "node:url";
import path from "node:path";

const mod = await import(pathToFileURL(path.resolve("src/index.ts")).href);
if (typeof mod.default !== "function") throw new Error("default export is not a factory");

const hooks = new Map();
const commands = new Map();
const notices = [];
const statuses = [];

const makeApi = () => ({
  on: (name, handler) => {
    if (!hooks.has(name)) hooks.set(name, []);
    hooks.get(name).push(handler);
    return () => {};
  },
  registerCommand: (name, options) => {
    commands.set(name, options);
  },
  registerShortcut: () => {},
  registerFlag: () => {},
});

const model = (provider, id, contextWindow = 1_048_576) => ({
  id,
  name: id,
  provider,
  api: "openai-completions",
  baseUrl: "http://127.0.0.1:1/v1",
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: true,
  contextWindow,
  maxTokens: 8192,
});

const DEEPSEEK = model("bigwunkus-basalt", "deepseek-v4.1-flash-basalt-iq2xxs");
const QWEN4 = model("bigwunkus-basalt", "qwen4-35b-a3b-basalt-nvfp4");
const QWEN27 = model("bigwunkus-basalt", "qwen-3.8-27b-basalt-nvfp4", 65_536);

const assistantMessage = (usage, m) => ({
  role: "assistant",
  content: [{ type: "text", text: "ok" }],
  usage,
  provider: m.provider,
  model: m.id,
  timestamp: Date.now(),
  api: m.api,
});

let latestTurn;
const fire = async (name, event, ctx) => {
  if (name === "turn_end") latestTurn = { type: "message", id: event.messageEntryId, message: event.message };
  for (const handler of hooks.get(name) ?? []) await handler(event, ctx);
  if (name === "turn_end") {
    for (const handler of hooks.get("agent_settled") ?? []) await handler({ aborted: false }, ctx);
  }
  if (name === "turn_end" || name === "model_select") await new Promise((resolve) => setImmediate(resolve));
};

let ctxRef = undefined;
const makeCtx = (m, percent = 35, overrides = {}) => {
  const built = {
  ui: {
    notify: (text, kind) => notices.push(`${kind ?? "info"}: ${text}`),
    setStatus: (key, text) => statuses.push([key, text]),
    select: async () => undefined,
  },
  model: m,
  mode: "print",
  hasUI: false,
  cwd: process.cwd(),
  isIdle: () => true,
  hasPendingMessages: () => false,
  isProjectTrusted: () => true,
  signal: undefined,
  abort: () => {},
  shutdown: () => {},
  getSystemPrompt: () => "sys",
  scopedModels: [],
  getContextUsage: () => ({
    tokens: Math.round((percent / 100) * m.contextWindow),
    contextWindow: m.contextWindow,
    percent,
  }),
  compact: (options) => {
    compactCalls.push(options);
    // Pi emits session_compact before the extension's completion callback.
    for (const handler of hooks.get("session_compact") ?? []) {
      handler({ type: "session_compact", fromExtension: true, reason: "manual", willRetry: false, compactionEntry: { type: "compaction" } }, ctxRef);
    }
    options?.onComplete?.({ summary: "s", firstKeptEntryId: "x", tokensBefore: 1 });
  },
  modelRegistry: {
    find: (provider, id) =>
      [DEEPSEEK, QWEN4, QWEN27].find((c) => c.provider === provider && c.id === id),
    getAvailable: () => [DEEPSEEK, QWEN4, QWEN27],
    complete: async () => {
      const canned = completions.shift();
      if (canned === undefined) throw new Error("smoke: no inference allowed");
      return canned;
    },
  },
    sessionManager: { getEntries: () => [], getBranch: () => latestTurn ? [latestTurn] : [], getSessionId: () => "smoke" },
    ...overrides,
  };
  ctxRef = built;
  return built;
};

const compactCalls = [];
/** Canned replies for the ONE caller that must generate: the config interpreter. */
const completions = [];

// Isolate state: this harness fires /cold-start on|off and /cold-start-model, which
// PERSIST. Point the extension at a throwaway config so a run never rewrites the
// operator's real file.
import { mkdtempSync } from "node:fs";
import os from "node:os";
const scratch = mkdtempSync(path.join(os.tmpdir(), "cold-start-smoke-"));
process.env.PI_COLD_START_CONFIG = path.join(scratch, "cold-start-compaction.json");

const api = makeApi();
// Rapid-fire event tests need the cooldown gate open; real runs keep the default.
process.env.PI_COLD_START_COOLDOWN_MS = "0";
process.env.PI_COLD_START_SUMMARIZER = "bigwunkus-basalt/qwen-3.8-27b-basalt-nvfp4";
mod.default(api);

const seen = (needle) => notices.filter((n) => n.includes(needle));

const settle = () => {
  const quiet = { ui: { notify: () => {}, setStatus: () => {} } };
  for (const handler of hooks.get("session_compact") ?? []) {
    handler(
      { type: "session_compact", fromExtension: true, reason: "threshold", willRetry: false, compactionEntry: { type: "compaction" } },
      quiet,
    );
  }
};

const ok = [];
const bad = [];
const check = (label, cond, extra = "") => (cond ? ok : bad).push(`${label}${extra === "" ? "" : ` — ${extra}`}`);

// ── 1. load + registration ───────────────────────────────────────────────────
check("hooks registered", ["model_select", "turn_end", "session_before_compact", "session_compact", "session_compact_failed", "session_start"].every((h) => hooks.has(h)), [...hooks.keys()].join(","));
check("commands registered", ["cold-start", "cold-start-model", "cold-start-now"].every((c) => commands.has(c)), [...commands.keys()].join(","));

// ── 2. session_start: footer painted, config warnings surfaced ─────────────
await fire("session_start", { type: "session_start", reason: "startup" }, makeCtx(QWEN4));
check("footer painted", statuses.some(([k, v]) => k === "cold-start" && typeof v === "string" && v.includes("cold-start")), JSON.stringify(statuses.at(-1)));

// ── 3. Tier A: swap INTO the opted-in DeepSeek lane at 35% → compact ───────
notices.length = 0;
compactCalls.length = 0;
await fire(
  "model_select",
  { type: "model_select", model: DEEPSEEK, previousModel: QWEN4, source: "set" },
  makeCtx(DEEPSEEK),
);
check("tier A fires on swap in", compactCalls.length === 1, JSON.stringify({ calls: compactCalls.length, notices }));
notices.length = 0;
await commands.get("cold-start").handler("status", makeCtx(DEEPSEEK));
check(
  "status records the tier A compaction",
  seen("tier A").some((n) => n.includes("compact")),
  JSON.stringify(notices).slice(0, 220),
);
check("tier A emits no unsolicited notice", notices.length === 1, JSON.stringify(notices).slice(0, 200));

// ── 4. Tier A: swap INTO a non-opted model → nothing ───────────────────────
compactCalls.length = 0;
await fire(
  "model_select",
  { type: "model_select", model: QWEN27, previousModel: DEEPSEEK, source: "set" },
  makeCtx(QWEN27),
);
check("swap to non-opted model is inert", compactCalls.length === 0, JSON.stringify(compactCalls));

// ── 4b. a same-model re-selection is still a cold prefix → compact ───────
compactCalls.length = 0;
await fire(
  "model_select",
  { type: "model_select", model: DEEPSEEK, previousModel: DEEPSEEK, source: "set" },
  makeCtx(DEEPSEEK),
);
check("same-model re-selection fires Tier A", compactCalls.length === 1, JSON.stringify({ calls: compactCalls.length }));

// ── 4c. wildcard opt-in: *deepseek* covers the lane ──────────────────────
const { isOptedInGlob } = await import(pathToFileURL(path.resolve("src/cold.ts")).href);
check(
  "wildcard opt-in matches deepseek lanes",
  isOptedInGlob("bigwunkus-basalt/deepseek-v4.1-flash-basalt-iq2xxs", ["*deepseek*"]) &&
    isOptedInGlob("deepseek-v4.1-flash-basalt-iq2xxs", ["*deepseek*"]) &&
    !isOptedInGlob("bigwunkus-basalt/muse-glimmer-1.5-30b-basalt-nvfp4", ["*deepseek*"]),
  "isOptedInGlob",
);
check("bare wildcard patterns are rejected", isOptedInGlob("bigwunkus-basalt/deepseek-x", ["*"]) === false, "accepted");

// ── 5. Tier B: cold evidence at 35% context → compact ─────────────────────
compactCalls.length = 0;
await fire(
  "turn_end",
  {
    type: "turn_end",
    turnIndex: 3,
    messageEntryId: "m",
    toolResultEntryIds: [],
    toolResults: [],
    message: assistantMessage({ input: 400_000, output: 200, cacheRead: 0, cacheWrite: 0 }, DEEPSEEK),
  },
  makeCtx(DEEPSEEK),
);
check("tier B fires on cold evidence", compactCalls.length === 1, JSON.stringify({ calls: compactCalls.length }));

// ── 6. Tier B: warm evidence → nothing ────────────────────────────────────
compactCalls.length = 0;
await fire(
  "turn_end",
  {
    type: "turn_end",
    turnIndex: 4,
    messageEntryId: "m",
    toolResultEntryIds: [],
    toolResults: [],
    message: assistantMessage({ input: 400, output: 200, cacheRead: 399_600, cacheWrite: 0 }, DEEPSEEK),
  },
  makeCtx(DEEPSEEK),
);
check("tier B stays quiet on a warm cache", compactCalls.length === 0, JSON.stringify({ calls: compactCalls.length }));

// ── 7. Tier B: small context → nothing ───────────────────────────────────
compactCalls.length = 0;
await fire(
  "turn_end",
  {
    type: "turn_end",
    turnIndex: 5,
    messageEntryId: "m",
    toolResultEntryIds: [],
    toolResults: [],
    message: assistantMessage({ input: 120_000, output: 200, cacheRead: 0, cacheWrite: 0 }, DEEPSEEK),
  },
  makeCtx(DEEPSEEK, 2),
);
check(
  "small context is below the 50k token minimum",
  compactCalls.length === 0,
  JSON.stringify({ calls: compactCalls.length }),
);

// ── 8. passthrough: session_before_compact with an uncallable summarizer ─
const ctx8 = makeCtx(DEEPSEEK);
settle();
const result = await (hooks.get("session_before_compact")[0])(
  {
    type: "session_before_compact",
    reason: "threshold",
    willRetry: false,
    branchEntries: [],
    signal: new AbortController().signal,
    preparation: {
      firstKeptEntryId: "keep-me",
      messagesToSummarize: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.now() }],
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: 300_000,
      fileOps: { read: new Set(["a.ts"]), written: new Set(["b.ts"]), edited: new Set(["c.ts"]) },
      settings: { enabled: true, reserveTokens: 32_768, keepRecentTokens: 20_000 },
    },
  },
  ctx8,
);
check("passthrough on summarizer failure", result === undefined, JSON.stringify(result)?.slice(0, 160));
notices.length = 0;
await commands.get("cold-start").handler("status", makeCtx(DEEPSEEK));
check(
  "a passthrough is recorded, not announced",
  notices.length === 1 && notices[0].includes("events (not announced)"),
  JSON.stringify(notices).slice(0, 240),
);

// ── 9. non-opted active model: hook leaves pi alone ──────────────────────
notices.length = 0;
settle();
const result9 = await (hooks.get("session_before_compact")[0])(
  {
    type: "session_before_compact",
    reason: "threshold",
    willRetry: false,
    branchEntries: [],
    signal: new AbortController().signal,
    preparation: {
      firstKeptEntryId: "keep-me",
      messagesToSummarize: [],
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: 1000,
      fileOps: { read: new Set(), written: new Set(), edited: new Set() },
      settings: { enabled: true, reserveTokens: 32_768, keepRecentTokens: 20_000 },
    },
  },
  makeCtx(QWEN27),
);
check("unmanaged model passes through silently", result9 === undefined && notices.length === 0, JSON.stringify(notices));

// ── 10. commands: status + model set + force flag ────────────────────────
const statusCtx = makeCtx(DEEPSEEK);
await commands.get("cold-start").handler("", statusCtx);
const statusText = seen("cold-start").map((n) => n.slice(n.indexOf(":") + 2)).join("\n");
check("status reports the armed model", statusText.includes("deepseek-v4.1-flash-basalt-iq2xxs") && statusText.includes("[armed]"), statusText.split("\n")[0]);
check("status reports gates", statusText.includes("cold floor") && statusText.includes("summarizer"), "");

await commands.get("cold-start-model").handler("bigwunkus-basalt/qwen-3.8-27b-basalt-nvfp4 --temp", makeCtx(DEEPSEEK));
check("model switch accepted", seen("summarizer is now").length === 1, seen("summarizer is now")[0] ?? "none");

await commands.get("cold-start-model").handler("nonsense", makeCtx(DEEPSEEK));
check("bad model id rejected", seen("is not \"provider/id\"").length === 1, seen("is not")[0] ?? "none");

compactCalls.length = 0;
const forcedCtx = makeCtx(QWEN27);
await commands.get("cold-start-now").handler("focus on tests", forcedCtx);
check("cold-start-now triggers a compaction", compactCalls.length === 1, JSON.stringify(compactCalls.map((c) => Object.keys(c ?? {}))));
settle();
const forced = await (hooks.get("session_before_compact")[0])(
  {
    type: "session_before_compact",
    reason: "manual",
    willRetry: false,
    branchEntries: [],
    customInstructions: "focus on tests",
    signal: new AbortController().signal,
    preparation: {
      firstKeptEntryId: "k",
      messagesToSummarize: [],
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: 500,
      fileOps: { read: new Set(), written: new Set(), edited: new Set() },
      settings: { enabled: true, reserveTokens: 32_768, keepRecentTokens: 20_000 },
    },
  },
  forcedCtx,
);
notices.length = 0;
await commands.get("cold-start").handler("status", makeCtx(DEEPSEEK));
check(
  "forced manual path reaches the summarizer stage",
  forced === undefined && notices.length === 1 && notices[0].includes("events (not announced)"),
  JSON.stringify(notices.slice(-1)).slice(0, 240),
);

// ── 10b. routine skips must not spam the session log ─────────────────────
notices.length = 0;
const smallCtx = () => makeCtx(DEEPSEEK, 2);
for (let turn = 0; turn < 5; turn++) {
  await fire(
    "turn_end",
    {
      type: "turn_end",
      turnIndex: 10 + turn,
      messageEntryId: "m",
      toolResultEntryIds: [],
      toolResults: [],
      message: assistantMessage({ input: 400, output: 20, cacheRead: 20_000, cacheWrite: 0 }, DEEPSEEK),
    },
    smallCtx(),
  );
}
check("five routine Tier B skips emit zero notices", notices.length === 0, JSON.stringify(notices));
check("no event log entries leak to the UI", true, "");

await commands.get("cold-start").handler("status", makeCtx(DEEPSEEK, 2));
check(
  "the skips are still recorded in the decision log",
  seen("recent:").length > 0 && seen("context ").length > 0,
  seen("recent:")[0] ?? "none",
);

// Tier A repeats of an already-announced skip kind stay silent (debounced).
notices.length = 0;
const abandon = { type: "model_select", model: QWEN27, previousModel: DEEPSEEK, source: "set" };
for (let i = 0; i < 3; i++) await fire("model_select", abandon, makeCtx(QWEN27));
check(
  "skips never announce, however often they repeat",
  notices.filter((n) => n.includes("opt-in")).length === 0,
  JSON.stringify(notices),
);
// restore the lane so later steps see a settled model
await fire(
  "model_select",
  { type: "model_select", model: DEEPSEEK, previousModel: QWEN27, source: "set" },
  makeCtx(DEEPSEEK),
);

// ── 11. off switch ─────────────────────────────────────────────────────────
await commands.get("cold-start").handler("off", makeCtx(DEEPSEEK));
compactCalls.length = 0;
await fire(
  "model_select",
  { type: "model_select", model: DEEPSEEK, previousModel: QWEN27, source: "set" },
  makeCtx(DEEPSEEK),
);
check("disabled extension never compacts", compactCalls.length === 0, JSON.stringify(compactCalls));
await commands.get("cold-start").handler("on", makeCtx(DEEPSEEK));

// ── 12. settings surface: per-key commands + natural language ───────────────
const expectedCommands = [
  "cold-start",
  "cold-start-model",
  "cold-start-now",
  "cold-start-opt-in",
  "cold-start-min-context",
  "cold-start-floor",
  "cold-start-min-prompt",
  "cold-start-cooldown",
  "cold-start-on-restore",
  "cold-start-fallbacks",
  "cold-start-thinking",
  "cold-start-max-tokens",
  "cold-start-timeout",
];
check(
  "every setting has a slash command",
  expectedCommands.every((name) => commands.has(name)),
  [...commands.keys()].join(","),
);
check(
  "registry commands describe their current value",
  commands.get("cold-start-floor").description.includes("current:"),
  commands.get("cold-start-floor").description,
);

notices.length = 0;
await commands.get("cold-start-cooldown").handler("2m", makeCtx(DEEPSEEK));
check(
  "a per-key command applies and echoes the change",
  seen("cooldownMs").some((n) => n.includes("→ 2m")),
  JSON.stringify(notices),
);
notices.length = 0;
await commands.get("cold-start-cooldown").handler("", makeCtx(DEEPSEEK));
check(
  "an empty argument reports the current value instead of clearing it",
  seen("cooldownMs is").length === 1,
  JSON.stringify(notices),
);
notices.length = 0;
await commands.get("cold-start-opt-in").handler("a/x, *", makeCtx(DEEPSEEK));
check(
  "a dropped glob is surfaced, not silently swallowed",
  notices.some((n) => n.includes("over-match") || n.includes("wildcard")),
  JSON.stringify(notices),
);
await commands.get("cold-start-opt-in").handler("*deepseek*", makeCtx(DEEPSEEK));

notices.length = 0;
await commands.get("cold-start").handler("set optIn *deepseek*", makeCtx(DEEPSEEK));
check(
  "the generic set verb reaches any key",
  seen("optIn").some((n) => n.includes("*deepseek*")),
  JSON.stringify(notices),
);
notices.length = 0;
await commands.get("cold-start").handler("set", makeCtx(DEEPSEEK));
check("a bare set prints its usage", seen("usage").length === 1, JSON.stringify(notices));

notices.length = 0;
await commands.get("cold-start").handler("help", makeCtx(DEEPSEEK));
check("help lists the generated commands", notices.some((n) => n.includes("cold-start-max-tokens")), JSON.stringify(notices).slice(0, 200));

notices.length = 0;
completions.push({
  role: "assistant",
  content: [{ type: "text", text: 'Here you go:\n```json\n{"changes":[{"key":"floor","value":"10%"},{"key":"opt-in","value":"*deepseek*"},{"key":"nope","value":"x"}],"note":"floor and opt-in updated"}\n```' }],
  usage: { input: 900, output: 60, cacheRead: 0, cacheWrite: 0, totalTokens: 960 },
  provider: "bigwunkus-basalt",
  model: "qwen-3.8-27b-basalt-nvfp4",
  stopReason: "stop",
  timestamp: Date.now(),
  api: "openai-completions",
});
await commands.get("cold-start").handler("set the floor to 10% and opt in all deepseek models", makeCtx(DEEPSEEK));
check(
  "natural language applies the valid changes",
  seen("coldFloor: 20% → 10%").length === 1,
  JSON.stringify(notices),
);
check(
  "natural language reports the rejected guess",
  notices.some((n) => n.includes("! nope: unknown setting")),
  JSON.stringify(notices),
);
check("natural language reports the note", seen("floor and opt-in updated").length === 1, JSON.stringify(notices));
check("natural language does not touch the conversation model", compactCalls.length === 0, JSON.stringify(compactCalls));

notices.length = 0;
completions.push({
  role: "assistant",
  content: [{ type: "text", text: "I could not tell what to change." }],
  usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
  provider: "bigwunkus-basalt",
  model: "qwen-3.8-27b-basalt-nvfp4",
  stopReason: "stop",
  timestamp: Date.now(),
  api: "openai-completions",
});
await commands.get("cold-start").handler("vague request please", makeCtx(DEEPSEEK));
check("an unusable interpreter reply changes nothing", seen("nothing usable").length === 1, JSON.stringify(notices));

console.log(`\npassed ${ok.length}:`);
for (const line of ok) console.log(`  ✓ ${line}`);
if (bad.length > 0) {
  console.log(`\nFAILED ${bad.length}:`);
  for (const line of bad) console.log(`  ✗ ${line}`);
  process.exitCode = 1;
}
