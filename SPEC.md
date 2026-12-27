# pi-cold-start-compaction — Design Spec

Status: draft for approval. No code written yet.

A Pi Coding Agent extension that compacts a session **only when the prompt cache is
cold** — at the deterministic moments the prefix is guaranteed to be re-prefilled —
using a fast local model for the summary instead of the slow conversation model.

## 1. Goal

A 400k-token DeepSeek-V4.1 session that loses its KV prefix pays a full 400k prefill.
Compacting down to ~20k on a fast lane converts that into a 20k prefill, and the
slow model never sees the 400k. The extension must do this **only** when the cold
start is real: never mid-session while the cache is warm, never as a blind
percentage threshold.

Success condition: warm sessions are untouched (zero extra compactions, zero extra
model swaps); a model swap into an opted-in model with meaningful context triggers
one compaction on the fast lane; failures fall through to pi's built-in compaction
without breaking the session.

## 2. What Pi exposes (validated)

The earlier conclusion "local lanes report no cache telemetry" is wrong. Verified
end to end, 2026-12-02:

| Layer | Fact | Evidence |
| --- | --- | --- |
| Engine | Basalt emits reused-prefix tokens as `usage.prompt_tokens_details.cached_tokens` | `basalt/src/serve/api/openai.py:154`; tests assert cold → `0`, warm → prefix |
| pi-ai | Parses that field on any chunk into `usage.cacheRead` | `@earendil-works/pi-ai/dist/api/openai-completions.js:349,1158` |
| Sessions | Real messages carry it | 637/668 DeepSeek messages `cacheRead > 0`; last = `47887` |
| Engine truth | Live slot 0 `ctx_used` = `47887` | `GET :18088/slots` |
| Deterministic swaps | `model_select` event with `previousModel`, `source` | `extensions/types.d.ts:904` |
| Idle/TTL | `model.promptCache` tiers; local basalt has no time TTL | `cache-warmer.d.ts` |

Three classes of knowledge follow.

- **Guaranteed cold, known before the call:** model/provider switch; prefix rewrite
  (compaction, branch summary, branch jump). `ModelChangeEntry` and the compaction
  entries make both observable to an extension.
- **Evidence of cold, known one turn late:** `cacheRead` collapse against the prior
  turn's prompt. This is pi's own `detectCacheMiss()` arithmetic
  (`dist/core/cache-stats.d.ts`), not exported, so reimplemented in ~30 lines.
- **Unknowable:** slot eviction by a concurrent session, gateway engine swap,
  unload/asleep, host restart, RAM restore. Observable only after the fact.

Idle time is **not** a cold signal here: the local engine keeps a slot warm until it
is evicted. `idle > TTL` only matters for TTL providers (Anthropic `promptCache`).

## 3. Triggers — two tiers

Both gates are shared: extension enabled, active model in `models.optIn`, context
usage ≥ `trigger.minContext` (default 50,000 tokens), no compaction in flight,
and `trigger.cooldownMs` elapsed since the last compaction. Any failure skips the
trigger, never throws.

### 3.1 Tier A — proactive, on model swap (certain)

Fires on **any** `model_select` whose destination is opted in. A model selection
is always a cold prefix, in every one of its three shapes:

| `source` | Why the lane has nothing cached |
| --- | --- |
| `set` / `cycle` to a different model | the destination lane has never seen this conversation |
| `set` of the model already active | its slot holds at most its own prompt, which compaction rewrites regardless |
| `restore` | the session resumes in a new process whose slot is gone — the most certain cold start of the three |

So there is deliberately **no "did the lane really change?" gate**. `previousModel`
is read only to word the log line (`switched to X from Y`), never to decide. The
gates include opt-in, context minimum, cooldown, in-flight and growth:

```text
on model_select({ model, previousModel, source }):
  if !enabled                          -> skip
  if !matchOptIn(qualify(model))       -> skip   (swapping *to* a non-opted model does nothing)
  if source == "restore" && !onRestore -> skip   (restore is cold by definition; opt-in is the operator's choice)
  if contextPercent < minContext       -> skip   (too little context to matter)
  if cooldownActive()                  -> skip
  if compactionInFlight                -> skip
  stage an intent; dispatch only after idle revalidation
```

`onRestore: false` is a scope preference, not an inference: it excludes restores
because a restored session is often opened to be read, not continued, and
Tier B will judge it after its first turn. It is **not** a claim that a restored
lane is warm.

Swapping **away from** an opted-in model to a non-opted one deliberately does
nothing: the destination lane's cache cost is its own problem, and compacting would
destroy context the user may still want.

The opt-in test is a **pattern match**, not a set lookup, so one entry can cover a
model family across machines (`"*deepseek*"` covers every DeepSeek lane, local and
remote). See §6.1.

### 3.2 Tier B — reactive, on cold evidence (probabilistic)

Stages at `turn_end` when the completed assistant message shows the just-finished
request was re-prefilled. Compaction is deferred until the run settles.

```text
on turn_end({ message }):
  if message.role != "assistant"       -> skip
  prompt = cacheRead + input + cacheWrite
  if prompt < minPromptTokens          -> skip   (noise floor, default 8000)
  ratio  = prompt > 0 ? cacheRead / prompt : 1
  cold   = floorIsPercent ? ratio < floorPercent
                          : cacheRead < floorTokens
  if modelChangedSince(previousAssistantMessage) -> cold = true   (extension loaded mid-run)
  if !cold                             -> skip
  ... shared gates ...
  stage an intent; dispatch only after idle revalidation
```

Intent dispatch is deferred with `setImmediate` after `agent_settled` (or after
an idle model selection), never during `turn_end` or `agent_end`. At dispatch,
check `isIdle()` and `hasPendingMessages()` immediately before `ctx.compact()`,
with no asynchronous gap, and re-evaluate model, configuration, cooldown, growth,
branch identity and the latest turn's evidence. A subsequent turn supersedes
older evidence. Input, run start, session/tree transition, compaction, shutdown
or aborted settlement invalidates pending work. If a new run or queued work wins
the race, drop the intent; do not retry it. Pi's public idle and queue signals
cannot expose every concurrent prompt preflight or external extension action, so
this is not a cross-extension scheduling lock.

First-turn-of-run messages legitimately show `cacheRead == 0`; the
`minContext` gate keeps fresh sessions silent. Both tiers additionally use the
post-compaction growth guard below, including on resume.

### 3.2.1 Post-compaction growth guard

On the active branch, find the most recent successful compaction entry, regardless
of its source. The first subsequent assistant message with valid, nonzero usage
is the baseline; its own `turn_end` never fires an automatic compaction. Both
tiers remain blocked until the current context estimate is at least 20,000 tokens
above that baseline. Unknown branch, baseline, or current token count blocks
conservatively. Any context edit after that compaction blocks the guard until a
later compaction, because the raw usage baseline may not be comparable to the
projected context estimate. An assistant turn must be the latest valid assistant
entry on the active branch; a model selection whose destination differs from the
current context model is ignored. The baseline is reconstructed on every evaluation, surviving
restart and tree navigation. Failure without a compaction entry does not reset it.
The regular cooldown, in-flight and trigger gates still apply. Manual compaction
commands bypass this guard. The rule only controls this extension's automatic
triggers; it does not block Pi or other extensions from compacting.

### 3.3 Decision record and notices

Every evaluation is recorded: tier, reason, prompt tokens, hit ratio, context
percent, action. `/cold-start status` shows the last five. No dump on promotion;
the record exists for trust-building.

**The extension emits no unsolicited notices.** Pi's `notify()` writes permanently
into the session log and has no fading-toast variant, so the only way to keep a long
session readable is to say nothing unprompted. Pi's own compaction line is the
visible signal that a compaction happened; the footer carries armed/idle, and
`/cold-start status` carries the rest:

- every evaluation is in the decision log, including the ones that skipped and why;
- free-text findings (a failed summary, a fallback, a save failure, a config
  warning) go to a short in-memory event log that `/cold-start status` prints under
  "events (not announced)";
- replies to an explicit command are answers, not notices, so those still print.

A brand-new conversation therefore says nothing at all: "context 0.0% is below the
minimum" is true, expected, and useless.

## 4. Compaction content contract

`session_before_compact` returns a standard `CompactionResult`; the entry stays a
normal `CompactionEntry`, so session rebuild, resume, branch navigation and file
tracking are unchanged.

```ts
{
  compaction: {
    summary,                              // structured markdown, §4.1
    firstKeptEntryId: preparation.firstKeptEntryId, // pi's retention policy (20k default)
    tokensBefore: preparation.tokensBefore,
    usage: response.usage,
    details: { readFiles, modifiedFiles } // derived from preparation.fileOps
  }
}
```

`details` maps `fileOps.read → readFiles`, `fileOps.written ∪ fileOps.edited →
modifiedFiles`, preserving the `CompactionDetails` shape pi's UI expects.

### 4.1 Summary schema

Fixed sections, pi-compatible, iterative across repeated compactions:

1. Goal — the current objective in one or two sentences.
2. Constraints & Preferences — durable rules, credentials policy, scope limits.
3. Progress — Done / In Progress / Blocked, one bullet each with evidence.
4. Key Decisions — decision plus the reason, so later turns do not relitigate.
5. Files — read, and modified (paths as written by the session).
6. Next Steps — ordered, concrete, resumable.
7. Critical Context — exact paths, commands, service names, token counts, error text.

Prompt rules: carry `preparation.previousSummary` forward verbatim-in-substance under
"Carried forward from prior compaction"; preserve identifiers exactly (files, ports,
model ids, commands); forbid meta-commentary about summarizing; fold
`event.customInstructions` in when the user ran `/compact` with focus text.

Summarizer call: `ctx.modelRegistry.complete(model, { messages }, { signal,
cacheRetention: "none", sessionId, maxTokens?, reasoning? })`. `cacheRetention:
"none"` because a summary is written once and never replayed.

**No output cap by default.** pi's own compaction passes no `maxTokens` at all
(`createSummarizationOptions`), so the summarizer model's output limit applies; this
extension matches that. An explicit cap is opt-in via `summarizer.maxTokens`, and it
is what truncated the first live summary: 8,192 output tokens cut the text
mid-sentence inside Critical Context. When a call stops at the model's own limit
(`stopReason: "length"` or output at the cap), the status says so instead of
presenting a severed summary as complete.

**Thinking mirrors the session.** `summarizer.thinkingLevel: null` (the default)
uses the session's own thinking level, which is what pi's compaction does; a string
pins it, and `"off"` sends no reasoning field.

## 5. Summarizer selection and fallback

- `summarizer.model` is a provider-qualified id, resolved with
  `ctx.modelRegistry.find(provider, modelId)`.
- Default: `bigwunkus-basalt/muse-glimmer-1.5-30b-basalt-nvfp4` (512K slot, fast), with `qwen-3.8-27b-basalt-nvfp4` and `mistral-5-nano-basalt-mxfp4` as fallbacks.
- `summarizer.fallbacks[]` is tried in order when resolution or the call fails.
- Window guard: skip to the next fallback (then to passthrough) when
  `model.contextWindow < tokensBefore + maxTokens + 4096`, counting pi's own
  `reserveTokens` (16,384) as the summary budget when no explicit cap is set. A 262k lane cannot
  summarize a 400k history; it must not try and truncate silently.
- Same-lane preference: when the conversation model and summarizer share a lane,
  compaction costs no engine swap. Crossing lanes makes the gateway swap engines,
  which discards the conversation lane's slot — acceptable here because the prefix
  is rewritten anyway, but the status line reports the swap so the cost is visible.

If no summarizer resolves or every attempt fails, the handler returns `undefined`
and pi's built-in compaction runs. This is the passthrough contract: never cancel,
never throw, never leave the session mid-compaction.

## 6. Configuration

`~/.pi/agent/cold-start-compaction.json`, created on first persist. Precedence:
defaults → file → `PI_COLD_START_*` env. Validation clamps and collects warnings; a
bad file degrades to defaults and never throws.

```json
{
  "version": 1,
  "enabled": true,
  "models": {
    "optIn": [
      "*deepseek*"
    ]
  },
  "trigger": {
    "minContext": { "tokens": 50000 },
    "coldFloor": { "percent": 20 },
    "minPromptTokens": 8000,
    "cooldownMs": 60000,
    "onRestore": false
  },
  "summarizer": {
    "model": "bigwunkus-basalt/muse-glimmer-1.5-30b-basalt-nvfp4",
    "fallbacks": [
      "bigwunkus-basalt/qwen-3.8-27b-basalt-nvfp4",
      "bigwunkus-basalt/mistral-5-nano-basalt-mxfp4"
    ],
    "thinkingLevel": null,
    "maxTokens": null,
    "timeoutMs": 180000
  },
  "retention": "pi"
}
```

`minContext` and `coldFloor` accept `{ "percent": n }` or `{ "tokens": n }`, and
**tokens is the default for `minContext`** because a percent floor is meaningless on
a wide window: 20% of a 1M-token DeepSeek lane is 209,715 tokens of context before
anything may fire, which is far past the point where a cold re-prefill hurts. The
default is `{ "tokens": 50000 }`, calibrated against a real 166k-token cold swap.
`coldFloor` stays a percent: it is a ratio of one call's prompt, which does not
scale with the window. `retention:
"pi"` keeps `firstKeptEntryId` from the preparation (your `keepRecentTokens: 20000`);
`{ "tokens": n }` is reserved for a later override and rejected in v1. Writes are
atomic (temp file + rename) and touch only this file, never `settings.json`.

### 6.1 Opt-in patterns

Each `optIn` entry is a glob, compared **case-insensitively**, against one of two
forms of the active model:

- a pattern **containing a slash** is anchored to the qualified `provider/id`
- a pattern **without a slash** is a model-id pattern, tested against the bare id,
  which is why `*deepseek*` needs no provider part to cover every DeepSeek lane

| Entry | Matches |
| --- | --- |
| `bigwunkus-basalt/deepseek-v4.1-flash-basalt-iq2xxs` | that lane only (exact) |
| `*deepseek*` | every provider's `deepseek...` id, including one with **zero** characters before the word |
| `bigwunkus-basalt/*` | every model on that provider (a sweep needs a literal provider) |
| `sparkus-xolotl/deepseek*` | DeepSeek ids on that provider, any suffix |
| `*/deepseek*` | DeepSeek ids on **any** provider, written qualified |

Rules:

- `*` is the only wildcard, matching any run of characters **including none**.
- Everything else is literal: `.`, `-`, `+` and regex metacharacters are escaped, so
  a model id containing a dot cannot widen the match (`deepseek.` does not match
  `deepseekX`).
- Anchored at both ends of the form it is tested against.
- A bare id with no `*` is an exact match, so pre-wildcard configs behave identically.
- **Over-matcher guard.** A pattern must be able to name a finite set, so these are
  rejected at load with a warning naming the entry: any pattern containing
  whitespace; one with no literal characters left after stripping `*` and `/`
  (`*`, `*/*`, `**`); an all-wildcard id sitting behind an all-wildcard provider
  (which is why `*/*` is refused while `bigwunkus-basalt/*` is a legitimate sweep —
  the former names every model on the machine); and an unqualified pattern that
  pins fewer than three literal characters (`*a*` is refused, `*deepseek*` is fine),
  since an unqualified pattern is tested against every provider's ids.
- Compiled patterns are cached per string; matching is a regex test on a
  lower-cased string, run a handful of times per turn.
- The **summarizer** list stays exact (`provider/id`). A wildcard there would
  silently change which model writes the summary, which is not a safe default.

## 7. Commands

| Command | Behaviour |
| --- | --- |
| `/cold-start` | Status: enabled, opt-in list, gates, context %, last hit ratio, last five decisions, whether the active model is opted in |
| `/cold-start on\|off` | Toggle and persist |
| `/cold-start-model` | List resolvable models, marking the current summarizer |
| `/cold-start-model <id>` | Set summarizer and **persist** (your default), `--temp` for session-only |
| `/cold-start-now [focus]` | Manual fast compaction, bypassing opt-in and gates; `focus` becomes custom instructions |
| `/cold-start help` | Every setting with its current value and its command |
| `/cold-start set <key> <value>` | Any setting by key or alias; `--temp` for this session |
| `/cold-start <plain English>` | One throwaway inference translates the sentence into settings |
| `/cold-start-<setting>` | One command per setting, generated from the registry (below) |

Completion handler offers provider-qualified ids. `/cold-start-model` validates with
`modelRegistry.find` before writing, and reports window/context fit warnings.

### 7.1 Settings registry

`SETTINGS` in `src/config.ts` is the single source of truth for every editable
value: canonical key, command suffix, free-form aliases, a one-line help string,
a `format()` renderer and a `parse()` validator. Three surfaces are generated from
it, so a value can never mean one thing in the file and another in a command:

- the per-setting slash commands (`/cold-start-<command>`);
- `/cold-start set <key|alias> <value>`;
- the natural-language interpreter, which returns a JSON change list that
  `applySettings()` validates through the same parsers.

`applySetting()` is copy-on-write: it clones the config, applies one change, and
returns the clone. A rejected value returns the **identical input object**, so no
partial edit can exist. `applySettings()` keeps going after a rejection and
reports one error per rejected entry — an instruction often mixes one good change
with one guess. When a list entry is dropped (an all-wildcard glob, or a pattern
that over-matches), the applied change carries the warning: a silently narrowed
opt-in list would read as "it just never fires".

The interpreter runs on the summarizer lane with `reasoning: "off"` and
`cacheRetention: "none"`: it is a one-shot translation, not a conversation, and
it never touches the conversation model. Its reply is read tolerantly (prose and
code fences are tolerated) and a reply with no usable change list changes nothing.
Applying a change also re-arms the notice announcer, so a new gate value announces
its first skip again instead of staying quiet under the old window.

Value grammar: thresholds accept `10%`, `50000`, `50k`, or an explicit
`tokens=50000`; durations accept `90s`, `2m`, `1.5m`, `500ms`, or a bare number
of milliseconds; booleans accept on/off/true/false/yes/no; `summarizer.maxTokens`
and `summarizer.thinkingLevel` accept `none`/`session` to mean "no cap" and "mirror
the session". Every value is clamped to its documented range.

`/cold-start <plain English>` costs one local inference on the summarizer lane. It
is the only command that generates: everything else is deterministic.

## 8. Module layout

Follows the `pi-idle-compact` convention: one API file, pure testable logic.

```text
pi-cold-start-compaction/
  package.json          npm @daguava/pi-cold-start-compaction, "pi": { extensions: ["src/index.ts"] }
  SPEC.md               this document
  README.md             install, config, commands, troubleshooting
  src/index.ts          pi API only: events, hook, commands, status line
  src/config.ts         load/validate/clamp/persist; pure except fs
  src/cold.ts           pure: hit-ratio math, expected-prefix, model-change, decision record
  src/prompt.ts         pure: summary prompt, schema, previous-summary carry-forward
  test/config.test.ts   validation, clamping, precedence, atomic persist round-trip
  test/cold.test.ts     ratio math, floor forms, noise floor, model-change, gate table
  test/prompt.test.ts   schema sections, carry-forward, custom instructions
```

No runtime dependencies; `node:test` for tests; `type: module`.

## 9. Failure, abort, concurrency semantics

- `event.signal` is honoured; a user abort mid-compaction yields no result and no
  retry.
- `timeoutMs` wraps the summarizer call in its own abort controller, merged with
  `event.signal`, so a hung local lane cannot stall the turn.
- Empty or whitespace-only summary → passthrough, warning.
- Extension-originated failure surfaces in `session_compact_failed` with
  `fromExtension: true`; the handler logs it and clears the in-flight flag.
- Single in-flight compaction flag, set before `ctx.compact()` and cleared on
  `session_compact` / `session_compact_failed`; repeated triggers within
  `cooldownMs` are dropped.
- Overflow recovery (`reason: "overflow"`, `willRetry`) is never cancelled: the
  hook may substitute a fast summary, but returning `undefined` still lets pi retry.

## 10. Interaction with installed extensions

`pi-idle-compact` is enabled (75% / 3 min idle). The two do not conflict: it fires
while idle near the wall; this fires at swaps and cold turns below that. Shared
safety: if a `compaction` entry appeared within `cooldownMs`, both Tier A and Tier B
skip — the context is already small, so no double work. Documented in README.

## 11. Test plan

Unit (pure, no Pi runtime):

- Hit ratio: cold `0/40000`, warm `39800/40000`, boundary at exactly 20%.
- Floor forms: percent vs tokens produce the same verdict on a calibrated prompt.
- Noise floor: 6000-token cold prompt is ignored; 9000-token cold prompt fires.
- Model change between assistant messages forces cold; identical model does not.
- Gate table: each of enabled, opt-in, minContext, cooldown, in-flight independently
  blocks; all-pass fires exactly once.
- Opt-in patterns: `*deepseek*` matches `bigwunkus-basalt/deepseek-v4.1-flash-basalt-iq2xxs`,
  `sparkus-xolotl/deepseek-v4.1-flash-iq1m`, and a leading-position `deepseek-x`
  (zero characters before the word); `*`, `*/*`, `**` and `*a*` are rejected at load
  while `*deepseek*` is accepted; `bigwunkus-basalt/*` sweeps that provider and
  nothing else, and `*/*` is refused; `deepseek.` does not match `deepseekX`
  (metacharacters are literal); exact ids still match exactly and
  case-insensitively; a model matched through a pattern fires Tier A exactly like
  one matched exactly; `*/d*` is accepted (its id part pins a literal) while `*/*`
  is refused.
- Config round-trip: `persistConfig` → `readConfigFile` returns every field,
  including the grouped `models` / `trigger` keys (the reader merges the grouped
  layout that the writer emits; a hand-written flat document keeps working).
- Tier B mid-run lane change: with the flag set, a *warm* turn fires; without it the
  same turn is a `warm` skip.
- Restore source skipped by default, fires with `onRestore: true`.
- Re-selecting the **same** model fires Tier A (a re-selection is a cold prefix, not
  a no-op), and fires with a reason worded as a re-selection, not a switch.
- Config: unknown keys ignored, bad types warn and default, percent clamped 1–100,
  atomic persist survives a simulated write failure.
- Prompt: seven sections present, previous summary carried forward, custom
  instructions appended, identifiers preserved verbatim.

Load-path smoke (`npm run smoke`, zero inference): imports the real module and
drives it with a stub `ExtensionAPI` — hooks and commands registered, Tier A fires
on a swap in and on a same-model re-selection, stays inert on a swap to a
non-opted model, Tier B fires on cold evidence and stays quiet on a warm cache,
the window guard declines an undersized summarizer, the hook passes through on
summarizer failure, an unmanaged model is left untouched, `/cold-start-now`
reaches the summarizer stage, and a disabled extension never compacts.

Integration (manual, on Bigwunkus):

1. Long DeepSeek session (>20%) → swap from Qwen4 to DeepSeek → one proactive
   compaction, status shows Tier A, next turn's hit ratio is high again.
2. Warm DeepSeek session, several turns, context ~30% → no compaction, zero swaps.
3. Swap DeepSeek → Qwen27 (not opted in) → nothing happens.
4. Point `summarizer.model` at a nonexistent id → built-in compaction runs, warning
   shown, session continues.
5. Abort (`Esc`) during a summarizer call → session intact, no compaction entry.
6. Resume the compacted session → transcript rebuilds, file lists intact.
7. `/cold-start-model` persists across a new session.

## 12. Rollout

Install by absolute path in `~/.pi/agent/settings.json` `extensions`, then
`pi-web-sessiond` restart for the daemon to see new code. Publish as
`@daguava/pi-cold-start-compaction` once verified. README documents the one
operational hazard: a cross-lane summarizer makes the gateway swap engines
mid-turn, which is expected but visible in the status line.

## 13. Risks and open questions

- **Cross-lane swap cost.** Summarizing DeepSeek history on Qwen4 evicts the
  DeepSeek slot. Since compaction rewrites the prefix anyway, net win; on
  same-lane sessions (Qwen4 → Qwen4) there is no swap at all.
- **Concurrent-slot churn.** Two sessions on one lane share four slots; Tier B can
  read that churn as "cold" and compact correctly but maybe eagerly. Mitigated by
  `minContext`, `minPromptTokens`, cooldown. Worth watching in `/cold-start status`.
- **Providers without telemetry.** `cacheRead` is permanently 0, so Tier B never
  fires there. Correct by design: no evidence, no action. Tier A still works, and
  the opt-in list is the explicit contract.
- **`source: "restore"`** stays off by default as a scope preference (restores are
  often read-only), never as a warmth claim: a restore is a cold start, because the
  slot lived in the previous process.
- Open: whether to add an Anthropic-style mid-stream abort (abort at
  `message_start` when usage reveals cold) — deliberately out of v1.

## 14. Acceptance criteria

- [ ] Warm session: five consecutive turns at 25–60% context produce zero compactions.
- [ ] Swap into an opted-in model at >20% context: exactly one compaction, on the fast lane.
- [ ] Swap into a non-opted model: zero compactions.
- [ ] Summarizer unavailable or window-fit failure: built-in compaction runs, session unharmed.
- [ ] Summary keeps the seven sections, prior summary, and file lists.
- [ ] `/cold-start-model` persists; `/cold-start status` explains every decision.
- [ ] No edits outside the extension's own files and its config file.
