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
| G0-3 | Research proxy `192.168.7.7:901-909` unreachable from this host; no LAN NIC, `unshare` denied, no `tcpdump`, SELinux off, port 601 unprivileged. | G4, G9, G11 | **Awaiting PO environment (Q-2, Q-4).** |
| G0-6 | `src/proxy/ordered-transport.ts` and the captcha solver create sockets outside `fetch`; §6.11's "single dialer" lint test must have an explicit exemption list (the hook points), or these paths must be routed through it. | G4 | Decide in G2 ADR. |
| G0-7 | Bun is not installed at a persistent path; this session runs it from `$TMPDIR`. Reproducible bootstrap recorded in `docs/RECON.md` §8. | — | **Awaiting PO (Q-3).** |
| G4-1 | The fork's legacy dial-direct call sites (login, update check, `ordered-transport.ts`, CAPTCHA assets) are not routed through the dialer — they are outside the gateway's traffic but inside the same process. | G4 (documented), G-13 | Recorded as a boundary in ADR-013 and `docs/research/leak-check.md`; routing them is G-13. |
| G4-2 | `setSecureContext` is absent on Bun 1.4.0's `node:https`, so TLS rotation is a listener rebind rather than an in-place swap. | G3, G-17 | ADR-012 updated; a cert watcher with debounce is the G8/G11 follow-up. |
| G3-1 | IPv6 CIDR matching is exact-address only (`/128`); broader IPv6 prefixes are not supported. | G3 | Baseline allow-list uses RFC 1918 IPv4 + `::1/128`; broader v6 is a G-01 follow-up. |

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
