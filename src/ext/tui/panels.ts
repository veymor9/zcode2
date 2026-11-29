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
  /** Completed requests across all accounts. */
  totalRequests?: number;
  /** Requests in flight across all accounts right now. */
  totalInFlight?: number;
  accounts: Array<{
    id: string;
    label: string;
    state: string;
    eligible: boolean;
    requests: number;
    inFlight: number;
    deviceIdShort: string;
    priority?: number;
    egress?: string;
    credit?: {
      remaining?: number;
      usedRatio?: number;
      level?: string;
      at: number;
      error?: string;
      waiting?: boolean;
      windows: Array<{ type: string; remaining?: number; total?: number; usedRatio?: number; resetAt?: number }>;
    };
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

function creditText(c: GatewayView["accounts"][number]["credit"]): string {
  if (!c) return `${SGR.dim}credit —${SGR.reset}`;
  if (c.error) return `${SGR.red}credit err${SGR.reset}`;
  const bits: string[] = [];
  if (c.remaining !== undefined) bits.push(`left ${fmtTokens(c.remaining)}`);
  else if (c.usedRatio !== undefined) bits.push(`${Math.round(c.usedRatio * 100)}% used`);
  for (const w of c.windows.slice(0, 2)) {
    const pct = w.usedRatio !== undefined ? `${Math.round(w.usedRatio * 100)}%` : w.remaining !== undefined ? `${fmtTokens(w.remaining)} left` : "";
    if (pct) bits.push(`${w.type.replace(/_LIMIT$/, "").toLowerCase()} ${pct}`);
  }
  if (c.waiting) bits.push(`${SGR.amber}waiting${SGR.reset}`);
  return bits.length > 0 ? bits.join(" · ") : `${SGR.dim}credit —${SGR.reset}`;
}

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(0)}k`;
  return String(Math.round(n));
}

/** Header: bind addresses, TLS, queue load, totals, default model. */
export function buildGatewayHeader(v: GatewayView): GatewayPanel {
  const tls = v.tls ? `${SGR.green}TLS${SGR.reset}${v.domain ? ` ${v.domain}` : ""}` : `${SGR.red}plain${SGR.reset}`;
  const totals =
    v.totalRequests !== undefined
      ? ` · ${SGR.cyan}${v.totalRequests}${SGR.reset} done · ${SGR.cyan}${v.totalInFlight ?? 0}${SGR.reset} running`
      : "";
  return {
    title: "Gateway",
    selectedRow: null,
    lines: [
      { text: `${SGR.bold}Gateway${SGR.reset} ${v.addresses.join(", ")} · ${tls} · model ${SGR.cyan}${v.defaultModel}${SGR.reset}${totals}` },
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
    const prio = a.priority !== undefined && a.priority !== 0 ? ` ${SGR.dim}p${a.priority}${SGR.reset}` : "";
    const egress = a.egress ? ` ${SGR.dim}via ${a.egress}${SGR.reset}` : "";
    const body = `${marker} ${a.label} ${SGR.dim}(${a.deviceIdShort})${SGR.reset}${prio} ${color}${a.state}${SGR.reset} · ${SGR.cyan}${a.inFlight}${SGR.reset}/${v.perAccountCap} live · ${a.requests} req${egress} · ${creditText(a.credit)}`;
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
