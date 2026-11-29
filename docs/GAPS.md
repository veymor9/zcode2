# GAPS

Candidates and defects found during the run, each researched before it is acted on
(MASTER_PROMPT R-17). A gap is implemented only when it measurably improves security,
reliability or efficiency **and** its upstream-diff cost is small; otherwise it stays
here with the reason. Seeds from §10 are folded in as they are walked (G8).

## Open questions that block work (mirrored in docs/gates/G0.md)

| ID | Gap | Blocks | Decision |
|---|---|---|---|
| G0-4 | The tree has no Anthropic upstream at all — the fork speaks Anthropic as a *format*, but its only providers are Z.AI and BigModel (see `docs/RECON.md` §4.6). MASTER_PROMPT §1 wants an Anthropic-protocol gateway "reaching Anthropic through SOCKS5". | G1, G3+ | **Resolved by PO 2026-11-28 (Q-1): upstream is Z.AI (model `glm-5.3-flash`); Anthropic is the client-facing wire format only. Model ids are aliased from Claude-style ids to `glm-5.3-flash`. The gateway→z.ai protocol stays the fork's original one, untouched.** |
| G0-5 | `src/proxy/captcha*.ts` is a `happy-dom` CAPTCHA solver that returns challenge tokens for start-plan requests — an evasion mechanism under R-13/A-06, yet it is upstream code the fork still ships. | G1 (RQ-09), G5 | **Resolved by PO (Q-6): leave untouched; the new gateway never calls it. RQ-09 still reports on it.** |
| G0-1 | No `upstream` git remote; the §6.12 sync rehearsal has nothing to merge from. | G2 | Add `upstream` in G2 (PO-visible change; Q-8). |
| G0-2 | No git identity configured; commits (R-20) need an author. | G0 commit | **Resolved by PO (Q-3b): `veymor9 <veymor99@gmail.com>`, repo-local config.** |
| G0-3 | Research proxy (`$RESEARCH_PROXY`, 901-909) unreachable from this host; no LAN NIC, `unshare` denied, no `tcpdump`, SELinux off, port 601 unprivileged. | G4, G9, G11 | **Awaiting PO environment (Q-2, Q-4).** |
| G0-6 | `src/proxy/ordered-transport.ts` and the captcha solver create sockets outside `fetch`; §6.11's "single dialer" lint test must have an explicit exemption list (the hook points), or these paths must be routed through it. | G4 | Decide in G2 ADR. |
| G0-7 | Bun is not installed at a persistent path; this session runs it from `$TMPDIR`. Reproducible bootstrap recorded in `docs/RECON.md` §8. | — | **Awaiting PO (Q-3).** |
| G4-1 | The fork's legacy dial-direct call sites (login, update check, `ordered-transport.ts`, CAPTCHA assets) are not routed through the dialer — they are outside the gateway's traffic but inside the same process. | G4 (documented), G-13 | Recorded as a boundary in ADR-013 and `docs/research/leak-check.md`; routing them is G-13. |
| G4-2 | `setSecureContext` is absent on Bun 1.4.0's `node:https`, so TLS rotation is a listener rebind rather than an in-place swap. | G3, G-17 | ADR-012 updated; a cert watcher with debounce is the G8/G11 follow-up. |
| G3-1 | IPv6 CIDR matching is exact-address only (`/128`); broader IPv6 prefixes are not supported. | G3 | Baseline allow-list uses RFC 1918 IPv4 + `::1/128`; broader v6 is a G-01 follow-up. |
| G8-1 | Gateway tokens were only on `/gateway/status`; `/v1/*` relied on CIDR alone. | G8 | **Closed:** `access.tokens` now gates every non-bootstrap route (models/healthz/readyz stay open for CCD startup); constant-time check; tests added. |
| G8-2 | Slow-client / FD exhaustion limits (G-04, G-11) are not implemented beyond Node socket defaults. | G8 | Backlog: needs a reverse proxy or `LimitNOFILE` + idle timeouts; documented in SECURITY.md. |
| G8-3 | Debug logging redaction is not wired for the gateway (no bodies/headers are logged today, so the risk is future-only). | G8 | Backlog with SECURITY.md note; add a redaction helper before any body logging lands. |
| G8-4 | Kernel-level leak capture (tcpdump/strace against a live proxy) needs the PO host. | G8 | Spike-level evidence in leak-check.md; PO procedure documented. |
| G8-5 | Certificate expiry warning in the TUI (G-17) not implemented. | G8 | Backlog; ADR-012 rebind reload exists. |
| G8-11 | Blanket `auth_failed` on every account: the gateway sent only `x-api-key` + `authorization`, while the coding-plan gate also requires the fork's identity headers, zcode trace headers and (for two-part keys) a V4 signature. `credit err` came from sending `Bearer <token>` to a monitor plane that wants the raw credential. | G12 | **Closed:** headers now mirror `src/proxy/upstream.ts`; quota uses the raw credential; `gateway login/auth/add` aliases work; existing accounts can be re-logged in. A strict-header mock proves the fix end-to-end. |
| G8-12 | `accounts add` ignored flag values, so `--socks5 socks5h://…` became the account name. | G12 | **Closed:** the positional parser skips value-taking flags. |
| G8-13 | Without credit, ties broke by account id, so one account took every request. | G12 | **Closed:** ties balance on lifetime request counts. |
| G8-10 | R-14 ("never hardcode/commit the research proxy address") versus the PO's request that the first-run config default to `192.168.7.7:904`. | G11 | **PO decision 2026-11-29: hardcode in code.** The generated config pins that egress; R-14 stays in force for all other files. Recorded in ADR-014. |
| G8-6 | TUI account actions (enable/solo/rename/remove/login) are declared in the view-model and key-help but their event wiring into `src/tui/app.ts` is deferred. | G8 | **Partially closed:** account management moved to `zcode-proxy gateway accounts list/add/import/enable/disable/remove` (headless, tested). The live TUI stats feed and key bindings remain backlog. |
| G8-7 | ADR-006 specifies config hot reload (mtime watcher). Not implemented: the gateway reads the config once at start. README corrected to say so. | G8 | Backlog (G-14). Restart to apply config or cert changes. |
| G8-8 | The systemd unit shipped with `ExecStart=… serve`, but `serve` never starts the gateway listener; the unit could not have worked. | G11 | **Closed:** unit now runs `gateway /etc/zcode-gateway/config.yaml` (the headless entry). |
| G8-9 | HTTP 429/401/402/403 never moved an account into `cooling`/`auth_failed` and never triggered failover: the adapter only reacted to thrown errors, so a rate-limited account stayed "active" and every request kept using it. | G6/G12 | **Closed:** `classifyStatus()` maps status → state, `retry-after` is honored, and the adapter requeues to the front of the queue excluding the failed account up to `min(eligible, 3)` attempts (cap fixed at admission). Tests: 429 failover → other account's 200; single-account 429 surfaces unchanged. |

## §10 seeds (walked in G8)

Not yet evaluated; kept here so the G8 walk starts from the spec's own list:
G-01 inbound CIDR allow-list + tokens, G-02 protected status/admin surface,
G-03 upstream host pinning, G-04 body/header limits and slow-client protection,
G-05 graceful shutdown + SIGHUP reload, G-06 circuit breaker/backoff/retry budget,
G-07 optional per-account SOCKS5 exit, G-08 log redaction/rotation/journald,
G-09 monotonic timers and clock skew, G-10 liveness/readiness, G-11 FD limits and idle
limits, G-12 persisted stats ring, G-13 fork update/telemetry via the dialer,
G-14 atomic config hot reload, G-15 headroom-aware balancing, G-16 account store
backup/restore/wipe, G-17 certificate expiry warning (ACME only if cheap).
