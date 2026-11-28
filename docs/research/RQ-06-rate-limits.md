# RQ-06 — Rate-limit and exhaustion signals

**Question.** Which status codes, headers and body fields signal rate limiting, quota
exhaustion or account trouble on the Z.AI upstream, and how should the gateway react?

**Method.** Code reading of the fork's error handling and the official Anthropic error
taxonomy (RQ-02). Z.AI-specific codes are **UNVERIFIED** without a credentialed account.

**Evidence.**

- The fork passes translated upstream errors through with the real status/body
  (`src/proxy/handler.ts:995-1009`). It recognizes a captcha challenge by header or body
  `{"code":3007}` and a highspeed-card rejection by 401/`biz 3402`.
- The fork's `errorResponse` already emits the Anthropic envelope. The official error types
  are in RQ-02.
- Anthropic semantics for CCD: the TS SDK retries on 408/409/429/5xx with `retry-after`;
  a 429 without `retry-after` (spend cap) should not be retried aggressively.

**Conclusion.** Account-state mapping: `429` → **cooling** (honour `retry-after`, else
exponential backoff with jitter); `529`/`overloaded_error` → **cooling**; 401 → refresh the
Z.AI credential once, then **auth_failed**; 403 at account level → **auth_failed**;
quota/credit signals (to be identified from a real account's body) → **exhausted** with the
reset time from headers/body if present; five consecutive network/5xx failures →
**unhealthy** (circuit breaker). On exhaustion of all accounts, synthesize `429` or `529`
with `retry-after` = the earliest known recovery.

**Confidence:** high for the Anthropic side; medium for Z.AI's exact quota fields, which is
why the state machine's "exhausted" trigger is data-driven (a regex/field table in config)
rather than hardcoded.

**Contract impact.** §6.4 and §6.9 adopted; add a config table for Z.AI quota signals.
