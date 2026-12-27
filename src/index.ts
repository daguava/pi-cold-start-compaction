/**
 * pi-cold-start-compaction — Pi Coding Agent extension.
 *
 * Compacts a session on a fast local model exactly when its prompt cache is
 * provably cold. Two triggers:
 *
 *   Tier A  `model_select`   — the conversation switched *into* an opted-in
 *            model. The new lane has zero KV for this prefix, so the prefill is
 *            guaranteed; compacting first converts a full-context prefill into
 *            a ~20k one.
 *
 *   Tier B  `turn_end`       — the finished call reported (via `usage.cacheRead`)
 *            that a large prompt was re-prefilled. The cold turn is already
 *            paid; a later idle compaction keeps the following ones cheap.
 *
 * Automatic triggers only stage intent. Dispatch follows settlement and fresh
 * idle, queue, branch, model, growth and trigger checks; it never aborts a run.
 *
 * `session_before_compact` replaces the summarization call with the configured
 * fast model. Every failure path passes through to pi's built-in compaction:
 * the handler never cancels a compaction and never throws.
 *
 * This is the only file that touches the pi API. Trigger arithmetic lives in
 * ./cold (pure, unit-tested), prompt construction in ./prompt, config in ./config.
 */

import { uuidv7 } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import {
  configPath,
  formatThreshold,
  SETTINGS,
  applySetting,
  applySettings,
  configSnapshot,
  findSetting,
  loadConfig,
  persistConfig,
  qualifyModel,
  settingHelp,
  type ColdStartConfig,
  type Threshold,
} from "./config.js";
import {
  DecisionLog,
  evaluateModelSelect,
  evaluateTurnEnd,
  isOptedInGlob,
  hitOutputCap,
  formatRatio,
  formatTokens,
  qualifyModelRef,
  usageCounts,
  type ModelRef,
  type TriggerEvaluation,
  type UsageCounts,
} from "./cold.js";
import {
  buildConfigInstructionSystemPrompt,
  buildConfigInstructionUserPrompt,
  buildSummarySystemPrompt,
  buildSummaryUserPrompt,
  isUsableSummary,
  parseConfigInstruction,
} from "./prompt.js";

import { evaluateGrowth } from "./growth.js";

const STATUS_KEY = "cold-start";

type PendingIntent = {
  sessionId: string;
  modelKey: string;
  anchorId: string | undefined;
  userId: string | undefined;
  compactionId: string | undefined;
  editId: string | undefined;
} & (
  | { tier: "A"; previousModel: ModelRef | undefined; source: "set" | "cycle" | "restore" }
  | { tier: "B"; messageId: string; usage: UsageCounts; modelChanged: boolean }
);

interface State {
  config: ColdStartConfig;
  warnings: string[];
  sessionOverrides: Partial<ColdStartConfig> | null;
  decisions: DecisionLog;
  lastCompactionAt: number | null;
  inFlight: boolean;
  compactionGeneration: number;
  intent: PendingIntent | null;
  intentGeneration: number;
  lastModelKey: string | undefined;
  lastAssistant: { usage: UsageCounts; modelKey: string | undefined } | undefined;
  latestCtx: ExtensionContext | null;
  /** Set by /cold-start-now, consumed by the next session_before_compact. */
  forceNext: boolean;
  /**
   * What the extension wanted to say. Nothing is pushed at the user unsolicited:
   * this is the record /cold-start status shows, so a failure is discoverable
   * without a notice landing in the session log.
   */
  events: { at: number; text: string; kind: "info" | "warning" | "error" }[];
}

interface AutocompleteItemLike {
  value: string;
  label: string;
  description?: string;
}

export default function (pi: ExtensionAPI): void {
  const boot = loadConfig();
  const state: State = {
    config: boot.config,
    warnings: boot.warnings,
    sessionOverrides: null,
    decisions: new DecisionLog(20),
    lastCompactionAt: null,
    inFlight: false,
    compactionGeneration: 0,
    intent: null,
    intentGeneration: 0,
    lastModelKey: undefined,
    lastAssistant: undefined,
    latestCtx: null,
    forceNext: false,
    events: [],
  };

  /** Effective config: file value overlaid by this session's /cold-start edits. */
  const cfg = (): ColdStartConfig => {
    const base = state.config;
    const over = state.sessionOverrides;
    if (over === null) return base;
    return {
      ...base,
      ...over,
      summarizer: { ...base.summarizer, ...(over.summarizer ?? {}) },
      minContext: { ...(over.minContext ?? base.minContext) },
      coldFloor: { ...(over.coldFloor ?? base.coldFloor) },
    };
  };

  /** Record one implicit finding. Never shown unsolicited; /cold-start status prints it. */
  const logEvent = (text: string, kind: "info" | "warning" | "error" = "info"): void => {
    state.events.push({ at: Date.now(), text, kind });
    if (state.events.length > 12) state.events.shift();
  };

  const say = (ctx: ExtensionContext, text: string, kind: "info" | "warning" | "error" = "info"): void => {
    ctx.ui.notify(text, kind);
  };

  const footer = (ctx: ExtensionContext): void => {
    const config = cfg();
    if (!config.enabled) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    const active = qualifyModelRef(toRef(ctx.model));
    const opted = isOptedInGlob(active, config.optIn);
    const summary = summarizeSummarizer(config.summarizer.model);
    ctx.ui.setStatus(
      STATUS_KEY,
      `❄ cold-start ${opted ? "armed" : "idle"} · ${summary} · floor ${formatThreshold(config.coldFloor)}`,
    );
  };

  const resetRun = (ctx: ExtensionContext): void => {
    state.lastAssistant = undefined;
    state.lastModelKey = qualifyModelRef(toRef(ctx.model));
    state.inFlight = false;
    state.compactionGeneration++;
    invalidateIntent();
    state.lastCompactionAt = null;
  };

  // ── event wiring ────────────────────────────────────────────────────────────

  pi.on("session_start", (_event, ctx) => {
    state.latestCtx = ctx;
    resetRun(ctx);
    footer(ctx);
    for (const warning of state.warnings) logEvent(warning, "warning");
    state.warnings = [];
  });

  pi.on("session_shutdown", () => {
    invalidateIntent();
    state.compactionGeneration++;
    state.inFlight = false;
  });

  pi.on("model_select", (event, ctx) => {
    state.latestCtx = ctx;
    const model = toRef(event.model);
    if (qualifyModelRef(model) !== qualifyModelRef(toRef(ctx.model))) return;
    state.lastModelKey = qualifyModelRef(model);

    const evaluation = evaluateModelSelect({
      config: cfg(),
      model,
      previousModel: toRef(event.previousModel ?? undefined),
      source: event.source,
      contextPercent: contextPercentOf(ctx),
      contextTokens: contextTokensOf(ctx),
      inFlight: state.inFlight,
      sinceLastCompactionMs: elapsed(state.lastCompactionAt),
    });

    const guarded = guardGrowth(ctx, evaluation);
    if (!guarded.shouldCompact) record(guarded, qualifyModelRef(model));
    footer(ctx);
    invalidateIntent();
    if (guarded.shouldCompact) {
      stageIntent(ctx, { tier: "A", previousModel: toRef(event.previousModel ?? undefined), source: event.source });
      if (ctx.isIdle()) scheduleIntent(ctx);
    } else {
      note(ctx, guarded);
    }
  });

  pi.on("turn_end", (event, ctx) => {
    state.latestCtx = ctx;
    const message = event.message as AgentMessage;
    if (message.role !== "assistant") return;
    const assistant = message as AssistantMessage;
    const modelKey = qualifyModelRef(
      assistant.provider !== undefined
        ? { provider: String(assistant.provider), id: assistant.model }
        : undefined,
    );

    state.lastAssistant = { usage: usageCounts(assistant.usage), modelKey };
    if (modelKey !== qualifyModelRef(toRef(ctx.model))) {
      invalidateIntent();
      return;
    }

    const evaluation = evaluateTurnEnd({
      config: cfg(),
      model: toRef(ctx.model),
      usage: assistant.usage,
      contextPercent: contextPercentOf(ctx),
      contextTokens: contextTokensOf(ctx),
      inFlight: state.inFlight,
      sinceLastCompactionMs: elapsed(state.lastCompactionAt),
      modelChangedSinceLastMessage:
        state.lastModelKey !== undefined && modelKey !== undefined && state.lastModelKey !== modelKey,
    });

    const guarded = guardGrowth(ctx, evaluation, event.messageEntryId);
    if (!guarded.shouldCompact) record(guarded, qualifyModelRef(toRef(ctx.model)));
    footer(ctx);
    // The newest turn supersedes prior cache evidence, even when warm or invalid.
    invalidateIntent();
    if (guarded.shouldCompact) {
      stageIntent(ctx, { tier: "B", messageId: event.messageEntryId, usage: usageCounts(assistant.usage),
        modelChanged: state.lastModelKey !== undefined && modelKey !== undefined && state.lastModelKey !== modelKey });
    } else note(ctx, guarded);
  });

  pi.on("agent_settled", (event, ctx) => {
    state.latestCtx = ctx;
    if (event.aborted) invalidateIntent();
    else scheduleIntent(ctx);
  });

  pi.on("input", () => { invalidateIntent(); });
  pi.on("before_agent_start", () => { invalidateIntent(); });
  pi.on("agent_start", () => { invalidateIntent(); });
  pi.on("session_before_switch", () => { invalidateIntent(); });
  pi.on("session_before_fork", () => { invalidateIntent(); });
  pi.on("session_before_tree", () => { invalidateIntent(); });
  pi.on("session_tree", () => { invalidateIntent(); });

  pi.on("session_compact", (event, ctx) => {
    invalidateIntent();
    state.compactionGeneration++;
    state.inFlight = false;
    state.lastCompactionAt = Date.now();
    if (event.fromExtension) {
      note(ctx, undefined, `compaction completed on ${summarizeSummarizer(cfg().summarizer.model)}`);
    }
    footer(ctx);
  });

  pi.on("session_compact_failed", (event, ctx) => {
    invalidateIntent();
    state.compactionGeneration++;
    state.inFlight = false;
    if (event.fromExtension) {
      const why = event.aborted ? "aborted" : (event.errorMessage ?? "unknown error");
      note(ctx, undefined, `fast compaction ${why}; pi's built-in compaction is handling it`);
    }
    footer(ctx);
  });

  // ── the fast summarizer ─────────────────────────────────────────────────────

  pi.on("session_before_compact", async (event, ctx) => {
    invalidateIntent();
    state.latestCtx = ctx;
    const preparation = event.preparation;
    // One-shot force from /cold-start-now. Kept in this extension's own state: the
    // command and the hook share one closure, so nothing has to be stashed on pi's
    // context objects.
    const forced = state.forceNext;
    state.forceNext = false;

    const config = cfg();
    // Our own trigger already has a compaction in flight: do not stack a second
    // summarization on top of it. A user's manual /compact is not "in flight"
    // from our side, so it still gets the fast summarizer.
    if (state.inFlight && (event.reason === "threshold" || event.reason === "overflow")) {
      note(ctx, undefined, "a compaction is already running; using pi's built-in summarizer");
      return undefined;
    }

    if (!forced && !config.enabled) return undefined;
    if (!forced && !isOptedInContext(ctx, config)) {
      return undefined; // the active model is not managed: leave pi's behaviour alone
    }

    const candidates = summarizerChain(ctx, config);
    const chain = [config.summarizer.model, ...config.summarizer.fallbacks].map((id) => id.toLowerCase());
    if (candidates.length === 0) {
      note(
        ctx,
        undefined,
        `no summarizer resolves (${chain.join(", ")}) — falling back to pi's built-in compaction`,
        "warning",
      );
      return undefined;
    }

    const allMessages = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
    const conversationText = serializeConversation(convertToLlm(allMessages));
    const reserve = config.summarizer.maxTokens ?? 16_384;
    const budget = preparation.tokensBefore + reserve + 4096;

    for (const candidate of candidates) {
      if (event.signal.aborted) return undefined;
      const label = `${candidate.provider}/${candidate.id}`;

      if (candidate.contextWindow < budget) {
        note(
          ctx,
          undefined,
          `${label} window ${formatTokens(candidate.contextWindow)} cannot hold ${formatTokens(budget)} tokens of summary input; trying the next summarizer`,
          "warning",
        );
        continue;
      }

      state.inFlight = true;
      const started = Date.now();
      note(
        ctx,
        undefined,
        `cold-start compaction: summarizing ${formatTokens(preparation.tokensBefore)} tokens on ${label}…`,
      );

      const timeout = withTimeout(event.signal, config.summarizer.timeoutMs);
      const requestContext = {
        systemPrompt: buildSummarySystemPrompt({
          previousSummary: preparation.previousSummary,
          customInstructions: event.customInstructions,
        }),
        messages: [
          {
            role: "user" as const,
            content: [
              {
                type: "text" as const,
                text: buildSummaryUserPrompt({
                  conversationPlaceholder: conversationText,
                  previousSummary: preparation.previousSummary,
                  customInstructions: event.customInstructions,
                }),
              },
            ],
            timestamp: Date.now(),
          },
        ],
      };
      try {
        // No output cap by default: pi's own compaction passes no maxTokens either,
        // so the summarizer model's output limit applies. A cap is opt-in, and
        // without one an 8k cut-off cannot sever the tail sections.
        const completionOptions: Record<string, unknown> = {
          signal: mergeAbortSignals(event.signal, timeout.signal),
          cacheRetention: "none",
          sessionId: uuidv7(),
        };
        if (config.summarizer.maxTokens !== null) completionOptions.maxTokens = config.summarizer.maxTokens;
        const reasoning = config.summarizer.thinkingLevel ?? ctx.thinkingLevel ?? "off";
        if (candidate.reasoning && reasoning !== "off") completionOptions.reasoning = reasoning as never;

        const response = await ctx.modelRegistry.complete(
          candidate,
          requestContext,
          completionOptions as never,
        );

        if (hitOutputCap(response, config.summarizer.maxTokens ?? candidate.maxTokens, event.signal)) {
          note(
            ctx,
            undefined,
            `${label} stopped at the model's output limit; the summary tail may be cut`,
            "warning",
          );
        }

        const summary = textOf(response);
        if (!isUsableSummary(summary)) {
          note(
            ctx,
            undefined,
            event.signal.aborted
              ? `${label} produced no summary before the abort; deferring to pi's built-in compaction`
              : `${label} returned an empty summary; trying the next summarizer`,
            "warning",
          );
          if (event.signal.aborted) return undefined;
          continue;
        }

        state.lastCompactionAt = Date.now();
        state.decisions.push({
          at: Date.now(),
          tier: "A",
          action: "compact",
          detail: `summarized ${formatTokens(preparation.tokensBefore)} tokens on ${label} in ${Math.round((Date.now() - started) / 100) / 10}s`,
          contextPercent: contextPercentOf(ctx),
          model: label,
        });
        return {
          compaction: {
            summary,
            firstKeptEntryId: preparation.firstKeptEntryId,
            tokensBefore: preparation.tokensBefore,
            usage: response.usage,
            details: detailsFromFileOps(preparation.fileOps),
          },
        };
      } catch (error) {
        if (event.signal.aborted) return undefined;
        const message = error instanceof Error ? error.message : String(error);
        note(ctx, undefined, `${label} failed: ${message}`, "error");
      } finally {
        timeout.cleanup();
      }
    }

    return undefined; // passthrough: pi's built-in compaction takes over
  });

  // ── commands ────────────────────────────────────────────────────────────────

  pi.registerCommand("cold-start", {
    description: "Cold-start compaction: status | on | off | forget | help, or plain English to change settings",
    getArgumentCompletions: (prefix: string) => complete(["status", "on", "off", "forget", "help"], prefix),
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      state.latestCtx = ctx;
      const verb = args.trim().toLowerCase();
      if (verb === "on" || verb === "off") {
        const on = verb === "on";
        const result = persist({ enabled: on });
        state.config.enabled = on;
        state.sessionOverrides = null;
        footer(ctx);
        say(
          ctx,
          `cold-start: ${on ? "enabled" : "disabled"}${result.ok ? ` (saved to ${result.path})` : ` — save failed: ${result.error}`}`,
          result.ok ? "info" : "warning",
        );
        return;
      }
      if (verb === "forget") {
        state.decisions.clear();
        say(ctx, "cold-start: decision log cleared");
        return;
      }
      if (verb === "help") {
        const config = cfg();
        say(
          ctx,
          [
            "cold-start: settings (each also has its own command; add --temp for this session only)",
            ...settingHelp(config),
            `/cold-start set <key> <value>`,
            "cold-start: anything else is read as an instruction, e.g. /cold-start floor 10% and opt in all deepseek models",
          ].join("\n"),
        );
        return;
      }
      if (verb === "set" || verb.startsWith("set ")) {
        const temp = /(^|\s)--temp(\s|$)/.test(args);
        const rest = args.replace(/(^|\s)--temp(\s|$)/g, " ").trim().replace(/^set\s*/i, "").trim();
        const split = /^(\S+)\s+([\s\S]+)$/.exec(rest);
        if (split === null) {
          say(ctx, "cold-start: usage — /cold-start set <key> <value> [--temp] (see /cold-start help)", "warning");
          return;
        }
        // "set the floor to 10%" is a sentence, not the verb: only claim the
        // request when the next word really is a setting name.
        if (findSetting(split[1] ?? "") !== undefined) {
          editSetting(ctx, split[1] ?? "", split[2] ?? "", temp);
          return;
        }
      }
      if (verb !== "" && verb !== "status") {
        // Plain English: one throwaway inference translates it into registry edits.
        const temp = /(^|\s)--temp(\s|$)/.test(args);
        await runInstruction(ctx, args.replace(/(^|\s)--temp(\s|$)/g, " ").trim(), temp);
        return;
      }
      say(ctx, statusReport(ctx, state, cfg()));
    },
  });

  pi.registerCommand("cold-start-model", {
    description: "Set the summarizer model: /cold-start-model <provider/id> [--temp]",
    getArgumentCompletions: (prefix: string) => modelCompletions(ctxOf(state), prefix, cfg()),
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      state.latestCtx = ctx;
      const temp = /(^|\s)--temp(\s|$)/.test(args);
      const id = args.replace(/(^|\s)--temp(\s|$)/g, " ").trim().toLowerCase();
      const config = cfg();

      if (id === "") {
        const available = ctx.modelRegistry
          .getAvailable()
          .map((model) => `${qualifyModel(model) ?? model.id} (window ${formatTokens(model.contextWindow)})`)
          .sort();
        say(
          ctx,
          [`current summarizer: ${config.summarizer.model}`, ...available].join("\n"),
        );
        return;
      }

      const split = id.split("/");
      if (split.length !== 2 || split[0] === "" || split[1] === "") {
        say(ctx, `cold-start-model: "${id}" is not "provider/id"`, "warning");
        return;
      }
      const found = ctx.modelRegistry.find(split[0] as string, split[1] as string);
      if (found === undefined) {
        say(ctx, `cold-start-model: "${id}" is not a model pi can resolve`, "warning");
        return;
      }
      const usage = ctx.getContextUsage();
      const window = found.contextWindow;
      const fits = usage?.tokens === undefined || usage.tokens === null || usage.tokens === 0
        ? true
        : window >= usage.tokens + (config.summarizer.maxTokens ?? 16_384) + 4096;

      const next = { ...config.summarizer, model: id };
      if (temp) {
        state.sessionOverrides = { ...state.sessionOverrides, summarizer: next };
      } else {
        const result = persist({ summarizer: next });
        state.config.summarizer = next;
        if (!result.ok) say(ctx, `cold-start-model: save failed — ${result.error}`, "warning");
      }
      footer(ctx);
      say(
        ctx,
        [
          `cold-start: summarizer is now ${id} (window ${formatTokens(window)})${temp ? " [this session only]" : ""}`,
          fits ? undefined : `warning: its window is small for this session's ${formatTokens(usage?.tokens ?? 0)} tokens; a larger one will be skipped in favour of the next fallback`,
        ]
          .filter((line): line is string => line !== undefined)
          .join("\n"),
      );
    },
  });

  // One command per setting, generated from the same registry the config file and
  // the natural-language path use. /cold-start-model and /cold-start on|off keep
  // their richer, purpose-built handlers.
  for (const spec of SETTINGS) {
    if (spec.key === "summarizer.model" || spec.key === "enabled") continue;
    pi.registerCommand(`cold-start-${spec.command}`, {
      description: `${spec.help} (current: ${spec.format(state.config)})`,
      handler: async (args: string, ctx: ExtensionCommandContext) => {
        state.latestCtx = ctx;
        const temp = /(^|\s)--temp(\s|$)/.test(args);
        const value = args.replace(/(^|\s)--temp(\s|$)/g, " ").trim();
        if (value === "") {
          say(
            ctx,
            [
              `cold-start: ${spec.key} is ${spec.format(cfg())}`,
              `  ${spec.help}`,
              `  usage: /cold-start-${spec.command} <value> [--temp]`,
            ].join("\n"),
          );
          return;
        }
        editSetting(ctx, spec.key, value, temp);
      },
    });
  }

  pi.registerCommand("cold-start-now", {
    description: "Force a fast compaction now (bypasses opt-in and gates)",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      invalidateIntent();
      state.latestCtx = ctx;
      const focus = args.trim();
      state.forceNext = true;
      state.decisions.push({
        at: Date.now(),
        tier: "A",
        action: "compact",
        detail: "manual /cold-start-now",
        contextPercent: contextPercentOf(ctx),
        model: qualifyModelRef(toRef(ctx.model)),
      });
      const options: Parameters<ExtensionCommandContext["compact"]>[0] = {
        onError: (error: Error) => {
          state.inFlight = false;
          say(ctx, `cold-start: manual compaction failed — ${error.message}`, "error");
        },
      };
      if (focus !== "") options.customInstructions = focus;
      ctx.compact(options);
    },
  });

  // ── helpers ─────────────────────────────────────────────────────────────────

  /**
   * Apply one setting through the shared registry: the same grammar, clamps and
   * warnings the config file and the natural-language path use, so three surfaces
   * can never disagree about what a value means.
   */
  function editSetting(
    ctx: ExtensionCommandContext,
    name: string,
    raw: string,
    temp: boolean,
  ): void {
    const result = applySetting(state.config, name, raw);
    if (!result.ok) {
      say(ctx, `cold-start: ${result.error}`, "warning");
      return;
    }
    const saved = temp ? { ok: true as const, path: "(session only)" } : persistConfig(result.config);
    if (saved.ok && !temp) state.config = result.config;
    state.sessionOverrides = temp ? result.config : null;
    footer(ctx);
    const notes = result.warnings.length > 0 ? `\n  ${result.warnings.join("\n  ")}` : "";
    say(
      ctx,
      `cold-start: ${result.change.key} ${result.change.before} → ${result.change.after}${temp ? " (this session only)" : ""}${notes}${saved.ok ? "" : `\n  save failed: ${saved.error}`}`,
      saved.ok && result.warnings.length === 0 ? "info" : "warning",
    );
  }

  /** `/cold-start <free text>` — one throwaway inference on the summarizer lane. */
  async function runInstruction(ctx: ExtensionCommandContext, text: string, temp: boolean): Promise<void> {
    const config = cfg();
    const split = config.summarizer.model.split("/");
    const model =
      split.length === 2 ? ctx.modelRegistry.find(split[0] ?? "", split[1] ?? "") : undefined;
    if (model === undefined) {
      say(
        ctx,
        `cold-start: the interpreter runs on the summarizer model, which does not resolve (${config.summarizer.model})`,
        "warning",
      );
      return;
    }
    const response = await ctx.modelRegistry.complete(
      model,
      {
        systemPrompt: buildConfigInstructionSystemPrompt(settingHelp(config)),
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: buildConfigInstructionUserPrompt(text, configSnapshot(config)) }],
            timestamp: Date.now(),
          },
        ],
      },
      { cacheRetention: "none", sessionId: uuidv7(), reasoning: "off" } as never,
    );
    const instruction = parseConfigInstruction(textOf(response));
    if (instruction === undefined) {
      say(ctx, "cold-start: the interpreter returned nothing usable; no settings changed", "warning");
      return;
    }
    if (instruction.changes.length === 0) {
      say(ctx, `cold-start: nothing changed${instruction.note === undefined ? "" : ` — ${instruction.note}`}`);
      return;
    }
    const batch = applySettings(state.config, instruction.changes);
    const applied = batch.applied.filter((change) => change.before !== change.after);
    if (batch.applied.length > 0) {
      const saved = temp ? { ok: true as const } : persistConfig(batch.config);
      if (saved.ok) state.config = batch.config;
      state.sessionOverrides = temp ? batch.config : null;
      if (!saved.ok) batch.errors.push(`save failed: ${saved.error}`);
        footer(ctx);
    }
    const lines = [
      applied.length === 0 && batch.applied.length > 0
        ? "cold-start: already at the requested values"
        : `cold-start: ${applied.length} setting${applied.length === 1 ? "" : "s"} changed${temp ? " (this session only)" : ""}`,
      ...applied.map((change) => `  ${change.key}: ${change.before} → ${change.after}`),
      ...(instruction.note === undefined ? [] : [`  ${instruction.note}`]),
      ...batch.errors.map((error) => `  ! ${error}`),
    ];
    say(ctx, lines.join("\n"), batch.errors.length === 0 ? "info" : "warning");
  }

  function persist(override: Partial<ColdStartConfig>): ReturnType<typeof persistConfig> {
    return persistConfig({ ...state.config, ...override });
  }

  function record(evaluation: TriggerEvaluation, model: string | undefined): void {
    state.decisions.push({
      at: Date.now(),
      tier: evaluation.tier,
      action: evaluation.shouldCompact ? "compact" : "skip",
      detail: evaluation.shouldCompact
        ? (evaluation.reason ?? "triggered")
        : (evaluation.skip?.detail ?? "skipped"),
      hitRatio: evaluation.hitRatio,
      promptTokens: evaluation.promptTokens,
      contextPercent: evaluation.contextPercent,
      model,
    });
  }

  /**
   * Record an explanation. Skips are already in the decision log; this captures the
   * free-text ones (a failed summary, a fallback, a save failure) for /cold-start
   * status. Nothing here reaches the session log on its own.
   */
  function note(
    _ctx: ExtensionContext,
    evaluation: TriggerEvaluation | undefined,
    text?: string,
    kind: "info" | "warning" | "error" = "info",
  ): void {
    const body = text ?? evaluation?.skip?.detail;
    if (body === undefined || evaluation !== undefined) return;
    logEvent(body, kind);
  }

  function invalidateIntent(): void {
    state.intent = null;
    state.intentGeneration++;
  }

  function stageIntent(ctx: ExtensionContext, data:
    | { tier: "A"; previousModel: ModelRef | undefined; source: "set" | "cycle" | "restore" }
    | { tier: "B"; messageId: string; usage: UsageCounts; modelChanged: boolean }): void {
    try {
      const branch = ctx.sessionManager.getBranch();
      const modelKey = qualifyModelRef(toRef(ctx.model));
      if (modelKey === undefined) return;
      state.intent = {
        ...data, modelKey, sessionId: ctx.sessionManager.getSessionId(),
        anchorId: branch.at(-1)?.id,
        userId: [...branch].reverse().find((e) => e.type === "message" && e.message.role === "user")?.id,
        compactionId: [...branch].reverse().find((e) => e.type === "compaction")?.id,
        editId: [...branch].reverse().find((e) => e.type === "context_edit")?.id,
      };
    } catch {
      invalidateIntent();
    }
  }

  function scheduleIntent(ctx: ExtensionContext): void {
    if (state.intent === null) return;
    const generation = state.intentGeneration;
    setImmediate(() => {
      if (generation !== state.intentGeneration || state.intent === null) return;
      const intent = state.intent;
      invalidateIntent();
      try {
        // No await between the final checks and ctx.compact(): Pi's compact()
        // enters abort() synchronously, before another JS task can start a run.
        if (!ctx.isIdle() || ctx.hasPendingMessages() || state.inFlight) return;
        if (ctx.sessionManager.getSessionId() !== intent.sessionId ||
            qualifyModelRef(toRef(ctx.model)) !== intent.modelKey) return;
        const branch = ctx.sessionManager.getBranch();
        if (intent.anchorId !== undefined && !branch.some((e) => e.id === intent.anchorId)) return;
        if ([...branch].reverse().find((e) => e.type === "compaction")?.id !== intent.compactionId) return;
        if ([...branch].reverse().find((e) => e.type === "context_edit")?.id !== intent.editId) return;
        if ([...branch].reverse().find((e) => e.type === "message" && e.message.role === "user")?.id !== intent.userId) return;
        const common = { config: cfg(), model: toRef(ctx.model), contextPercent: contextPercentOf(ctx),
          contextTokens: contextTokensOf(ctx), inFlight: state.inFlight, sinceLastCompactionMs: elapsed(state.lastCompactionAt) };
        const evaluation = intent.tier === "A"
          ? evaluateModelSelect({ ...common, previousModel: intent.previousModel, source: intent.source })
          : evaluateTurnEnd({ ...common, usage: intent.usage, modelChangedSinceLastMessage: intent.modelChanged });
        const guarded = guardGrowth(ctx, evaluation, intent.tier === "B" ? intent.messageId : undefined);
        if (!guarded.shouldCompact || !ctx.isIdle() || ctx.hasPendingMessages()) return;
        record(guarded, intent.modelKey);
        fireCompaction(ctx, guarded);
      } catch {
        // A disposed context or unavailable branch is not safe to compact.
      }
    });
  }

  function guardGrowth(ctx: ExtensionContext, evaluation: TriggerEvaluation, eventEntryId?: string): TriggerEvaluation {
    if (!evaluation.shouldCompact) return evaluation;
    try {
      const result = evaluateGrowth(ctx.sessionManager.getBranch(), ctx.getContextUsage()?.tokens ?? null, eventEntryId);
      if (result.allowed) return evaluation;
      return { ...evaluation, shouldCompact: false, skip: { kind: "growth", detail: result.detail } };
    } catch {
      return { ...evaluation, shouldCompact: false, skip: { kind: "growth", detail: "branch or context unavailable" } };
    }
  }

  function fireCompaction(ctx: ExtensionContext, evaluation: TriggerEvaluation): void {
    state.inFlight = true;
    const generation = ++state.compactionGeneration;
    // The reason is recorded, not announced: pi's own compaction line is the
    // visible signal, and the footer plus /cold-start status carry the detail.
    logEvent(`tier ${evaluation.tier}: ${evaluation.reason ?? "triggered"}`);
    try {
      ctx.compact({
        onComplete: () => {
          if (generation === state.compactionGeneration) state.inFlight = false;
        },
        onError: (error: Error) => {
          if (generation !== state.compactionGeneration) return;
          state.inFlight = false;
          logEvent(`compaction failed — ${error.message}`, "error");
        },
      });
    } catch (error) {
      if (generation === state.compactionGeneration) state.inFlight = false;
      logEvent(`compaction dispatch failed — ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  }

  function summarizeSummarizer(id: string): string {
    const parts = id.split("/");
    return parts.length === 2 ? `${parts[0]!.slice(0, 5)}/${parts[1]}` : id;
  }

  function ctxOf(s: State): ExtensionContext | undefined {
    return s.latestCtx ?? undefined;
  }
}

// ── pure helpers (module scope: shared by commands and handlers) ────────────

function toRef(model: { provider?: string; id?: string } | undefined): ModelRef | undefined {
  if (model === undefined || model.id === undefined) return undefined;
  return { provider: String(model.provider ?? "unknown"), id: model.id };
}

function contextPercentOf(ctx: ExtensionContext): number | null {
  const usage = ctx.getContextUsage();
  if (usage === undefined || usage.percent === null) return null;
  return usage.percent;
}

/**
 * Absolute context tokens, required by a token-form minContext. Prefers Pi's own
 * count and derives it from the window when only a percentage is available.
 */
function contextTokensOf(ctx: ExtensionContext): number | null {
  const usage = ctx.getContextUsage();
  if (usage === undefined) return null;
  if (usage.tokens !== null && usage.tokens > 0) return usage.tokens;
  if (usage.percent === null || usage.contextWindow <= 0) return null;
  return Math.round((usage.percent / 100) * usage.contextWindow);
}

function elapsed(since: number | null): number | null {
  return since === null ? null : Date.now() - since;
}

function isOptedInContext(ctx: ExtensionContext, config: ColdStartConfig): boolean {
  return isOptedInGlob(qualifyModelRef(toRef(ctx.model)), config.optIn);
}

function summarizerChain(ctx: ExtensionContext, config: ColdStartConfig): Model<Api>[] {
  const out: Model<Api>[] = [];
  for (const id of [config.summarizer.model, ...config.summarizer.fallbacks]) {
    const found = resolveModel(ctx, id);
    if (found !== undefined && !out.some((m) => m.provider === found.provider && m.id === found.id)) {
      out.push(found);
    }
  }
  return out;
}

function resolveModel(ctx: ExtensionContext, id: string): Model<Api> | undefined {
  const parts = id.toLowerCase().split("/");
  if (parts.length !== 2 || parts[0] === "" || parts[1] === "") return undefined;
  return ctx.modelRegistry.find(parts[0] as string, parts[1] as string);
}

function detailsFromFileOps(fileOps: {
  read: Set<string>;
  written: Set<string>;
  edited: Set<string>;
}): { readFiles: string[]; modifiedFiles: string[] } {
  const modified = new Set<string>([...fileOps.written, ...fileOps.edited]);
  return {
    readFiles: [...fileOps.read].sort(),
    modifiedFiles: [...modified].sort(),
  };
}

function textOf(response: AssistantMessage): string | undefined {
  const text = response.content
    .filter((block: { type: string }): block is { type: "text"; text: string } => block.type === "text")
    .map((block: { type: "text"; text: string }) => block.text)
    .join("\n");
  return text.trim() === "" ? undefined : text;
}

/** Structural union of two abort signals: aborts when either source aborts. */
function mergeAbortSignals(a: AbortSignal, b: AbortSignal): AbortSignal {
  const controller = new AbortController();
  if (a.aborted || b.aborted) controller.abort();
  a.addEventListener("abort", () => controller.abort(), { once: true });
  b.addEventListener("abort", () => controller.abort(), { once: true });
  return controller.signal;
}

/** Abort on the incoming signal or on the timeout, with listener cleanup. */
function withTimeout(source: AbortSignal, ms: number): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  if (source.aborted) controller.abort();
  else source.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), ms);
  if (typeof timer === "object" && timer !== null && "unref" in timer) timer.unref();
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      source.removeEventListener("abort", onAbort);
    },
  };
}

function complete(values: readonly string[], prefix: string): AutocompleteItemLike[] {
  const p = prefix.trim().toLowerCase();
  return values
    .filter((value) => p === "" || value.startsWith(p))
    .map((value) => ({ value, label: value }));
}

function modelCompletions(
  ctx: ExtensionContext | undefined,
  prefix: string,
  config: ColdStartConfig,
): AutocompleteItemLike[] {
  if (ctx === undefined) return [];
  const p = prefix.trim().toLowerCase();
  return ctx.modelRegistry
    .getAvailable()
    .map((model) => qualifyModel(model) ?? model.id)
    .filter((id) => p === "" || id.includes(p))
    .map((id) => ({
      value: id,
      label: id,
      ...(id === config.summarizer.model ? { description: "current summarizer" } : {}),
    }));
}

function statusReport(ctx: ExtensionContext, state: State, config: ColdStartConfig): string {
  const usage = ctx.getContextUsage();
  const active = qualifyModelRef(toRef(ctx.model));
  const armed = isOptedInGlob(active, config.optIn);
  const last = state.decisions.latest(5);
  const lines: string[] = [
    `cold-start ${config.enabled ? "enabled" : "DISABLED"} · ${active ?? "no model"} ${armed ? "[armed]" : "[not opted in]"}`,
    `tier A (model swap in): ${armed ? "armed" : "idle"}   tier B (measured cache miss)`,
    `opt-in patterns: ${config.optIn.length === 0 ? "(none)" : config.optIn.join(", ")}`,
    `min context ${formatThreshold(config.minContext)} · cold floor ${formatThreshold(config.coldFloor)} · noise floor ${formatTokens(config.minPromptTokens)} · cooldown ${Math.round(config.cooldownMs / 1000)}s · onRestore ${config.onRestore ? "yes" : "no"}`,
    `summarizer ${config.summarizer.model} (thinking ${config.summarizer.thinkingLevel ?? "session"}, max ${config.summarizer.maxTokens === null ? "model default" : `${formatTokens(config.summarizer.maxTokens)} tokens`})${config.summarizer.fallbacks.length > 0 ? ` · fallbacks ${config.summarizer.fallbacks.join(", ")}` : ""}`,
    `config ${configPath()}`,
    `context ${usage === undefined || usage.percent === null ? "unknown" : `${usage.percent.toFixed(1)}% of ${formatTokens(usage.contextWindow)}`}`,
    `last turn: ${state.lastAssistant === undefined ? "none observed" : `cache hit ${formatRatio(ratioOf(state.lastAssistant.usage))} of ${formatTokens(promptTokensOfLocal(state.lastAssistant.usage))} prompt tokens`}`,
    `decisions: ${state.decisions.countByAction("compact")} compaction(s), ${state.decisions.countByAction("skip")} skip(s) in the log`,
  ];
  if (state.events.length > 0) {
    lines.push("events (not announced):");
    for (const event of state.events.slice(-4)) {
      const kind = event.kind === "info" ? "" : ` [${event.kind}]`;
      lines.push(`  ${formatClockTime(event.at)} ${event.text}${kind}`);
    }
  }
  if (last.length > 0) {
    lines.push("recent:");
    for (const entry of last) {
      const clock = formatClockTime(entry.at);
      const ratio = entry.hitRatio === undefined ? "" : ` hit ${formatRatio(entry.hitRatio)}`;
      lines.push(
        `  ${clock} tier ${entry.tier} ${entry.action === "compact" ? "▶ compact" : "· skip"}${ratio} — ${entry.detail}`,
      );
    }
  }
  return lines.join("\n");
}

function formatClockTime(at: number): string {
  const d = new Date(at);
  const pad = (n: number): string => (n < 10 ? `0${n}` : String(n));
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function ratioOf(usage: UsageCounts): number | undefined {
  const prompt = promptTokensOfLocal(usage);
  return prompt > 0 ? Math.min(1, usage.cacheRead / prompt) : undefined;
}

function promptTokensOfLocal(usage: UsageCounts): number {
  return usage.cacheRead + usage.input + usage.cacheWrite;
}

function thresholdMeets(threshold: Threshold, tokens: number): boolean {
  return "tokens" in threshold ? tokens >= threshold.tokens : true;
}

// Referenced by the token-denominated minimum-context path; kept adjacent to the
// gate helpers so both threshold forms stay in one place.
void thresholdMeets;
