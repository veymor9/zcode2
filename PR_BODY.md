# Multi-account Anthropic-protocol gateway on Z.AI (fork)

Turns the fork into a drop-in `ANTHROPIC_BASE_URL` endpoint for Claude Code Desktop that
speaks the **Anthropic Messages protocol** to the client and forwards to **Z.AI
(`glm-5.3-flash`)** through a **no-auth SOCKS5 egress**, spreading load over several Z.AI
accounts under a hard per-account cap with a FIFO queue, cache affinity and failover.

Implemented gate by gate (G0–G12) per `MASTER_PROMPT.md`. Every gate has a report under
`docs/gates/`, a tag `gate/G#-pass`, and its own commit.

## What this adds

- **Anthropic surface**: `POST /v1/messages` (stream/non-stream), `POST /v1/messages/count_tokens`,
  `GET /v1/models` and `/v1/models/{id}` with the official schema, and the error envelope with
  `request_id` (§6.9 / ADR-002).
- **Model aliasing** (ADR-003): dated ids, `[1m]` suffixes and globs resolve to `glm-5.3-flash`;
  unknown ids fall back to the default; hot-reloadable.
- **Scheduler** (ADR-008, §6.3): per-account cap (default 3), FIFO queue, balanced fill
  (2/2/2 before any third), bounded affinity wait with migration, failover before the first
  byte, exactly-once slot release. The worked-example table and invariants I-1…I-6 are tests;
  a 240-request soak with faults and aborts leaks no slot.
- **SOCKS5-only egress** (ADR-013): a hand-rolled `node:net`+`node:tls` dialer (Bun 1.4.0's
  `fetch` has no SOCKS5 — measured), no-auth, hostname addressing (ATYP 0x03), TLS
  verification, fail-closed, a static guard that forbids other socket creation in new code.
- **Per-account storage** (ADR-010): the fork's AES-GCM credential format per account,
  0600/0700, atomic temp→fsync→rename→dir-fsync, advisory lock, non-destructive legacy import,
  stable per-account device ids and a deterministic `metadata.user_id` rewrite (ADR-004).
- **Observability** (ADR-011): rolling 50/100 windows (count, total, queue wait, TTFB, error
  rate, cache-hit ratio) global and per account; a loopback-only, token-guarded
  `GET /gateway/status`; TUI panels via a single 9-line hook in `src/tui/frame.ts`.
- **TLS + access control** (ADR-012): optional domain/TLS with SNI check and certificate
  rotation by listener rebind; CIDR allow-list on the socket peer; optional gateway tokens on
  every non-bootstrap route.
- **Headless entry + deploy**: `zcode-proxy gateway [config.yaml]` and `deploy/` (systemd unit
  with `CAP_NET_BIND_SERVICE`, firewalld and SELinux helpers, install README).
- **Docs**: `README.fork.md` (English + Persian quick-start), 13 ADRs, `docs/SECURITY.md`
  (8-threat model), `docs/RECON.md`, `docs/GAPS.md`, `docs/TRACEABILITY.md`,
  `docs/ACCEPTANCE.md`, research files RQ-01…RQ-10, `scripts/ext/ccd-scenario.sh` and a
  PO-run CCD checklist.

## Merge-friendliness

New code lives in `src/ext/` (22 source files, 26 test files). Upstream files receive only
thin hooks, recorded in `FORK_PATCHES.md`:

| File | Change |
|---|---|
| `src/index.ts` | +4 lines: `gateway` subcommand hook and one help line |
| `src/tui/frame.ts` | +9 lines: optional `gateway` field and an emit block |
| `.gitignore` | dist/spike certs |

`scripts/ext/upstream-sync.sh` counts only **modified upstream-owned** files: **3 of 12**
budget, and the merge rehearsal against `TriDefender/zcode-api` is clean.

## Verification

- `bun test` → **1493 pass / 0 fail** (stable across repeated runs; the pass also fixed a
  flaky soak by making the adapter dispatch path total).
- `bun x tsc --noEmit` → clean.
- Compiled single-file binary (`dist/zcode-proxy-linux-x64`, sha256 recorded in `dist/`) carried
  a **real** `/v1/messages` end-to-end through the SOCKS5 dialer and verified TLS.
- `scripts/ext/ccd-scenario.sh` → 9/9 PASS against a running gateway.

## Bugs found and fixed while proving the binary

1. TLS/network failures surfaced as **500 internal**; now **502 `api_error`** with a test.
2. `egress.caFile` was parsed but never wired into the dialer; fixed and tested.

## Not verified here (needs the PO's environment)

Real Claude Code Desktop, real Z.AI accounts through a real SOCKS5 proxy, kernel-level DNS
leak capture, systemd/firewalld/SELinux behavior, and real-threshold overhead. The scripts and
checklists for those are included; `docs/ACCEPTANCE.md` lists them plainly.

## Risk

Spreading load across several consumer accounts, and routing a subscription login through a
gateway, may conflict with the provider's terms. Documented in `README.fork.md`; the gateway
adds no challenge evasion (the fork's existing CAPTCHA solver is never called — R-13).

🤖 Generated with [Claude Code](https://claude.com/claude-code)
