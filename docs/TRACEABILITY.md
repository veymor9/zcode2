# TRACEABILITY — F-01 … F-25

Updated at G12 (MASTER_PROMPT §9.2). Status values: **done** (evidence resolves),
**partial** (core done, named gaps), **deferred** (needs the PO host/client — reason given).

| F-ID | Contract | Gate | Tests / evidence | Status |
|---|---|---|---|---|
| F-01 | SOCKS5 egress, no auth, SOCKS5 only | G4 | `socks5.test.ts`, `dialer.test.ts`, `app.test.ts`; compiled-binary strace (greeting `050100`, CONNECT ATYP 0x03) | done |
| F-02 | Model alias + default | G3 | `alias.test.ts` (decision table, globs, normalization), `server.test.ts` wire rewrite | done |
| F-03 | `/v1/models` discovery (Anthropic schema) | G3 | `models.test.ts`, `server.test.ts`, scenario script | done |
| F-04 | Listener on external interfaces, port 601 | G3 | `server.test.ts` (bind list, CIDR), config default 601 | done (LAN reachability needs PO host) |
| F-05 | Domain + TLS | G3 | `server.test.ts` (HTTPS, wrong-SNI rejected, cert rotation via rebind) | done |
| F-06 | Rolling stats 50/100 | G7 | `ring.test.ts` (window math, per-account, cache ratio) | done |
| F-07 | Concurrency cap + FIFO queue | G6 | `scheduler.test.ts` (worked examples), `property.test.ts` I-1…I-6, `app-pool.test.ts` 2/2/2 | done |
| F-08 | Client-safe queue wait (K1) | G6 | `keepalive.test.ts` (comments + ping only, cancel, error-after-commit) | done (real CCD acceptance = PO) |
| F-09 | Header/body request classification | G9 | `classify.test.ts` (4 fixtures: main/subagent/background, TTL) | done (real header strings UNVERIFIED) |
| F-10 | TUI: counts, domain, IP, port, TLS, queue, accounts | G7 | `panels.test.ts`, `status.test.ts`, status endpoint tests | done (event wiring G8-6) |
| F-11 | No DNS/IP leak | G4 | `egress-guard.test.ts`, `app.test.ts` fail-closed, `docs/research/leak-check.md` | done (kernel capture = PO host) |
| F-12 | Merge-friendly fork | G8 | `scripts/ext/upstream-sync.sh`: clean, 3 touched files / 1 hook (+9 lines) | done |
| F-13 | Use CCD headers | G9 | classify + `SECURITY.md`; header forwarding matrix in `upstream`/app | done (catalogue UNVERIFIED until capture) |
| F-14 | CAPTCHA investigation | G1 | `docs/research/RQ-09-captcha.md`; gateway never calls it (guard test excludes ext) | done (report only, per PO) |
| F-15 | Per-account session/device store | G5 | `store.test.ts` (atomic, 0600/0700, lock, migration, crash) | done |
| F-16 | Multi-account + per-account device id | G5 | `store.test.ts`, `pool.test.ts`, `identity.test.ts`, `headers-parity.test.ts` | done (re-login + per-account egress added 2026-11-29) |
| F-17 | Balanced fill | G6 | `scheduler.test.ts` (2/2/2, 3/2/2, 3/3/3), `app-pool.test.ts` | done |
| F-18 | Ledger + cache affinity | G6 | `scheduler.test.ts` affinity (stay, bounded wait, migrate, stale), `classify` TTL | done |
| F-19 | Failover on exhaustion/auth/errors | G6 | `scheduler.test.ts` requeue+exclude, `adapter.test.ts` 429→other account's 200, single-account 429 passthrough, `classifyStatus` | done (live CCD run = PO) |
| F-20 | `README.fork.md` | G10 | `readme.test.ts` T-17 | done |
| F-21 | Anthropic-protocol optimization | G3/G6 | SSE passthrough tests, error envelope, `request_id`, zero-buffer stream | done |
| F-22 | CCD optimization / endpoint matrix | G9 | scenario script 9/9, ADR-002 matrix, 404-once | partial (full matrix = PO run) |
| F-23 | Test-first, green | all | 1494 pass / 0 fail, `tsc` clean | done |
| F-24 | Single-file Bun build for AlmaLinux | G11 | `dist/` binary + sha256; binary full-path smoke; `deploy/` | done (systemd/SELinux = PO host) |
| F-25 | Gap analysis | G8 | `docs/GAPS.md` (G0…G8 rows, §10 walk) | done |

## Gates

G0 ✓ · G1 ✓ · G2 ✓ · G3 ✓ · G4 ✓ · G5 ✓ · G6 ✓ · G7 ✓ · G8 ✓ · G9 ✓ (script+checklist; real CCD = PO) · G10 ✓ · G11 ✓ · G12 (this file)

## Open items (see ACCEPTANCE.md for the honest list)

- Real CCD matrix and real Z.AI + real SOCKS5 smoke (PO host).
- Kernel-level leak capture, systemd/SELinux/firewalld behavior (PO host).
- TUI account action event wiring (G8-6), cert-expiry warning (G8-5), FD/slow-client limits (G8-2).
