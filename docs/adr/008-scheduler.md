# ADR-008 — Scheduler shape, slot ownership and retry idempotency

Date: 2026-11-28. Status: accepted. Contract: §6.3, §6.4, §6.8, R-09.

## Context

The scheduler is the core of the gateway and the hardest to get right: a per-account cap of
3, a FIFO queue with bounded affinity waits, balanced fill, failover before first byte and
never after, plus CCD retry idempotency. Slots must never leak.

## Decision

- **Pure logic + adapter.** `src/ext/scheduler/scheduler.ts` is a pure state machine: inputs
  are events (`enqueue`, `dispatch`, `complete`, `fail`, `abort`, `accountState`,
  `configChange`, `clock`), outputs are decisions (`dispatchNow`, `queuePosition`, `reject`).
  A thin adapter in `src/ext/scheduler/adapter.ts` performs I/O (upstream fetch, response
  streaming). The worked-example table of §6.3 is a test fixture; property tests drive random
  schedules through I-1…I-6.
- **Slot ownership.** A slot is acquired by the scheduler in the same synchronous critical
  section that emits `dispatchNow`, and released by exactly one owner: a per-request
  `finalize()` that is idempotent and called from every path (stream end, error, abort,
  client disconnect, shutdown). A periodic reconciler asserts `inflight` equals the number
  of live requests and logs a violation (test-only assertion flag).
- **Affinity.** `chainKey = sessionId + ":" + agentKey` (ADR-004), record with `ttlMs`
  (RQ-07). Skip-ahead only via `affinityMaxWaitMs` (default 3000); otherwise FIFO.
- **Failover.** On 401: one refresh + retry on the same account. On 429/529/quota/403:
  apply the state transition (ADR-009), and if **no byte has reached the client**, requeue at
  the front with the account excluded; max attempts = min(eligible accounts, 3). After bytes:
  never replay; emit the protocol-correct error.
- **Retry idempotency (6.8).** A CCD retry that carries the same client request id while the
  original is still queued or in flight is **coalesced**: the retry attaches to the existing
  entry instead of double-queueing. If the original already completed, the retry is served
  fresh (responses are not cached by default). The client request id is whatever CCD sends
  (`x-request-id` in the SDK family); when absent, no coalescing.

## Consequences

- The pure core is testable with a fake clock and no sockets — the only way to prove I-1…I-6.
- Coalescing is conservative: only an exact id match within the same process lifetime.

## References

- §6.3, §6.4, §6.8; RQ-04, RQ-05, RQ-06.
