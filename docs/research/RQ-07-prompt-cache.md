# RQ-07 — Prompt-cache behaviour

**Question.** How do prompt-cache TTLs work, do hits refresh the TTL, are caches scoped to an
account, and does identity rewriting break hits?

**Method.** Official docs statements plus the fork's cache handling. Live measurement is not
possible without a credentialed account; **UNVERIFIED** where marked.

**Evidence.**

- Anthropic prompt cache breakpoints are `cache_control` markers in the body; the standard
  TTL is 5 minutes and 1 hour is available on request. Official streaming examples include
  `cache_creation_input_tokens` and `cache_read_input_tokens` in `usage` (RQ-02).
- The fork already rewrites `cache_control` (`src/proxy/body-transformer.ts`) for its own
  upstream needs.
- Cache scope is per organization in Anthropic's model. For Z.AI it is **UNVERIFIED**; the
  safe assumption is that it is scoped to the credential (account). Therefore a chain must
  stay on one account to keep hitting, which is exactly the affinity ledger's purpose.

**Conclusion.** Derive `ttlMs` = max `cache_control.ttl` in the body (default 5 min, 1 h when
`{"type":"ephemeral","ttl":"1h"}`), subtract a 20 s safety margin, and evict at 2×TTL.
Cache identity includes the resolved model **and the account's rewritten identity** — so the
identity rewrite rule (ADR-004) must be deterministic per (account, session) for cache hits
to survive. Measure `cache_read_input_tokens / (input + cache_read + cache_creation)` as the
hit ratio per account in the TUI.

**Confidence:** high on the TTL mechanics; medium on Z.AI scope; the design is tolerant
(if hits do not survive identity rewriting, the hit ratio simply shows it and the rule can be
relaxed).

**Contract impact.** §6.5 TTL derivation and §6.8 identity rewrite determinism pinned.
