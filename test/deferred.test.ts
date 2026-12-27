import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension from "../src/index.js";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test("automatic intents wait for settlement, coalesce, invalidate and recheck idle", async () => {
  process.env.PI_COLD_START_CONFIG = join(mkdtempSync(join(tmpdir(), "cold-defer-")), "config.json");
  process.env.PI_COLD_START_COOLDOWN_MS = "0";
  const hooks = new Map<string, (event: any, ctx: any) => any>();
  const commands = new Map<string, any>();
  extension({ on: (name: string, fn: any) => hooks.set(name, fn), registerCommand: (name: string, value: any) => commands.set(name, value) } as never);
  const model = { provider: "test", id: "deepseek-test", contextWindow: 1_000_000 };
  let branch: any[] = [];
  let idle = false, pending = false;
  const calls: any[] = [];
  const ctx: any = { model, ui: { setStatus() {}, notify() {} },
    sessionManager: { getBranch: () => branch, getSessionId: () => "session" },
    isIdle: () => idle, hasPendingMessages: () => pending, modelRegistry: { find: () => undefined, getAvailable: () => [] },
    getContextUsage: () => ({ tokens: 100_000, percent: 10, contextWindow: 1_000_000 }),
    compact: (options: any) => { assert.equal(idle, true, "must never compact a busy run"); calls.push(options); },
  };
  const fire = async (name: string, event: any = {}) => hooks.get(name)?.(event, ctx);
  const select = () => fire("model_select", { model, previousModel: { ...model, id: "other" }, source: "set" });
  const turn = async (id: string, cold: boolean) => {
    const message = { role: "assistant", provider: model.provider, model: model.id, stopReason: "stop", usage: { totalTokens: 100000, input: cold ? 100000 : 1000, output: 0, cacheRead: cold ? 0 : 99000, cacheWrite: 0 } };
    branch.push({ type: "message", id, message });
    await fire("turn_end", { message, messageEntryId: id });
  };
  await fire("session_start");
  await fire("agent_start");
  await turn("tool-call", true);
  await tick();
  assert.equal(calls.length, 0, "tool turn cannot abort the run");
  branch.push({ type: "message", id: "result", message: { role: "toolResult" } });
  await turn("final", true);
  await fire("agent_end");
  assert.equal(calls.length, 0, "agent_end is not settled");
  idle = true;
  await fire("agent_settled", { aborted: false });
  assert.equal(calls.length, 0, "settlement handler only schedules");
  await tick();
  assert.equal(calls.length, 1, "one coalesced intent executes after final response");
  calls.pop().onError(new Error("fake"));

  idle = false;
  await fire("agent_start");
  await select();
  await tick();
  assert.equal(calls.length, 0, "busy model selection cannot compact");
  idle = true;
  await fire("agent_settled", { aborted: false });
  await tick();
  assert.equal(calls.length, 1, "busy model selection waits for settlement");
  calls.pop().onError(new Error("fake"));

  idle = false; await fire("agent_start"); await turn("stale", true);
  idle = true; await fire("agent_settled", { aborted: false });
  idle = false; await fire("agent_start"); await tick();
  assert.equal(calls.length, 0, "fresh run wins race");
  idle = true;
  await select(); await fire("input", { text: "new input" }); await tick();
  assert.equal(calls.length, 0, "new input invalidates idle intent");
  await select(); pending = true; await tick(); pending = false;
  assert.equal(calls.length, 0, "queued continuation blocks dispatch");
  await select(); await fire("session_before_compact", { preparation: {}, signal: new AbortController().signal }); await tick();
  assert.equal(calls.length, 0, "manual compact invalidates intent");
  await select(); await commands.get("cold-start").handler("off", ctx); await tick();
  assert.equal(calls.length, 0, "config is revalidated before dispatch");
  await commands.get("cold-start").handler("on", ctx);
  await select(); ctx.model = { ...model, id: "different" }; await tick(); ctx.model = model;
  assert.equal(calls.length, 0, "changed model invalidates dispatch");
  await select(); branch.push({ type: "compaction", id: "other-compact" }); await tick();
  assert.equal(calls.length, 0, "new compaction invalidates dispatch");
  branch = [];
  idle = false; await fire("agent_start"); await turn("cold", true); await turn("warm", false);
  idle = true; await fire("agent_settled", { aborted: false }); await tick();
  assert.equal(calls.length, 0, "warm later response supersedes cold evidence");
  idle = false; await fire("agent_start"); await turn("abort", true);
  idle = true; await fire("agent_settled", { aborted: true }); await tick();
  assert.equal(calls.length, 0, "aborted run discards intent");
  await select(); await fire("session_before_tree"); await tick();
  assert.equal(calls.length, 0, "tree navigation drops intent");
  await select(); await fire("session_start"); await tick();
  assert.equal(calls.length, 0, "session reset drops intent");
  await commands.get("cold-start-now").handler("", ctx);
  assert.equal(calls.length, 1, "explicit manual compaction still runs");
});
