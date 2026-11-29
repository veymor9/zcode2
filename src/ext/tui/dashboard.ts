/**
 * Standalone gateway dashboard (TUI, §6.13).
 *
 * The fork's own TUI drives the fork's proxy server; the gateway is a separate
 * listener, so `zcode-proxy gateway --tui <config>` runs this small ANSI
 * dashboard over the same view-model the status endpoint serves. It is the
 * live operator surface: per-account credit, live concurrency, queue depth,
 * totals and recent requests, refreshed on a timer.
 *
 * Deliberately dependency-free (no Ink): the panel builders in `panels.ts`
 * already emit the fork's `{ text }` line shape, and this only composes them.
 */

import type { GatewayStatus } from "../stats/status.js";
import { buildGatewayFrame, type GatewayView } from "./panels.js";
import type { RequestRecord } from "../stats/ring.js";

const DIM = "\x1b[90m";
const BOLD = "\x1b[1m";
const RESET = "\x1b[0m";
const CLEAR = "\x1b[2J\x1b[H";
const HIDE = "\x1b[?25l";
const SHOW = "\x1b[?25h";

export interface DashboardOptions {
  /** The gateway view-model (status endpoint source of truth). */
  status(): GatewayStatus;
  /** Recent request records (stats ring). */
  recent(max: number): RequestRecord[];
  /** Force a credit refresh (TUI `r`). */
  refreshCredits(): Promise<void>;
  /** Render cadence (ms). Default 1000. */
  intervalMs?: number;
  /** TUI key handling; only `r` (refresh), `q`/Ctrl-C (quit). */
  onQuit?(): void;
  out?: NodeJS.WriteStream;
  in?: NodeJS.ReadStream;
}

export function toView(status: GatewayStatus, recent: RequestRecord[]): GatewayView {
  return {
    addresses: status.listener.addresses,
    tls: status.listener.tls,
    ...(status.listener.domain ? { domain: status.listener.domain } : {}),
    queueLength: status.load.queueLength,
    oldestWaitMs: status.load.oldestWaitMs,
    perAccountCap: status.load.perAccountCap,
    totalRequests: status.totals.requests,
    totalInFlight: status.totals.inFlight,
    accounts: status.accounts.map((a) => ({
      id: a.id,
      label: a.label,
      state: a.state,
      eligible: a.eligible,
      requests: a.requests,
      inFlight: a.inFlight,
      deviceIdShort: a.deviceIdShort,
      ...(a.priority !== undefined ? { priority: a.priority } : {}),
      ...(a.egress ? { egress: a.egress } : {}),
      ...(a.credit ? { credit: a.credit } : {}),
    })),
    windows: status.windows,
    aliases: status.models.aliases,
    defaultModel: status.models.default,
    recent: recent.map((r) => ({
      time: r.at ? new Date(r.at).toLocaleTimeString([], { hour12: false }) : "—",
      model: r.resolvedModel,
      account: r.accountId ?? "—",
      status: r.status,
      queueWaitMs: Math.round(r.queueWaitMs),
      totalMs: Math.round(r.totalMs),
    })),
  };
}

export class GatewayDashboard {
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly out: NodeJS.WriteStream;
  private readonly stdin?: NodeJS.ReadStream;

  constructor(private readonly opts: DashboardOptions) {
    this.out = opts.out ?? process.stdout;
    this.stdin = opts.in ?? (process.stdin.isTTY ? process.stdin : undefined);
  }

  start(): void {
    this.out.write(HIDE + CLEAR);
    this.render();
    const ms = this.opts.intervalMs ?? 1000;
    this.timer = setInterval(() => this.render(), ms);
    this.timer.unref?.();
    const stdin = this.stdin;
    if (stdin && typeof (stdin as { setRawMode?: (m: boolean) => void }).setRawMode === "function") {
      (stdin as { setRawMode(m: boolean): void }).setRawMode(true);
      stdin.resume();
      stdin.on("data", this.onKey);
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const stdin = this.stdin;
    if (stdin) stdin.off("data", this.onKey);
    this.out.write(SHOW + RESET + "\n");
  }

  private readonly onKey = (chunk: Buffer): void => {
    const k = chunk.toString("utf8");
    if (k === "q" || k === "\u0003") {
      this.stop();
      this.opts.onQuit?.();
      return;
    }
    if (k === "r") {
      void this.opts.refreshCredits().finally(() => this.render());
    }
  };

  render(): void {
    const view = toView(this.opts.status(), this.opts.recent(8));
    const frame = buildGatewayFrame(view);
    const out: string[] = [CLEAR];
    out.push(`${BOLD}ZCode gateway${RESET} ${DIM}[r] refresh credit · [q] quit${RESET}\n\n`);
    for (const line of frame.lines) {
      // Panels may include SGR; strip the click marker only, keep colors.
      out.push(`${line.text}\n`);
    }
    this.out.write(out.join(""));
  }
}
