# ADR-005 — Queue keepalive: K1 (commit 200, ping) as the default

Date: 2026-11-28. Status: accepted, revisit after G9. Contract: §6.6, RQ-08.

## Context

A queued streaming request must not look like a failure to CCD. Two designs were on the
table: K1 (commit `200 text/event-stream` immediately, send SSE comments + `ping` while
waiting) and K3 (hold the response uncommitted). RQ-08 found `ping` is a documented Anthropic
event and that the fork already uses SSE comments for exactly this in `/async/*`.

## Decision

K1 is the default for streaming requests that must wait:

- Commit `200`, `content-type: text/event-stream`, `cache-control: no-cache`,
  `x-accel-buffering: no`, `x-gw-queued: 1`, `x-gw-queue-position`.
- Every `queueKeepaliveMs` (default 5000) emit `: queue position=N waited=Ts` then
  `event: ping` / `data: {"type":"ping"}`.
- On dispatch, pipe the upstream stream straight after.
- After status is committed, upstream failures become an SSE `event: error` per ADR-002 and
  the stream ends cleanly.
- Non-streaming queued requests hold the connection with TCP keepalive only; no body bytes.
- Client disconnect while queued removes the entry immediately; while in flight it aborts the
  upstream and releases the slot.

K3 remains a fallback, only if G9 shows CCD breaks on K1; a config flag `queue.mode: k1|k3`
selects it, default `k1`.

## Consequences

- Failover while queued is invisible to the client (good).
- The gateway must never inject content blocks or text deltas — only comments and `ping`.

## References

- §6.6; `docs/research/RQ-08-waiting.md`.
