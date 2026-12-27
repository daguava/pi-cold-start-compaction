import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextImmediate } from "node:timers/promises";
import { createAssistantMessageEventStream, InMemoryCredentialStore, type AssistantMessage, type Model, type Api } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import extension from "../src/index.js";

const model: Model<Api> = {
  id: "deepseek-test", name: "Fake DeepSeek", api: "anthropic-messages", provider: "anthropic",
  baseUrl: "https://example.invalid", reasoning: false, input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1_000_000, maxTokens: 8192,
};
const usage = { input: 50_000, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 50_010,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const assistant = (tool: boolean): AssistantMessage => ({
  role: "assistant", api: model.api, provider: model.provider, model: model.id, usage,
  content: tool ? [{ type: "toolCall", id: "call-1", name: "sentinel", arguments: {} }] : [{ type: "text", text: "final answer" }],
  stopReason: tool ? "toolUse" : "stop", timestamp: Date.now(),
});

test("cold tool turns do not compact until the real agent has settled", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cold-agent-sdk-"));
  const saved = { ...process.env };
  let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  try {
    process.env.PI_COLD_START_CONFIG = join(dir, "missing-config.json");
    process.env.PI_COLD_START_OPT_IN = "*deepseek*";
    process.env.PI_COLD_START_MIN_CONTEXT_TOKENS = "512";
    process.env.PI_COLD_START_MIN_PROMPT_TOKENS = "512";
    process.env.PI_COLD_START_COOLDOWN_MS = "0";
    const settings = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 1024, reserveTokens: 32768 } });
    const manager = SessionManager.inMemory(dir);
    // Enough actual history for the SDK's real prepareCompaction, not just fake usage.
    for (let i = 0; i < 10; i++) {
      manager.appendMessage({ role: "user", content: [{ type: "text", text: `history-${i}: ${"old context ".repeat(900)}` }], timestamp: Date.now() });
      manager.appendMessage(assistant(false));
    }
    const events: string[] = [];
    const errors: string[] = [];
    const loader = new DefaultResourceLoader({
      cwd: dir, agentDir: dir, settingsManager: settings, noExtensions: true, noSkills: true,
      noPromptTemplates: true, noThemes: true, agentsFilesOverride: () => ({ agentsFiles: [] }),
      extensionFactories: [extension, (pi) => {
        pi.on("turn_end", (_event, ctx) => { events.push(`turn_end:${ctx.isIdle()}`); });
        pi.on("agent_end", (_event, ctx) => { events.push(`agent_end:${ctx.isIdle()}`); });
        pi.on("agent_settled", (event, ctx) => { events.push(`agent_settled:${ctx.isIdle()}:${event.aborted}`); });
        pi.on("session_before_compact", (event, ctx) => {
          events.push(`before_compact:${ctx.isIdle()}`);
          return { compaction: { summary: "test summary", firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore } };
        });
        pi.on("session_compact", () => { events.push("session_compact"); });
      }],
    });
    await loader.reload();
    const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, allowModelNetwork: false });
    await runtime.setRuntimeApiKey("anthropic", "isolated-test-key");
    let toolCalls = 0;
    ({ session } = await createAgentSession({ cwd: dir, agentDir: dir, settingsManager: settings, sessionManager: manager,
      resourceLoader: loader, modelRuntime: runtime, model, noTools: "builtin", customTools: [defineTool({
        name: "sentinel", label: "Sentinel", description: "Deterministic test tool", parameters: Type.Object({}),
        execute: async () => { toolCalls++; return { content: [{ type: "text", text: "tool result" }], details: {} }; },
      })] }));
    await session.bindExtensions({ mode: "print", onError: (error) => errors.push(`${error.event}: ${error.error}`) });
    let requests = 0;
    session.agent.streamFunction = () => {
      const reply = assistant(requests++ === 0);
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: reply.stopReason as "toolUse" | "stop", message: reply });
      stream.end(reply);
      return stream;
    };
    await session.prompt("Run the sentinel and finish.");
    // One event-loop turn lets the extension's post-settlement dispatch run.
    await nextImmediate();
    await session.waitForIdle();
    assert.equal(requests, 2, `the tool loop must continue: ${events.join(", ")}`);
    assert.equal(toolCalls, 1);
    assert.ok(manager.getBranch().some((entry) => entry.type === "message" && entry.message.role === "toolResult"));
    assert.ok(manager.getBranch().some((entry) => entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "stop" && entry.message.content.some((part) => part.type === "text" && part.text === "final answer")));
    assert.deepEqual(events.filter((event) => event.startsWith("turn_end")), ["turn_end:false", "turn_end:false"]);
    assert.ok(events.includes("agent_end:false"), events.join(", "));
    assert.ok(events.includes("agent_settled:true:false"), events.join(", "));
    const before = events.findIndex((event) => event.startsWith("before_compact:"));
    assert.ok(before > events.indexOf("agent_settled:true:false"), `automatic compaction must start after settlement: ${events.join(", ")}`);
    assert.ok(events.includes("session_compact"), `compaction must actually complete: ${events.join(", ")}`);
    assert.deepEqual(errors, []);
  } finally {
    session?.dispose();
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    await rm(dir, { recursive: true, force: true });
  }
});
