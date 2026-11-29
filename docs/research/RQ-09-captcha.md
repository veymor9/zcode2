# RQ-09 — CAPTCHA and challenge report

**Question.** What is the fork's CAPTCHA stack, when does it trigger, does it conflict with
the no-evasion rule, and what is the PO decision?

**Method.** Code reading of `src/proxy/captcha*.ts` and the handler's acquisition branch.

**Evidence.**

- `src/proxy/handler.ts:236-257`: on the **start-plan** path only, `acquireCaptchaWithRetry`
  obtains `verifyParam` and `region` tokens and attaches them as request headers; failure is
  a bounded retry followed by an honest `503 captcha_solver_failed` — there is no fail-open.
- `src/proxy/captcha-solver.ts` dispatches to `captcha-happy.ts` (115 KB, `@ts-nocheck`), a
  `happy-dom` renderer that evaluates the Aliyun challenge page and produces the token. It is
  lazy-loaded: "coding-plan never loads captcha" (module comment, `handler.ts:41-45`).
- `captcha-worker-dispatch.ts` runs each solve in a worker thread; `captcha-cpu-governor.ts`
  throttles it; `captcha-pool.ts` keeps a warm pool.
- This is a challenge-solving mechanism; under MASTER_PROMPT R-13/A-06 it is the thing the
  spec forbids implementing. It is **upstream code**, and the fork's start-plan path depends
  on it.

**Conclusion (PO decision, Q-6).** Leave the solver untouched. The new gateway serves
**coding-plan** accounts only (no challenge on that path) and never calls the solver. A lint
test asserts that no `src/ext/` code imports `captcha*.ts`. RQ-09 is therefore a **report**,
not a work item. Any real defect found later (e.g. an unbounded retry) would be fixed only
if it is a defect, not as an evasion improvement.

**Confidence:** high (code + explicit PO decision).

**Contract impact.** §6.10 login flow reuses the fork's flow for coding-plan only. Add the
"no `src/ext/` import of captcha" test to T-08's neighbourhood (a static check).
