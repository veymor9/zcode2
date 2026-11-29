# RQ-02 — Current official Anthropic API facts

**Question.** What are the current, authoritative facts for the pieces the gateway must
mimic: the SSE event set, the error envelope and error types, `anthropic-version`, the
`/v1/models` schema, and rate-limit headers?

**Method.** Official documentation fetched 2026-11-28 from `platform.claude.com` (the
`docs.claude.com` URLs redirect there). Sources listed at the bottom. No live API calls
were made beyond a reachability probe (401 without credentials, as expected).

**Evidence — streaming (`/v1/messages` with `"stream": true`).**

Event sequence: `message_start` → one or more content blocks (`content_block_start`,
any number of `content_block_delta`, `content_block_stop`) → one or more `message_delta` →
`message_stop`. `ping` events may appear anywhere. Errors mid-stream arrive as an `error`
event.

```sse
event: message_start
data: {"type": "message_start", "message": {"id": "msg_...", "type": "message", "role": "assistant", "content": [], "model": "claude-opus-5-5", "stop_reason": null, "stop_sequence": null, "usage": {"input_tokens": 25, "output_tokens": 1}}}

event: content_block_start
data: {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}}

event: ping
data: {"type": "ping"}

event: content_block_delta
data: {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "Hello"}}

event: content_block_stop
data: {"type": "content_block_stop", "index": 0}

event: message_delta
data: {"type": "message_delta", "delta": {"stop_reason": "end_turn", "stop_sequence": null}, "usage": {"output_tokens": 15}}

event: message_stop
data: {"type": "message_stop"}
```

Delta types: `text_delta`, `input_json_delta` (partial JSON string), `thinking_delta`,
`signature_delta` (sent just before the thinking block's `content_block_stop`). The
`message_delta.usage` counts are **cumulative**. Mid-stream error:

```sse
event: error
data: {"type": "error", "error": {"type": "overloaded_error", "message": "Overloaded"}}
```

**Evidence — errors.** Envelope:

```json
{
  "type": "error",
  "error": { "type": "not_found_error", "message": "The requested resource could not be found." },
  "request_id": "req_011CSHoEeqs5C35K2UUqR7Fy"
}
```

Status → `error.type`: 400 `invalid_request_error`, 401 `authentication_error`,
402 `billing_error`, 403 `permission_error`, 404 `not_found_error`, 409 `conflict_error`,
413 `request_too_large`, 429 `rate_limit_error`, 500 `api_error`, 504 `timeout_error`,
529 `overloaded_error`. Every response carries a `request-id` header (`req_...`); error
bodies carry `request_id` and optionally `error.details.error_code`. `x-should-retry: false`
means do not retry; `retry-after` is honoured. The TS SDK retries on 408/409/429/5xx by
default (2 retries, backoff 0.5–8 s) — so the gateway must return those statuses only when
CCD should retry.

**Evidence — version header.** Current `anthropic-version: 2026-10-21` in official examples.
The gateway is a server, so it accepts whatever CCD sends and must not reject on version
mismatch.

**Evidence — `/v1/models`.** `GET /v1/models`, query `limit` (default 20, 1–1000),
`before_id`, `after_id`, optional `lifecycle`. Response:

```json
{
  "data": [{ "id": "claude-opus-5-5", "type": "model", "created_at": "...", "display_name": "Claude Opus 5.5", "lifecycle": "active", "capabilities": {...}, "max_input_tokens": 0, "max_tokens": 0, "line": "opus", "deprecated_at": null, "retires_at": null }],
  "first_id": "first_id", "has_more": true, "last_id": "last_id"
}
```

`type` is always `"model"`; `created_at` is RFC 3339; `first_id`/`last_id` may be `null`.
`GET /v1/models/{id}` exists (same `ModelInfo` object). `capabilities` is a large optional
object — a proxy may omit it or serve `null`.

**Conclusion.** The gateway's Anthropic surface is fully specified by these facts. For a
Z.AI-backed gateway the honest mapping is: keep the envelope, SSE event names/shapes and
`request-id` header exact; map Z.AI upstream failures onto the documented statuses
(`overloaded_error` for capacity, `rate_limit_error` only when CCD should retry, `api_error`
for 500-class); serve `/v1/models` from config with the Anthropic schema, omitting
`capabilities` (or serving `null`) unless we choose to synthesize it.

**Confidence:** high (fetched official docs, same day).

**Contract impact.** §6.2 (models schema) and §6.9 (error contract) become concrete and are
recorded in ADR-002. `request_id` in the error body is added to the required envelope
(the spec's §6.9 only had `type`/`error`); the gateway will synthesize `req_...` ids.

## Sources (fetched 2026-11-28)

- https://platform.claude.com/docs/en/build-with-claude/streaming
- https://platform.claude.com/docs/en/api/errors
- https://platform.claude.com/docs/en/api/models/list
