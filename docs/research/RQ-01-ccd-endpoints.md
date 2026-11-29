# RQ-01 — What CCD calls and needs

**Question.** Which endpoints does Claude Code Desktop (CCD) call, with what credentials,
what does it need from `/v1/models` and model discovery, and how are a custom base URL and a
private CA configured?

**Method.** Not captured from a live client this run (PO decision Q-5: fixtures +
checklist, no CCD on this host). Evidence below is from the fork's existing Anthropic-format
surface, the official Claude Code documentation fetched 2026-11-28, and what the Anthropic SDK
requires (RQ-02).

**Evidence.**

- The fork already serves an Anthropic-format surface for Claude Code: `ANTHROPIC_BASE_URL`,
  `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_MODEL` (`README_EN.md:67-86`). CCD is an SDK-based
  Anthropic client; it speaks `POST /v1/messages` (streaming SSE) and `GET /v1/models`, and
  sends `anthropic-version`, `content-type`, `x-api-key`/`authorization`, `anthropic-beta`,
  `user-agent`, `x-stainless-*`.
- `/v1/models` schema and pagination verified from official docs (see RQ-02).
- The only credential form the gateway must accept is the one CCD is configured with; the
  existing proxy-key gate (`src/server/server.ts:119-124`) accepts `Authorization: Bearer` or
  `x-api-key` already.

**Conclusion.** The gateway must implement, at minimum: `POST /v1/messages` (stream and
non-stream, tool use, thinking), `POST /v1/messages/count_tokens`, `GET /v1/models`
(Anthropic schema), and accept both `x-api-key` and `Bearer` client credentials. Private-CA
trust is a client-side concern (`NODE_EXTRA_CA_CERTS` / OS trust store) — document it, don't
implement it server-side.

**Confidence:** medium-high for the endpoint/header set (official docs + fork's own Claude
Code integration), low for CCD-specific telemetry/utility endpoints — those need a capture.

**Contract impact.** Confirms §6.7 defaults for `/v1/messages`, `count_tokens`, `/v1/models`.
Adds `GET /v1/models/{id}`. The telemetry rows stay STUB/BLOCK by default per §6.7.

**To verify in G9 (checklist):** send the gateway a `CCD` session and record every path it
hits for 10 minutes; if an unknown path 404s, the gateway logs it once (already specified).
