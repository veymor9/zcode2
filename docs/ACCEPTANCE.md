# ACCEPTANCE — Skeptic pass

Written at G12 (Hat: Skeptic). This pass assumes nothing from earlier reports; each §5 row
is restated as a falsifiable claim, then confirmed or qualified against code and command
output. Where a claim cannot be falsified in this environment, it says so plainly.

## Environment the pass was run in

AlmaLinux 9.9, kernel 5.14, glibc 2.34, **no LAN NIC, no sudo, SELinux Disabled, no
systemd**, Bun 1.4.0 from npm. No Claude Code Desktop, no Z.AI account, no reachable SOCKS5
proxy. Everything below is therefore proven **in-process or against mocks** unless stated.

## Deterministic proof

- `bun test` → **1493 pass / 0 fail**, stable across repeated runs (a flaky soak discovered
  during this pass was fixed: the adapter's dispatch path is now total and cannot leak an
  unhandled rejection).
- `bun x tsc --noEmit` → exit 0.
- Compiled binary: `dist/zcode-proxy-linux-x64`, sha256 `f654e50e…`, carried a **real**
  `/v1/messages` end-to-end through the SOCKS5 dialer and verified TLS to a mock upstream.

## Falsification attempts, by claim

| Claim to falsify | How tried | Verdict |
|---|---|---|
| "Never more than N per account" (F-07) | 240-request soak with random faults + aborts, 3 accounts × cap 3; property tests with 5 seeds × 400 steps | **Holds** — max in-flight never exceeded cap; acquires == releases after drain |
| "Alias table per §6.1" (F-02) | dated/`[1m]`/glob/case/self-map/cycle cases | **Holds** — all rows; self-map and bad targets rejected at load |
| "SOCKS5 only, no leak" (F-01/F-11) | static guard; proxy-down test; compiled-binary strace | **Holds in code and binary** — greeting `050100`, ATYP 0x03, zero upstream requests when proxy down. Kernel DNS capture not run (no NIC) |
| "Queue keeps CCD calm" (F-08) | K1 emits only comments + ping; cancel; error-after-commit | **Holds at the protocol level** — real CCD acceptance unrun |
| "Per-account storage is safe" (F-15) | crash-between-writes, 0600/0700, lock contention, traversal, migration | **Holds** |
| "Errors are protocol-correct" (F-21) | untrusted TLS cert → must be 502 not 500 | **Initially FAILED**, then **fixed** — this pass found the dialer raising a raw Error; now `EgressError`→502, with a test |
| "Config private CA works" (F-01/G-07) | point gateway at a private-CA upstream | **Initially FAILED** — `egress.caFile` was parsed but never wired; **fixed** and tested |
| "Merge-friendly" (F-12) | `upstream-sync.sh` counts only modified upstream-owned files | **Holds** — 3 files modified (`.gitignore`, `src/index.ts` +4 lines, `src/tui/frame.ts` +9); budget 12 |
| "TUI shows the data" (F-10) | panel builders + status endpoint snapshots | **Holds for rendering**; interactive account actions are wired in the view-model but not the key/click dispatcher (G8-6) |

## Honest list of what is NOT verified here

1. **Real Claude Code Desktop** against the gateway (models, tools, sub-agents, TTL crossing,
   cancellation, failover mid-session, model switching, restart). The script
   `scripts/ext/ccd-scenario.sh` and `docs/research/ccd-checklist.md` exist for the PO.
2. **Real Z.AI upstream through a real SOCKS5 proxy** with real accounts. Only mock upstreams
   were reachable.
3. **LAN reachability** from a second host, and the **kernel-level leak capture**
   (`tcpdump`/`strace` with a live proxy).
4. **systemd / firewalld / SELinux** behavior of the unit and scripts.
5. **Real overhead** p50/p99 against a real proxy and upstream (the rig measured 1.7 ms / 26 ms
   as an upper bound to a mock).
6. **Exact CCD header/model strings** — `classify()` is built from documented shapes and
   degrades safely, but the real names are unverified.

## Definition of Done status

| §11 item | Status |
|---|---|
| Every P0 row passes; P1 done or backlogged | P0 pass against mocks/fixtures; the six unverified items above are environment limits, not code gaps. P1 (F-14) is a report per the PO decision. |
| Test matrix §9 green | Green except the PO-run items (T-03 LAN, T-05 kernel capture, T-15 host systemd, T-16 real soak). |
| Leak check on the compiled binary | Static + mock + binary strace; kernel capture pending. |
| Touch budget + sync rehearsal | **3 files / ~13 lines**, clean merge. |
| `README.fork.md` complete | T-17 test green. |
| Binary runs on clean AlmaLinux under systemd on 601 | Binary built and run here; systemd/601 needs the PO host. |
| Secrets scan | Clean (no keys, no private keys in added files). |
| `TRACEABILITY`, `GAPS`, `SECURITY`, `ACCEPTANCE`, ADRs | Present and consistent. |
| Honest open-issue list | This file, plus `docs/GAPS.md`. |

## Verdict

The gateway is **functionally complete and internally proven** for what this environment can
exercise: the Anthropic wire contract, aliasing, multi-account scheduling with a hard cap and
queue, cache affinity and failover, SOCKS5-only fail-closed egress, per-account encrypted
storage, live stats and a headless status endpoint, and a single-file binary that carries a
real request through the whole path. It is **not yet accepted on the PO's hardware or against
the real client and accounts**; that acceptance is the checklist run, and this pass does not
claim it.
