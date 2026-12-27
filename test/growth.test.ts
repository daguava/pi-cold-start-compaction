import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateGrowth } from "../src/growth.js";
import { SessionManager } from "@earendil-works/pi-coding-agent";

const compact = (id: string) => ({ type: "compaction", id });
const assistant = (id: string, tokens: number, stopReason = "stop") => ({
  type: "message", id, message: { role: "assistant", stopReason, usage: { totalTokens: tokens } },
});

test("branch-derived latch requires valid baseline and 20k growth", () => {
  assert.equal(evaluateGrowth([], 1).allowed, true);
  assert.equal(evaluateGrowth([compact("c")], 90000).allowed, false);
  assert.equal(evaluateGrowth([compact("c"), assistant("bad", 60000, "error")], 90000).allowed, false);
  const branch = [compact("c"), assistant("first", 50000)];
  assert.equal(evaluateGrowth(branch, null).allowed, false);
  assert.equal(evaluateGrowth(branch, 69999).allowed, false);
  assert.equal(evaluateGrowth(branch, 70000).allowed, true);
  assert.equal(evaluateGrowth(branch, 70000, "first").allowed, false);
  assert.equal(evaluateGrowth(branch, 70000, "old").allowed, false);
});

test("context edits after compaction block even if a raw baseline and projected estimate look large", () => {
  const c = compact("c");
  const first = assistant("first", 50000);
  const edit = { type: "context_edit", id: "edit" };
  assert.equal(evaluateGrowth([c, first, edit], 100000).allowed, false);
  assert.equal(evaluateGrowth([c, edit, first, assistant("later", 90000)], 90000).allowed, false);
  assert.equal(evaluateGrowth([edit, c, first, assistant("later", 90000)], 90000).allowed, true);
  assert.equal(evaluateGrowth([c, first, edit, compact("new"), assistant("new-first", 50000), assistant("new-later", 70000)], 70000).allowed, true);
});

test("real session manager edit and tree branches fail closed", () => {
  const manager = SessionManager.inMemory("/tmp");
  manager.appendMessage({ role: "user", content: [{ type: "text", text: "work" }], timestamp: 1 });
  manager.appendCompaction("summary", null, 100000);
  const message = (tokens: number) => ({
    role: "assistant", content: [{ type: "text", text: "answer" }], api: "openai-completions",
    provider: "test", model: "deepseek", stopReason: "stop", timestamp: 2,
    usage: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  }) as const;
  const first = manager.appendMessage(message(50000) as never);
  const later = manager.appendMessage(message(70000) as never);
  assert.equal(evaluateGrowth(manager.getBranch(), 70000).allowed, true);
  manager.appendContextEdit(first, null);
  assert.equal(manager.buildSessionProjection().entries.find((e) => e.sourceEntry.id === first)?.messages.length, 0);
  assert.equal(evaluateGrowth(manager.getBranch(), 100000).allowed, false);
  manager.branch(later);
  assert.equal(evaluateGrowth(manager.getBranch(), 70000).allowed, true);
});

test("latest compaction and active branch control baseline, including resume", () => {
  const old = [compact("a"), assistant("a1", 50000), assistant("a2", 80000)];
  assert.equal(evaluateGrowth(old, 80000, "a1").allowed, false);
  assert.equal(evaluateGrowth(old, 80000, "a2").allowed, true);
  assert.equal(evaluateGrowth([...old, compact("b")], 80000).allowed, false);
  assert.equal(evaluateGrowth([...old, compact("b"), assistant("b1", 60000)], 79999).allowed, false);
  assert.equal(evaluateGrowth(old.slice(0, 2), 70000).allowed, true);
});
