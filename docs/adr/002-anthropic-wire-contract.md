# ADR-002 — Anthropic wire contract served by the gateway

Date: 2026-11-28. Status: accepted. Sources: RQ-02 (official docs fetched 2026-11-28).

## Context

The gateway must be indistinguishable from the Anthropic Messages API for CCD while its
upstream is Z.AI (ADR-001). The exact envelope, SSE events and model-list schema therefore
have to be pinned to official docs, not to memory (R-01).

## Decision

**Endpoints** (`§6.7`):

| Path | Method | Behaviour |
|---|---|---|
| `/v1/messages` | POST | forward (slot) |
| `/v1/messages/count_tokens` | POST | forward, **no slot** (RQ-05) |
| `/v1/models` | GET | local, Anthropic list schema |
| `/v1/models/{id}` | GET | local, single `ModelInfo` |
| anything else | any | 404 in the Anthropic envelope, logged once per path |

**Models schema** (per RQ-02): `{ data: [{ type:"model", id, display_name, created_at,
lifecycle:"active", max_input_tokens:null, max_tokens:null, capabilities:null }], first_id,
has_more, last_id }`, with `limit`/`before_id`/`after_id`/`lifecycle` honoured. The content is
the de-duplicated union of alias keys, alias targets and the default, in config order. Every
listed id round-trips through `/v1/messages` (6.2).

**Error envelope**: `{ "type":"error", "error":{ "type": <type>, "message": <msg> },
"request_id": "req_<id>" }` — the `request_id` field is **added** to §6.9 and matches the
`request-id` response header.

**SSE events** (streaming): `message_start`, `content_block_start`, `content_block_delta`
(`text_delta` / `input_json_delta` / `thinking_delta` / `signature_delta`), `content_block_stop`,
`message_delta` (cumulative usage), `message_stop`, `ping`, and `error` mid-stream. Byte
passthrough when the upstream is already Anthropic-format; the gateway only injects `ping`
while a request is queued (K1, ADR-005) and never rewrites stream content otherwise.

**Version header**: accept any `anthropic-version`; never reject on mismatch.

## Consequences

- The client surface is fully specified by RQ-02; no guessing.
- Translation between Z.AI's Anthropic-compatible upstream and this surface is the fork's
  existing translator (`src/translator/`), untouched. If the Z.AI upstream is already
  Anthropic-format (it is: `src/proxy/handler.ts` posts Anthropic upstream for both plans),
  the hot path is passthrough plus header rebuild — good for R-19.
- `capabilities: null` keeps the payload small; if CCD requires non-null capabilities, the
  fixture-driven G9 run will reveal it and a config-static table fills them in.

## References

- `docs/research/RQ-02-anthropic-api-facts.md`; `docs/research/RQ-01-ccd-endpoints.md`.
