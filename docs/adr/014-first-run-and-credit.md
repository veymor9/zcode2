# ADR-014 — First-run bootstrap, sessions directory, credit-aware dispatch

Date: 2026-11-29. Status: accepted (PO request). Contract: F-04, F-06, F-10, F-15, F-16.

## Context

The gateway shipped with a hand-written `config.yaml` and one auto-imported legacy
credential. The PO asked for a deployment that works from the bare binary:

- a config file created next to the binary on first start, with defaults;
- port 601 by default, a domain, `ssl/` key paths, `sessions/` account paths, `data/`;
- a real generated bearer token;
- a default SOCKS5 egress;
- an error log next to the binary;
- per-account credit in the TUI (remaining, live concurrency, queue depth, totals) that
  refreshes every 3 minutes or after 2M tokens;
- `gateway accounts add <name>` performing the login and writing the session file, with
  lowercase a-z/0-9/underscore names;
- credit-based dispatch priority with an operator priority fallback, and an exhaustion
  waitlist that returns only on human confirmation or recovering credit.

## Decision

1. **Bootstrap.** `bootstrapFirstRun(dir)` creates `config.yaml` (0600), `ssl/`, `sessions/`,
   `data/` and `gateway-errors.log` when the config is missing. It never overwrites. The
   generated config listens on `0.0.0.0:601` and stores a freshly generated 32-char bearer
   token (printed once).
2. **Default egress.** The generated config pins `socks5h://192.168.7.7:904`. This is the
   PO's decision (2026-11-29) and OVERRIDES R-14 for the product default: the address is
   committed inside `first-run.ts`. R-14's "never hardcode" remains in force for research
   notes, tests and any other file. Operators deploying elsewhere change this one line.
3. **Sessions directory.** `accounts.sessionsDir` (default `./sessions`) is scanned at
   startup: each `<name>.json` becomes an account `<name>`. Files are the fork's encrypted
   `{ encrypted }` envelope or a plain `{ accessToken | jwt }`. Names are validated
   (`^[a-z0-9_]{1,64}$`); invalid names, duplicates and unparseable files are skipped with a
   reason, never deleted.
4. **Names.** Account labels are lowercase a-z/0-9/underscore only; `create()` enforces it
   and rejects duplicates. `add <name>` logs in through the fork's own poll flow, writes the
   encrypted `sessions/<name>.json`, and registers the account — a failed login leaves no
   half-created account. `--no-login` registers the name for a later `import`.
5. **Credit refresh.** A `QuotaRefresher` scrapes each account's coding-plan monitor endpoint
   through the SOCKS5 dialer every `quota.refreshMs` (default 180000) or after
   `quota.refreshAfterTokens` (default 2_000_000) consumed tokens, whichever first. The
   scrape is serialized and never throws.
6. **Dispatch preference.** `pick()` ranks eligible accounts by (a) known credit remaining
   (or lower used share), then (b) the operator `priority`, then balanced fill. The per-account
   cap always wins over credit. An exhausted snapshot parks the account on the **waitlist**
   (state `exhausted`); it returns automatically when a later scrape shows credit, or on
   `gateway accounts release`.
7. **TUI.** A standalone dashboard (`gateway --tui`, auto on a TTY) renders the same
   view-model as `GET /gateway/status`: per-account credit, live in-flight, totals, queue,
   aliases and recent requests.
8. **Errors.** `gateway-errors.log` next to the config receives `console.warn`/`error` and
   startup failures, so a service that dies leaves evidence.

## Consequences

- The bare `gateway` binary is a complete deployment once accounts are dropped in.
- R-14 is consciously narrowed; `docs/GAPS.md` records it.
- Auto-TLS activates when `ssl/fullchain.pem` and `ssl/privkey.pem` exist and no `tls:`
  block is present.
- Credit scrapes use the same upstream contract as the fork's quota panel (no new protocol).

## References

- `src/ext/bootstrap/first-run.ts`, `src/ext/accounts/{credit,login,store,pool}.ts`,
  `src/ext/tui/dashboard.ts`, `src/ext/scheduler/scheduler.ts` (`pick`).
