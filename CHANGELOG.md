# Changelog

## Unreleased

- Defer automatic compaction until a verified idle boundary; discard stale intent
  instead of interrupting an active agent run.
- Prevent automatic cold-start recompaction until the active branch has grown by
  20,000 context tokens since its first valid post-compaction assistant usage.
  The guard survives resume and tree navigation; manual commands remain available.

## 0.1.1 - 2026-12-07

### Trusted publishing and a sharper first line

- npm releases now publish from GitHub Actions through trusted publishing (OIDC)
  with a provenance attestation; no token is stored.
- README opens with the one-sentence contract: a provably cold prompt cache is
  the trigger, you opt in the models, and a cheap model you choose writes the
  summary.
- The surface audit no longer mentions announced skips.

## 0.1.0 - 2026-12-06 - first public checkout

### First release

- Two triggers, separated by certainty: Tier A fires on any model selection into
  an opted-in model (a swap is always a cold prefix), Tier B fires on a measured
  `usage.cacheRead` collapse after a turn.
- Summary written on a configurable fast local model with pi-style seven-section
  Markdown; every failure path passes through to pi's built-in compaction.
- Settings registry: every value editable by key, per-setting slash command, or
  one plain-English instruction translated by a throwaway inference.
- Opt-in patterns support `*` wildcards, with guards against patterns that would
  opt in every model.
- No unsolicited notices at all. Pi's own compaction line is the visible signal;
  the footer shows armed/idle and `/cold-start status` carries the decisions plus
  a short log of anything that went wrong. The `notify` setting is retired.
- No output cap on the summary by default, matching pi's own compaction.
