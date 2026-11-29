# RQ-04 — Session, sub-session and sub-agent identification

**Question.** How are main session, sub-session, sub-agent and background calls identified,
and can the gateway reuse the fork's existing inference?

**Method.** Code reading of the fork's session inference, plus the official docs' statements
about sub-agents (fetched 2026-11-28). No CCD capture (Q-5), so **UNVERIFIED** for exact
headers.

**Evidence.**

- The fork already infers client sessions from the request body and forwards a stable
  `x-session-id` upstream: `src/proxy/client-session.ts` (lineage hashing, TTL LRU),
  `src/proxy/session-context.ts`, config `clientIdentity.mode=enforce|observe|off`,
  `ttlSeconds=900`, `maxSessions=1024`. It also sets `x-zcode-session-type:
  main|subagent|other` (`src/proxy/upstream.ts:145-153`).
- CCD/SDK conventions (documented or widely observed): a `metadata.user_id` in the body
  often encodes device/account/session; `x-stainless-*` headers identify the SDK; the CC
  CLI's own session id is not a header the API receives. Sub-agents (Task tool) reuse the
  same HTTP client and typically the same headers; they differ in the system prompt and the
  conversation body.
- The spec's §6.5 proposes `chainKey = sessionId + ":" + agentKey`, with `agentKey` = a hash
  of the system prompt prefix plus the tool list when no agent id is present.

**Conclusion.** Reuse the fork's inference for `sessionId`, and derive `agentKey` from a
hash of the system-prompt prefix + sorted tool names. Classification: main vs sub-agent by
the presence of a distinguishable system prompt / tool set; background/utility calls by a
small `max_tokens` plus a short body (title generation). The classifier is table-driven and
tested with sanitized fixtures; unknown shapes degrade to class `main`.

**Confidence:** medium. The mechanism is sound; the exact CCD fields are unverified until a
capture.

**Contract impact.** §6.5 chain key is adopted with `agentKey = sha256(system prefix +
sorted tool names).slice(0,16)`. §6.8 classification becomes table-driven with a `main`
fallback.
