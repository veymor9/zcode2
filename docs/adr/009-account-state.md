# ADR-009 — Account state machine and token refresh

Date: 2026-11-28. Status: accepted. Contract: §6.4, §6.10, RQ-06.

## Context

With multiple Z.AI accounts the gateway must decide when an account takes new work, and how
to refresh credentials safely (refresh tokens may rotate; a crash between "use" and "persist"
must not lose a token).

## Decision

States: `active`, `cooling`, `exhausted`, `auth_failed`, `unhealthy`, `disabled` (§6.4 table).

- A transition **only stops new dispatch**; in-flight requests finish.
- `cooling` ends at `retry-after` (or exponential backoff with jitter), then **one probe**
  request decides `active` vs back to `cooling`.
- `exhausted` resets at the time found in headers/body; without one, it is re-checked with
  backoff.
- `unhealthy` opens after K=5 consecutive network/5xx failures; a half-open probe after
  cooldown.
- `auth_failed` clears only by PO re-login in the TUI.
- **Refresh** is proactive (5 min before expiry), serialized per account by a mutex,
  performed against the fork's existing OAuth refresh path, and the new token pair is
  **persisted (fsync) before it is used**. A crash leaves the old pair on disk or the new one,
  never a half-written file (atomic temp+rename, ADR-010).
- No account is eligible → queue if the earliest recovery is within `queueTimeoutMs`,
  otherwise reject with `429`/`529` + `retry-after` (§6.3).
- Every transition emits a ledger event with a reason code and no secret; the TUI shows it.

## Consequences

- Account state is per process, rebuilt from persisted counters on restart (state file per
  account, ADR-010).
- The probe request counts against the account's cap.

## References

- §6.4; `docs/research/RQ-06-rate-limits.md`.
