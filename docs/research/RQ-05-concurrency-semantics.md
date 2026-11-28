# RQ-05 — Upstream concurrency semantics

**Question.** What counts as "concurrent" for a Z.AI coding-plan account, does
`count_tokens` count, and what does the upstream return when the ceiling is exceeded?

**Method.** Code reading of the fork (the comments record live observations) plus the fork's
captcha-pool sizing comment. Live measurement against Z.AI is not possible in this session
(no credentialed account, and the sandbox has no route to test one); mark the numbers
**UNVERIFIED** and let the scheduler not depend on them.

**Evidence.**

- `src/proxy/captcha-pool.ts:88` records "an order of magnitude above the 5-concurrency"
  ceiling of start-plan — i.e. start-plan enforces ~5 concurrent requests upstream.
- The fork has **no local semaphore** for LLM traffic; concurrency was left to the upstream.
- Z.AI's Anthropic-compatible endpoint (`api.z.ai/api/anthropic/v1/messages`) is the same
  Messages API surface; a stream holds the connection until `message_stop`, so a slot is
  held for the whole generation.
- `count_tokens` is a separate endpoint in the fork's own model: `POST /v1/messages` only
  is routed today (`src/server/server.ts:169`); a count-tokens route does not exist.

**Conclusion.** Define "slot" as *dispatch → last byte of the upstream response*, matching
the spec's §6.3. `count_tokens` is **FORWARD without a slot** by default (it is cheap and its
upstream limit behaviour is unknown), but it still requires a healthy account. The PO's
per-account cap of 3 is a *local safety* cap below the observed upstream ceiling of ~5, which
is the right direction. Exceeded-upstream behaviour (429/529) is handled by the failover
matrix, not by trusting a fixed status.

**Confidence:** medium for the ~5 ceiling (fork comment, 2026-10-23 live note), low for
`count_tokens` accounting.

**Contract impact.** §6.3: slot lifetime confirmed; `count_tokens` no-slot default adopted.
