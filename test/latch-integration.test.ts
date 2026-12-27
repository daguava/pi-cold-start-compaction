import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension from "../src/index.js";

test("automatic triggers respect branch history, in-flight, stale events and manual override", async () => {
  process.env.PI_COLD_START_CONFIG = join(mkdtempSync(join(tmpdir(), "cold-latch-")), "config.json");
  process.env.PI_COLD_START_COOLDOWN_MS = "0";
  const hooks = new Map<string, (event: any, ctx: any) => any>();
  const commands = new Map<string, any>();
  extension({ on: (name: string, fn: any) => hooks.set(name, fn), registerCommand: (name: string, options: any) => commands.set(name, options) } as never);
  const model = { provider: "test", id: "deepseek-test", contextWindow: 1_000_000 };
  let branch: any[] = [];
  let tokens: number | null = 50_000;
  const calls: any[] = [];
  const ctx: any = {
    model, ui: { setStatus() {}, notify() {} }, sessionManager: { getBranch: () => branch, getSessionId: () => "session" },
    isIdle: () => true, hasPendingMessages: () => false,
    getContextUsage: () => ({ tokens, percent: tokens === null ? null : tokens / 10000, contextWindow: 1_000_000 }),
    compact: (options: any) => calls.push(options),
  };
  const fire = (name: string, event: any) => hooks.get(name)!(event, ctx);
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
  const select = async () => { await fire("model_select", { model, previousModel: model, source: "set" }); await tick(); };
  const turn = (id: string, count: number) => {
    const message = { role: "assistant", provider: model.provider, model: model.id, stopReason: "stop", usage: { totalTokens: count, input: count, output: 0, cacheRead: 0, cacheWrite: 0 } };
    branch.push({ type: "message", id, message });
    return { message, messageEntryId: id };
  };
  const c = { type: "compaction", id: "c" };
  await fire("session_start", {});
  branch = [c];
  await select();
  assert.equal(calls.length, 0, "unknown baseline blocks model selection");
  tokens = 50_000;
  const first = turn("first", 50_000);
  await fire("turn_end", first);
  await select();
  assert.equal(calls.length, 0, "first cold turn and reselection blocked");
  tokens = 69_999;
  const second = turn("second", 69_999);
  await fire("turn_end", second);
  assert.equal(calls.length, 0);
  tokens = 70_000;
  await fire("turn_end", first);
  assert.equal(calls.length, 0, "stale event cannot trigger");
  const third = turn("third", 70_000);
  await fire("turn_end", third);
  await fire("agent_settled", { aborted: false });
  await tick();
  assert.equal(calls.length, 1, "20k growth allows cold-turn trigger");
  await select();
  assert.equal(calls.length, 1, "in-flight blocks duplicate");
  calls[0].onError(new Error("failed"));
  await select();
  assert.equal(calls.length, 2, "failed compaction leaves baseline intact and allows model trigger");
  calls[0].onError(new Error("late failure"));
  await select();
  assert.equal(calls.length, 2, "late callback cannot clear newer in-flight attempt");
  calls[1].onError(new Error("failed"));
  branch = [c, first && { type: "message", id: "first", message: first.message }, { type: "compaction", id: "new" }];
  await fire("session_start", {});
  await select();
  assert.equal(calls.length, 2, "resume reconstructs latest compaction");
  await commands.get("cold-start-now").handler("", ctx);
  assert.equal(calls.length, 3, "explicit manual command bypasses latch");
  branch = [];
  await fire("session_start", {});
  await fire("model_select", { model: { ...model, id: "deepseek-stale" }, source: "set" });
  assert.equal(calls.length, 3, "stale model selection is ignored");
  await select();
  assert.equal(calls.length, 4, "navigation to branch with no compaction has no latch");
  // SDK compact() emits session_compact before calling onComplete.
  branch = [c];
  await fire("session_compact", { fromExtension: true, compactionEntry: c });
  branch = [];
  await select();
  assert.equal(calls.length, 5, "new attempt may start after completion event");
  calls[3].onComplete({});
  await select();
  assert.equal(calls.length, 5, "older completion callback cannot clear newer in-flight attempt");
  calls[4].onError(new Error("failed"));
  branch = [c];
  tokens = null;
  await select();
  assert.equal(calls.length, 5);
});
