# FORK_PATCHES

Every edit this fork makes to an upstream-owned file lives here: the file, the anchor
text the hook attaches to, the feature id, the purpose, and how to re-apply it after an
upstream merge. New code lives under `src/ext/` and needs no entry beyond its own
directory. The upstream touch budget (MASTER_PROMPT §6.12) is at most 12 files and 150
changed lines, excluding the lockfile; this ledger is how that number is audited
(T-14).

Status: hooks are landing from G7 onward. Budget used: **1 file** (`src/tui/frame.ts`).

| # | File | Anchor | Feature id | Purpose | Re-apply |
|---|---|---|---|---|---|
| 1 | `src/tui/frame.ts` | `toast:` field in `FrameState`; `// --- Toast + footer` after the Logs card | gateway-tui | Adds an optional `gateway?: { lines }` field and emits those lines after the log card. The ext layer (`src/ext/tui/panels.ts`) owns the content and colors. | Re-add the field and the 6-line emit block (search `FORK-HOOK gateway-tui`). |

## Conventions

- A hook is at most ~5 lines and carries a marker comment: `// FORK-HOOK <feature-id>`.
- Hooks delegate into `src/ext/`; they never host logic themselves.
- No reformatting, renaming, moving, or lint sweeps in upstream files.
- Re-application fallback: the hook commits are kept as a patch queue
  (`git format-patch` of hook-only commits), so a conflicting merge can be redone from
  the queue instead of from memory.
