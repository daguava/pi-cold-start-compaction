# pi-cold-start-compaction

**Compacts a Pi session exactly when its prompt cache is provably cold — you opt
in the models that should trigger it, and a fast, cheap model of your choosing
writes the summary first, so a full 400k-token re-prefill becomes a ~20k one and
your expensive reasoning lane never pays for the whole prefix again.**

A slow reasoning lane pays the entire context prefill the moment its KV prefix is
gone; compacting down to ~20k first turns that wait into a fraction of itself and
hands the writing to a model that costs you almost nothing.

It is a Pi-native extension. It needs no gateway, no engine endpoints, and no
provider-specific API — everything it reads comes from Pi's own event and usage
surface, so it works on any OpenAI-compatible lane.

## What it touches — nothing outside the extension contract

- Imports only public package roots (`@earendil-works/pi-coding-agent`,
  `pi-ai`, `pi-agent-core`) and Node built-ins. No deep `dist/` imports, no
  internal modules, no vendored patches.
- Uses only documented extension surfaces: `pi.on(...)` for the six public
  events, `pi.registerCommand(...)`, `ctx.ui.notify`/`setStatus`,
  `ctx.getContextUsage`, `ctx.modelRegistry.find`/`getAvailable`/`complete`,
  and `ctx.compact`.
- No network calls, no engine endpoints, no `fetch`.
- Writes exactly one file — its own config at
  `~/.pi/agent/cold-start-compaction.json` — atomically (temp file + rename),
  and reads only that file. Env overrides live in the `PI_COLD_START_*`
  namespace.
- Never mutates a host object: all mutable state (in-flight flag, cooldown,
  force-next, decision log, event log) lives in the extension's own
  closure, not attached to `ctx` or `pi`.
- The natural-language command runs one local inference and nothing else; it
  cannot reach a conversation, a tool, or the active model's history.

## When it fires

Two triggers, separated by certainty. Both also require: extension enabled, the
**active** model in the opt-in list, context at or above the minimum, no compaction
in flight, the cooldown elapsed, and the post-compaction growth guard satisfied.

| Tier | Signal | Certainty |
| --- | --- | --- |
| **A — model swap** | `model_select` into an opted-in model. The new lane has zero KV for this conversation, so the full prefill is guaranteed. | Known before its next call; busy runs are not interrupted |
| **B — measured cache miss** | The finished turn reports (via `usage.cacheRead`) that a large prompt was re-prefilled. | Known one turn late; the next calls get the benefit |

Automatic triggers stage an intent rather than interrupting a run. Tier B waits
until `agent_settled`; a model selection while busy does the same. Dispatch is
scheduled after settlement and checks that Pi is idle with no reported queued
messages, then revalidates the branch, model, settings, growth and trigger evidence.
A newer assistant turn replaces earlier evidence, and new input, session/tree
changes, compaction or an aborted run discard the intent. If a new run wins the
race, the intent is dropped rather than retried. Manual commands retain their
existing behavior.

Swapping **away** from an opted-in model to one that is not opted in does nothing:
the destination lane's cache cost is its own business, and compacting would throw
away context you may still want.

After any successful compaction on the active branch, the first valid assistant
usage establishes a baseline. Automatic cold-start compaction is blocked until
Pi's current context estimate is at least **20,000 tokens above that baseline**;
the first post-compaction turn itself never triggers it. Unknown baseline or
context blocks conservatively. A context edit after that compaction also blocks
automatic cold-start compaction until another compaction, because projected context
estimates may no longer be comparable with the raw usage baseline. The guard is
reconstructed from branch history, so restart and tree navigation cannot erase it.
Cooldown and all other gates still apply; `/compact` and `/cold-start-now` are
unaffected. Growth is a context-token
estimate, not a measurement of semantic work, and is not configurable in v1.
This guard controls this extension's triggers only, not Pi's own automatic
compaction or other extensions.

Idle time is deliberately **not** a trigger. Local engines keep a slot warm until
it is evicted; there is no five-minute TTL to time against.

## Install

```bash
pi install npm:@daguava/pi-cold-start-compaction
```

To track a checkout instead — live edits take effect after the session reloads:

```bash
git clone https://github.com/daguava/pi-cold-start-compaction.git
cd pi-cold-start-compaction && npm install
pi install ./pi-cold-start-compaction
```

`pi install` writes the package entry to `~/.pi/agent/settings.json`. Restart the
Pi session (a Pi WEB session daemon needs its next restart) so the new code is
imported.

## Configuration

`~/.pi/agent/cold-start-compaction.json` — created on first persist. Defaults:

```json
{
  "version": 1,
  "enabled": true,
  "models": {
    "optIn": ["*deepseek*"]
  },
  "trigger": {
    "minContext": { "tokens": 50000 },
    "coldFloor": { "percent": 20 },
    "minPromptTokens": 8000,
    "cooldownMs": 60000,
    "onRestore": false
  },
  "summarizer": {
    "model": "your-provider/your-fast-model",
    "fallbacks": [],
    "thinkingLevel": null,
    "maxTokens": null,
    "timeoutMs": 180000
  },
  "retention": "pi"
}
```

- `models.optIn` — patterns for the models whose sessions are managed. **The
  opt-in list is the whole contract**: a model it does not match is never touched.
  `*` is a wildcard matching any run of characters (including none), so
  `"*deepseek*"` opts in every DeepSeek lane on every provider, and
  `"provider/*"` sweeps one provider. A bare `provider/id` is an exact
  match, so existing configs keep their behaviour. A pattern **with** a slash is
  anchored to `provider/id`; a pattern **without** one is a model-id pattern
  tested against the bare id, which is why `*deepseek*` needs no provider part.
  Matching is case-insensitive. Over-broad entries are refused at load with a
  warning: `*`, `*/*`, `**`, and `*a*` (too few literal characters). `*/d*` is
  fine — its id part pins a literal. Full rules in SPEC.md §6.1.
- `minContext` — do not compact a session that is too small to matter. Accepts
  `{ "percent": n }` or `{ "tokens": n }`; the default is **50,000 tokens**, because
  a percent floor is meaningless on a wide window (20% of a 1M-token DeepSeek lane is
  209,715 tokens, far past where a cold re-prefill hurts). Env:
  `PI_COLD_START_MIN_CONTEXT_PERCENT` or `PI_COLD_START_MIN_CONTEXT_TOKENS`.
- `coldFloor` — Tier B's cold verdict, default `{ "percent": 20 }`. Percent form:
  cache-hit ratio below the floor is cold (a ratio does not scale with the window,
  which is why percent is right here). Token form: fewer cached tokens than the
  floor is cold.
- `minPromptTokens` — noise floor. Small prompts have meaningless hit ratios.
- `cooldownMs` — minimum time between compactions observed in this runtime;
  the independent branch-derived growth guard also applies.
- `onRestore` — include session restores in Tier A. A restore is **always** a cold
  start (the slot lived in the previous process), so this is about scope, not
  warmth: off, a session opened to be read is left alone and Tier B judges it after
  its first turn.
- A model swap is **always** treated as a cold prefix — cross-lane, same-model
  re-selection, and restore alike. There is no "did the lane really change?" gate.
- `summarizer` — the fast model that writes summaries, plus an ordered fallback
  chain. A summarizer whose context window cannot hold the history is skipped in
  favour of the next entry, then pi's built-in compaction. `maxTokens: null` (the
  default) sends **no output cap**, exactly like pi's own compaction, so the model's
  output limit applies; set a number to cap it. `thinkingLevel: null` (the default)
  mirrors the session's thinking level, again matching pi.
- `retention` — `"pi"` defers to your `compaction.keepRecentTokens` (Pi's own
  retention policy). Nothing else is supported in v1.

Environment overrides (highest precedence):
`PI_COLD_START_ENABLED`, `PI_COLD_START_OPT_IN`, `PI_COLD_START_MIN_CONTEXT_PERCENT`,
`PI_COLD_START_COLD_FLOOR_PERCENT`, `PI_COLD_START_COLD_FLOOR_TOKENS`,
`PI_COLD_START_MIN_PROMPT_TOKENS`, `PI_COLD_START_COOLDOWN_MS`,
`PI_COLD_START_ON_RESTORE`, `PI_COLD_START_SUMMARIZER`.

Bad values never throw: they degrade to the default and print one warning.

## Commands

| Command | Effect |
| --- | --- |
| `/cold-start` | Status: armed/not-armed for the active model, gates, summarizer, last turn's cache-hit ratio, last five decisions |
| `/cold-start on` / `off` | Toggle, persisted |
| `/cold-start forget` | Clear the decision log |
| `/cold-start-model` | List the models Pi can resolve, with context windows |
| `/cold-start-model <provider/id>` | Set the summarizer (persisted; add `--temp` for this session only) |
| `/cold-start-now [focus]` | Force one fast compaction, bypassing opt-in and gates. `focus` becomes extra summariser instructions |
| `/cold-start help` | Every setting, its current value and its command |
| `/cold-start set <key> <value>` | Any setting by key or alias, e.g. `set minContext 10%` |
| `/cold-start <plain English>` | One throwaway inference on the summariser lane translates the sentence into settings, e.g. `floor 10% and opt in all deepseek models`. `--temp` keeps it to this session |

### One command per setting

Every setting also has its own command, generated from the same registry the file
and the English path use, so all three can never disagree about a value: `set`

| Command | Setting | Example value |
| --- | --- | --- |
| `/cold-start-opt-in` | `models.optIn` | `*deepseek*` |
| `/cold-start-min-context` | `trigger.minContext` | `10%` or `50000` |
| `/cold-start-floor` | `trigger.coldFloor` | `20%` or `5000` |
| `/cold-start-min-prompt` | `trigger.minPromptTokens` | `8000` |
| `/cold-start-cooldown` | `trigger.cooldownMs` | `90s` or `2m` |
| `/cold-start-on-restore` | `trigger.onRestore` | `on` / `off` |
| `/cold-start-fallbacks` | `summarizer.fallbacks` | `provider/id, provider/id` |
| `/cold-start-thinking` | `summarizer.thinkingLevel` | `session`, `off`, `high` |
| `/cold-start-max-tokens` | `summarizer.maxTokens` | `none` (pi's own default) or `16000` |
| `/cold-start-timeout` | `summarizer.timeoutMs` | `180s` |

An empty argument prints the current value and usage instead of changing
anything; add `--temp` to any of them for a session-only edit. Values accept
human units (`50k`, `2m`, `1.5m`, `50,000`), are clamped to their documented
ranges, and a rejected value never leaves a partial change behind.

The extension emits **no unsolicited notices**. Pi's own compaction line is the
visible signal that something happened; the footer shows armed/idle, and
`/cold-start status` carries everything else — the gate verdict, the last five
decisions, and a short log of anything that went wrong. In a new conversation,
nothing is announced at all.

The status footer shows `❄ cold-start armed · qwen4/… · floor 20%` while enabled.

## What the summary looks like

Seven fixed sections, iterative (a later compaction folds the previous summary in
rather than nesting it):

```text
Goal
Constraints & Preferences
Progress            (Done / In Progress / Blocked, with evidence)
Key Decisions
Files               (read, modified)
Next Steps
Critical Context    (paths, commands, service names, ports, token counts, verbatim errors)
```

It is returned as ordinary compaction content, so resume, branch navigation,
`/tree`, and Pi's file tracking all keep working. The file lists come from Pi's
own extracted file operations, not from the model.

## Failure behaviour

The summariser is an optimisation, never a dependency. Every path below returns
`undefined` and Pi's built-in compaction runs instead:

- summarizer (and every fallback) unresolvable
- summarizer context window too small for the history
- request error, timeout, user abort
- empty summary

Compaction itself is never cancelled and the handler never throws.

## One visible cost: cross-lane summarisation

If your session runs on DeepSeek and the summarizer is a Qwen4 lane, the gateway
swaps engines to serve the summary, which discards the DeepSeek slot. That is
acceptable — compaction rewrites the prefix, so that prefix was worthless — but it
is visible in the log, and on same-lane sessions it does not happen at all.

## Coexistence with pi-idle-compact

Both can be enabled. `pi-idle-compact` compacts an idle session that is close to
the context wall (default 75% after 3 minutes idle). This one compacts at swaps and
at measured cache misses, generally below that. Each has its own guards; the
cold-start growth guard observes compactions from any source on the active branch,
but does not prevent compactions initiated by pi-idle-compact or Pi itself.

## Development

```bash
npx tsc --noEmit          # typecheck against the Pi SDK types
node --import tsx --test test/
npm run smoke             # drives the real module with a stub pi API: no inference
```

`src/index.ts` is the only file that touches the Pi API. `src/cold.ts`
(trigger arithmetic, gates, decision log), `src/prompt.ts` (summary schema) and
`src/config.ts` (load/validate/persist) are pure and unit-tested. See `SPEC.md`
for the design, the validated API facts, and the test plan.

## Licence

MIT
