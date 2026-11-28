# ADR-007 — Extension namespace, hook budget and upstream sync

Date: 2026-11-28. Status: accepted. Contract: §6.12, R-04, R-20.

## Context

The fork currently has **no divergence** from upstream (`docs/RECON.md` §1), so every edit to
an existing file raises merge cost. G2 must fix where new code lives and how it attaches.

## Decision

- **Namespace.** All new code lives under `src/ext/`. New tests under `tests/ext/`. New docs
  under `docs/`, `README.fork.md`, never editing upstream docs.
- **Hooks.** An upstream file receives at most ~5 lines ending with `// FORK-HOOK <id>`,
  delegating into `src/ext/`. No reformatting, renaming, moving, or lint sweeps.
- **Budget.** At most **12 upstream files** and **150 changed lines** (excluding the
  lockfile). Current planned hook sites (to be finalized in G2):
  `src/index.ts` (start the gateway alongside `serve`), `src/server/server.ts` (route +
  gateway pre-dispatch), `src/proxy/handler.ts` (admission + egress fetch swap),
  `src/config/loader.ts` + `types.ts` (parse `gateway:`), `src/tui/app.ts` + `frame.ts`
  (panels), `src/auth/store.ts` (per-account path seam). That is 7 files, within budget.
- **Ledger.** `FORK_PATCHES.md` lists each hook with anchor text and feature id. Re-apply
  fallback: `git format-patch` of hook-only commits, kept as a patch queue.
- **Sync rehearsal.** `scripts/ext/upstream-sync.sh` adds an `upstream` remote
  (`TriDefender/zcode-api`) if missing, fetches, merges upstream `master` into a throwaway
  branch, prints conflicts and runs `bun test`. Rehearsed at G2 (baseline), G8, G12.

## Consequences

- New dependencies are avoided; the SOCKS5 dialer uses built-ins only (RQ-10).
- Any upstream file not on the hook list stays byte-identical, making future merges trivial.

## References

- §6.12; `docs/RECON.md` §1; `FORK_PATCHES.md`.
