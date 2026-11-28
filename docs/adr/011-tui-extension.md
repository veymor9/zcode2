# ADR-011 — TUI extension approach

Date: 2026-11-28. Status: accepted. Contract: §6.13.

## Context

The TUI is a hand-rolled ANSI renderer: `buildFrame` is a pure function of `FrameState`
returning text plus click regions (`src/tui/frame.ts`), and `src/tui/app.ts` wires input and
state. Adding panels means touching both upstream files, which ADR-007 budgets as hooks.

## Decision

- `src/ext/tui/panels.ts` exports pure builders: `buildGatewayHeader(ctx)`,
  `buildLoadPanel(ctx)`, `buildStatsTable(ctx)`, `buildAccountsPanel(ctx)`,
  `buildAliasPanel(ctx)`, `buildRecentRequests(ctx)`. Each returns lines + click regions in
  the same shapes `frame.ts` already uses, so they are unit-testable without a terminal.
- `src/tui/frame.ts` gets **one hook**: after building the upstream cards, append
  `buildGatewayFrame(ctx)` when `gateway` state is present (~4 lines, `// FORK-HOOK tui`).
- `src/tui/app.ts` gets **one hook**: route key/mouse events whose regions belong to the
  gateway panels into `src/ext/tui/actions.ts` (~5 lines).
- Headless equivalence: `GET /gateway/status` (loopback + token) returns the same view-model
  that the panels render (G-10 readiness uses it too).

## Consequences

- Rendering stays deterministic and testable (no terminal in tests).
- Mouse and keyboard account selection are handled in the ext layer; the upstream renderer
  only knows rectangles.

## References

- §6.13; `src/tui/frame.ts`, `src/tui/app.ts`.
