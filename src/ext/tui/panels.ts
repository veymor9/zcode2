/**
 * TUI gateway panels (ADR-011, §6.13).
 *
 * Pure builders returning the same `{ text, regions }` shapes the upstream
 * renderer uses, so they are snapshot-testable with no terminal. One thin hook
 * in `src/tui/frame.ts` appends this block when gateway state is present.
 *
 * A `ClickAction` is widened with gateway-only actions via a local type; the
 * upstream `findRegion` still matches on row/col and the app's hook dispatches
 * gateway actions into `src/ext/tui/actions.ts`.
 */

export interface GatewayView {
  addresses: string[];
  tls: boolean;
  domain?: string;
  queueLength: number;
  oldestWaitMs: number;
  perAccountCap: number;
  accounts: Array<{
    id: string;
    label: string;
    state: string;
    eligible: boolean;
    requests: number;
    inFlight: number;
    deviceIdShort: string;
  }>;
  windows: Array<{ window: number; count: number; avgTotalMs: number | null; avgQueueWaitMs: number | null; avgTtfbMs: number | null; errorRate: number | null; cacheHitRatio: number | null }>;
  aliases: Record<string, string>;
  defaultModel: string;
  recent: Array<{ time: string; model: string; account: string; status: number; queueWaitMs: number; totalMs: number }>;
  selectedAccountId?: string;
}

export interface GatewayPanelLine {
  text: string;
  /** Optional click target: account id for account rows. */
  accountId?: string;
}

export interface GatewayPanel {
  lines: GatewayPanelLine[];
  /** Row index (relative to the panel) that is the selected account row. */
  selectedRow: number | null;
  title: string;
}

const SGR = {
  reset: "\x1b[0m",
  dim: "\x1b[90m",
  bold: "\x1b[1m",
  green: "\x1b[32m",
  amber: "\x1b[33m",
  red: "\x1b[31m",
  cyan: "\x1b[36m",
  sel: "\x1b[38;2;255;255;255;48;2;31;111;235m",
};

function ms(v: number | null): string {
  return v === null ? "—" : `${Math.round(v)}ms`;
}
function pct(v: number | null): string {
  return v === null ? "—" : `${(v * 100).toFixed(0)}%`;
}

function stateColor(state: string): string {
  switch (state) {
    case "active": return SGR.green;
    case "cooling":
    case "exhausted":
    case "unhealthy": return SGR.amber;
    case "auth_failed":
    case "disabled": return SGR.red;
    default: return SGR.dim;
  }
}

/** Header: bind addresses, TLS, queue load, default model. */
export function buildGatewayHeader(v: GatewayView): GatewayPanel {
  const tls = v.tls ? `${SGR.green}TLS${SGR.reset}${v.domain ? ` ${v.domain}` : ""}` : `${SGR.red}plain${SGR.reset}`;
  return {
    title: "Gateway",
    selectedRow: null,
    lines: [
      { text: `${SGR.bold}Gateway${SGR.reset} ${v.addresses.join(", ")} · ${tls} · model ${SGR.cyan}${v.defaultModel}${SGR.reset}` },
      { text: `${SGR.dim}queue${SGR.reset} ${v.queueLength} waiting · oldest ${Math.round(v.oldestWaitMs / 1000)}s · cap/account ${v.perAccountCap}` },
    ],
  };
}

/** Accounts panel: selectable rows. */
export function buildAccountsPanel(v: GatewayView): GatewayPanel {
  const lines: GatewayPanelLine[] = [];
  let selectedRow: number | null = null;
  lines.push({ text: `${SGR.bold}Accounts${SGR.reset}` });
  for (const a of v.accounts) {
    const sel = v.selectedAccountId === a.id;
    if (sel) selectedRow = lines.length;
    const marker = sel ? "▸" : " ";
    const color = stateColor(a.state);
    const body = `${marker} ${a.label} ${SGR.dim}(${a.deviceIdShort})${SGR.reset} ${color}${a.state}${SGR.reset} · ${a.inFlight}/${v.perAccountCap} · ${a.requests} req`;
    lines.push({ text: sel ? `${SGR.sel}${body}${SGR.reset}` : body, accountId: a.id });
  }
  if (v.accounts.length === 0) lines.push({ text: `${SGR.dim}no accounts — press a to add${SGR.reset}` });
  return { title: "Accounts", lines, selectedRow };
}

/** Stats: the 50 and 100 windows, global. */
export function buildStatsPanel(v: GatewayView): GatewayPanel {
  const lines: GatewayPanelLine[] = [{ text: `${SGR.bold}Stats${SGR.reset}` }];
  for (const w of v.windows) {
    lines.push({
      text: `last ${w.window} (n=${w.count}): total ${ms(w.avgTotalMs)} · queue ${ms(w.avgQueueWaitMs)} · ttfb ${ms(w.avgTtfbMs)} · err ${pct(w.errorRate)} · cache ${pct(w.cacheHitRatio)}`,
    });
  }
  return { title: "Stats", lines, selectedRow: null };
}

/** Alias table + recent decisions. */
export function buildAliasPanel(v: GatewayView): GatewayPanel {
  const lines: GatewayPanelLine[] = [{ text: `${SGR.bold}Aliases${SGR.reset} → default ${v.defaultModel}` }];
  const entries = Object.entries(v.aliases);
  if (entries.length === 0) lines.push({ text: `${SGR.dim}no aliases${SGR.reset}` });
  for (const [from, to] of entries.slice(0, 8)) lines.push({ text: `  ${from} → ${to}` });
  return { title: "Aliases", lines, selectedRow: null };
}

/** Recent requests: time, model, account, status, timings. */
export function buildRecentPanel(v: GatewayView): GatewayPanel {
  const lines: GatewayPanelLine[] = [{ text: `${SGR.bold}Recent${SGR.reset}` }];
  for (const r of v.recent) {
    const color = r.status >= 400 ? SGR.red : SGR.green;
    lines.push({ text: `${r.time} ${r.model} ${SGR.dim}${r.account}${SGR.reset} ${color}${r.status}${SGR.reset} q${r.queueWaitMs}ms t${r.totalMs}ms` });
  }
  return { title: "Recent", lines, selectedRow: null };
}

/** All panels in render order, plus a key-help line. */
export function buildGatewayFrame(v: GatewayView): { lines: GatewayPanelLine[]; titles: string[] } {
  const panels = [buildGatewayHeader(v), buildAccountsPanel(v), buildStatsPanel(v), buildAliasPanel(v), buildRecentPanel(v)];
  const lines: GatewayPanelLine[] = [];
  for (const p of panels) lines.push(...p.lines);
  lines.push({ text: `${SGR.dim}[enter] select · [e] enable · [o] solo · [l] login · [r] rename · [d] remove${SGR.reset}` });
  return { lines, titles: panels.map((p) => p.title) };
}
