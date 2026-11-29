# ADR-004 — Identity rewrite per account and cache determinism

Date: 2026-11-28. Status: accepted. Contract: §6.8, §6.10, RQ-04, RQ-07.

## Context

Each account needs its own stable device identity (the fork currently has one
`identity.deviceMid`). CCD also carries `metadata.user_id` and session-ish headers. Prompt
cache hits are per credential, and RQ-07 says identity rewriting must be deterministic or
hits will break.

## Decision

- Each account record owns `deviceId` (generated once at account creation, never derived
  from email; shown shortened in the TUI).
- On the upstream request, replace:
  - the identity header(s) the fork's builder derives from `deviceMid` — the chosen
    account's `deviceId`;
  - `metadata.user_id` — rebuilt from the chosen account's device id plus a stable
    per-account session id derived from `sessionId` (`sha256(accountId + ":" + sessionId)`),
    truncated; the original payload shape is preserved;
  - `x-request-id`/trace ids — left to the fork's existing builder (fresh per request).
- The rewrite is a pure function `rewriteIdentity(body, headers, account, sessionId)`, tested
  with golden fixtures; it must produce byte-identical output for the same inputs so the
  cache identity is stable across requests of a chain.
- The client's own `authorization`/`x-api-key` are never forwarded (already true in the fork:
  `src/proxy/upstream.ts:158-169`).

## Consequences

- Chains that move between accounts (failover/migration) necessarily break the cache for one
  turn; that is correct and accounted for by the migration counter.
- No cross-account correlation is possible: session ids differ per account by construction.

## References

- §6.8, §6.10; `docs/research/RQ-04-session-identification.md`,
  `docs/research/RQ-07-prompt-cache.md`.
