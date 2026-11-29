# RQ-03 — Model strings CCD sends and beta flags

**Question.** Which model strings does CCD send, which `anthropic-beta` flags go with each,
and what does the gateway do with them when the serving model is `glm-5.3-flash`?

**Method.** No CCD capture this run (Q-5). Evidence: official model list (RQ-02 source),
the fork's own model catalog (`src/provider/models.ts`), and the Anthropic-first-party model
ids named in Claude Code documentation. **UNVERIFIED** for exact CCD strings — the alias
table must therefore be tolerant.

**Evidence.**

- Official current model ids (from the docs' `supportedModels` metadata): `claude-fable-5-2`,
  `claude-mythos-5-2`, `claude-fable-5-1`, `claude-mythos-5-1`, `claude-fable-5`,
  `claude-mythos-5`, `claude-opus-5-5`, `claude-opus-5`, `claude-sonnet-5-5`,
  `claude-sonnet-5`, `claude-haiku-5-5`, `claude-haiku-4-5-20251001`, `claude-opus-4-8`,
  `claude-opus-4-7`, `claude-opus-4-6`, `claude-sonnet-4-6`, `claude-opus-4-5-20251101`,
  `claude-sonnet-4-5-20250929`.
- Model strings may carry date stamps (`-20251001`), context-window suffixes (e.g.
  `[1m]`) and aliases without dates. The spec's RQ-03 says normalize these before lookup.
- The serving model here is fixed by the PO: **`glm-5.3-flash`** (Q-1).
- `anthropic-beta` flags relevant to streaming: the docs mention
  `thinking-binding-controls-2026-08-01` and `fine-grained-tool-streaming`. Unknown beta
  values must be dropped rather than forwarded, because Z.AI does not understand them and
  the fork's upstream builder already only forwards `anthropic-beta` from the client
  allowlist (`src/proxy/upstream.ts:158-169`).

**Conclusion.** Alias resolution (ADR-003) normalizes: strip a trailing `[<n>m]` context
suffix, strip a trailing `-YYYYMMDD` date stamp, lowercase, then look up the table.
Default target: `glm-5.3-flash`. The gateway **drops all `anthropic-beta` values from the
client** on the Z.AI upstream (the fork rebuilds headers anyway); it may use a known beta
list only to decide *client-side* behavior (e.g. whether to emit `thinking_delta`).

**Confidence:** high on normalization needs; medium on which exact ids CCD ships with the
current build (version-dependent). The alias table is config, so this is a documentation
risk only.

**Contract impact.** §6.1: add normalization rules and "drop unknown betas on the Z.AI path".
§6.8: `anthropic-beta` is **accepted** from the client but **not forwarded** to Z.AI.
