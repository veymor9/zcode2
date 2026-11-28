# ADR-003 — Alias resolution and the default model

Date: 2026-11-28. Status: accepted. Contract: MASTER_PROMPT §6.1, RQ-03, ADR-001.

## Context

CCD sends Claude-style model ids (`claude-opus-5-5`, `claude-sonnet-4-5-20250929`, possibly
with `[1m]` suffixes). The upstream serves exactly one model in this deployment:
`glm-5.3-flash`. The alias table is config, so the mapping is the operator's, not the code's.

## Decision

Config (`models` section, replacing today's flat list while keeping backward compatibility):

```yaml
models:
  aliases:
    claude-opus-5-5: glm-5.3-flash
    claude-sonnet-5-5: glm-5.3-flash
    claude-haiku-5-5: glm-5.3-flash
  default: glm-5.3-flash
  echoRequestedModel: false
```

Resolution, top to bottom (pure function, table-tested):

1. Normalize: strip a trailing `[<n>m]`, strip a trailing `-YYYYMMDD`, trim, lowercase.
2. Exact alias key → target (`alias_hit`).
3. Optional glob key (`*`) in declaration order → target (`alias_pattern_hit`).
4. Equals a target or the default → pass-through (`passthrough`).
5. Missing/empty/non-string/anything else → default (`default_fallback`).

Rules: single hop only (no chains; reject cycles at load). Applied at admission, before
scheduling, to `/v1/messages` and `count_tokens`. In-flight requests keep their resolved
model. Hot reload on config change (ADR-006). `echoRequestedModel` is false by default;
when true, rewrite `model` in the body and in the `message_start` event to the requested id.

The alias decision and counters are exposed to the TUI.

## Consequences

- The fork's existing `models` list (an advertised list, not a whitelist) is folded into
  `models.aliases`/`default`; loading keeps accepting the old shape for compatibility
  (`docs/GAPS.md` G0-8).
- Cache identity includes the resolved model, so all CCD ids sharing a target hit the same
  upstream cache bucket — desirable here.

## References

- §6.1; `docs/research/RQ-03-model-strings.md`.
