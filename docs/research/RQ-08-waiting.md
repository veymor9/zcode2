# RQ-08 — Waiting behaviour and timeouts

**Question.** How long will CCD and the SDK wait on a queued request, how do they treat SSE
comments and `ping` events before `message_start`, and what are the idle limits?

**Method.** Official SDK retry/timeout documentation (RQ-02) plus the spec's K1/K3 designs.
No live measurement; **UNVERIFIED** for CCD's exact idle timeout.

**Evidence.**

- The Anthropic TS SDK defaults to a 10-minute request timeout and 2 retries; streaming
  responses reset the idle timer as bytes arrive. A `ping` event is a legal way to send
  bytes before `message_start` (official docs: "Event streams might also include any number
  of ping events").
- SSE comments (`: keepalive`) are ignored by SSE parsers — they are bytes for the idle
  timer only.
- The fork already holds long connections: `/async/*` gets a 24 h socket timeout, and maps
  emit `: keepalive` comments during ticket waits (`src/async/keepalive.ts`).

**Conclusion.** Adopt **K1** (spec §6.6): on a queued streaming request, commit `200` with
`text/event-stream`, emit `:<comment>` every `queueKeepaliveMs` (default 5 s) and a
`{"type":"ping"}` event, then pipe the upstream stream. `: keepalive` comments are already
proven in this codebase. For non-streaming queued requests, hold the connection with TCP
keepalive only. K3 (uncommitted hold) stays as a fallback to be proven only if CCD
misbehaves in G9.

**Confidence:** high that K1 is SDK-legal (ping is documented); medium on CCD's own idle
limit through a domain+TLS+reverse proxy.

**Contract impact.** §6.6 K1 confirmed with `ping` events added; G9 keeps the K1/K3
decision open.
