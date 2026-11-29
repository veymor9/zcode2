/**
 * Per-account credit (quota) tracking for the gateway.
 *
 * The scrape mirrors the fork's own quota client (`src/server/routes-quota.ts`,
 * the exact contract the official usage panel uses): the coding-plan monitor
 * plane at `{origin}/api/monitor/usage/quota/limit` returns windowed limits
 * (`TOKENS_LIMIT` = prompt windows, `TIME_LIMIT` = tool-call window).
 *
 * Everything here is pure apart from `scrape`/`startQuotaRefresher`, which are
 * given the gateway dialer so the scrape goes through the SOCKS5 egress and
 * never dials directly (R-06).
 */

import type { StoredCredential } from "../accounts/types.js";

export interface QuotaWindow {
  /** Upstream window type (`TOKENS_LIMIT`, `TIME_LIMIT`, …). */
  type: string;
  /** Window total when the upstream reports one. */
  total?: number;
  used?: number;
  remaining?: number;
  /** 0..1 used share. */
  percentage?: number;
  /** Next reset (epoch ms), when known. */
  resetAt?: number;
}

export interface CreditSnapshot {
  /** When this snapshot was taken (epoch ms). */
  at: number;
  /** Plan tier string when reported (e.g. "max"). */
  level?: string;
  windows: QuotaWindow[];
  /** Total credit remaining across windows, when any window reports it. */
  remaining?: number;
  /** 0..1 used share across windows (max of the windows). */
  usedRatio?: number;
  /** True when at least one window reports remaining=0 / percentage>=1. */
  exhausted: boolean;
  /** Scrape error (short, no secrets); the last good snapshot is kept. */
  error?: string;
}

interface RawLimit {
  type?: unknown;
  number?: unknown;
  usage?: unknown;
  remaining?: unknown;
  percentage?: unknown;
  next_reset_time?: unknown;
  nextResetTime?: unknown;
}

function num(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
}

/** Map the upstream envelope body to a CreditSnapshot (exported for tests). */
export function parseQuotaBody(body: unknown, now: number): CreditSnapshot {
  const env = (body ?? {}) as { data?: unknown; success?: unknown; code?: unknown };
  const ok = env.success !== false && (env.code === undefined || env.code === 0 || env.code === 200);
  if (!ok) return { at: now, windows: [], exhausted: false, error: `upstream code ${String(env.code ?? "?")}` };
  const d = (env.data ?? {}) as { level?: unknown; limits?: unknown };
  const limits = Array.isArray(d.limits) ? (d.limits as RawLimit[]) : [];
  const windows: QuotaWindow[] = [];
  for (const l of limits) {
    if (typeof l?.type !== "string" || l.type.trim() === "") continue;
    const total = num(l.number);
    const used = num(l.usage);
    const remaining = num(l.remaining);
    const pct = num(l.percentage);
    const reset = num(l.next_reset_time ?? l.nextResetTime);
    if (total === undefined && used === undefined && remaining === undefined) continue;
    windows.push({
      type: l.type.trim(),
      ...(total !== undefined ? { total } : {}),
      ...(used !== undefined ? { used } : {}),
      ...(remaining !== undefined ? { remaining } : {}),
      ...(pct !== undefined ? { percentage: pct } : {}),
      ...(reset !== undefined ? { resetAt: reset < 1e12 ? reset * 1000 : reset } : {}),
    });
  }
  const noData = windows.length === 0 ? "no quota windows in the response" : undefined;
  const withRemaining = windows.filter((w) => w.remaining !== undefined);
  const remaining = withRemaining.length > 0 ? withRemaining.reduce((n, w) => n + (w.remaining ?? 0), 0) : undefined;
  const ratios = windows
    .map((w) => w.percentage ?? (w.total !== undefined && w.used !== undefined && w.total > 0 ? w.used / w.total : undefined))
    .filter((r): r is number => r !== undefined);
  const usedRatio = ratios.length > 0 ? Math.max(...ratios) : undefined;
  const exhausted =
    windows.some((w) => (w.remaining !== undefined && w.remaining <= 0) || (w.percentage !== undefined && w.percentage >= 1)) ||
    (usedRatio !== undefined && usedRatio >= 1);
  return {
    at: now,
    ...(noData ? { error: noData } : {}),
    ...(typeof d.level === "string" && d.level.trim() !== "" ? { level: d.level.trim() } : {}),
    windows,
    ...(remaining !== undefined ? { remaining } : {}),
    ...(usedRatio !== undefined ? { usedRatio } : {}),
    exhausted,
  };
}

/**
 * Which account should serve the next request.
 *
 * Preference order:
 *   1. accounts with a fresh credit snapshot: the most remaining credit wins;
 *      a snapshot with `usedRatio` but no absolute remaining ranks by the
 *      lower used share;
 *   2. when no snapshot is known (or the scrape failed), the account's
 *      configured `priority` (higher wins) decides;
 *   3. ties keep the caller's order, which is balanced fill / affinity.
 *
 * Never returns an account whose snapshot says it is exhausted — the caller
 * excludes those from the candidate list first (see `isExhausted`).
 */
export function rankByCredit<T>(
  items: T[],
  creditOf: (item: T) => CreditSnapshot | undefined,
  priorityOf: (item: T) => number,
): T[] {
  const score = (item: T): [number, number] => {
    const c = creditOf(item);
    if (c && !c.error) {
      if (c.remaining !== undefined) return [2, c.remaining];
      if (c.usedRatio !== undefined) return [2, -c.usedRatio];
    }
    return [1, priorityOf(item)];
  };
  return items
    .map((item, i) => ({ item, i, s: score(item) }))
    .sort((a, b) => b.s[0] - a.s[0] || b.s[1] - a.s[1] || a.i - b.i)
    .map((e) => e.item);
}

/** True when a snapshot proves the account has no credit left. */
export function isExhausted(c: CreditSnapshot | undefined): boolean {
  return c !== undefined && c.error === undefined && c.exhausted;
}

export interface ScrapeDeps {
  /** Gateway dialer (keeps egress SOCKS5-only, R-06). */
  fetchJson(url: string, headers: Record<string, string>): Promise<{ status: number; body: unknown }>;
  /** Upstream origin for the credential's provider. */
  originFor(cred: StoredCredential): string;
  now?(): number;
}

/** Scrape one account's credit through the dialer. Never throws. */
export async function scrapeCredits(cred: StoredCredential, deps: ScrapeDeps): Promise<CreditSnapshot> {
  const now = (deps.now ?? Date.now)();
  // The coding-plan monitor plane takes the RAW credential string in
  // `authorization` (no "Bearer " prefix) — exactly what the fork's quota
  // panel sends via `credentialString(cred)`. A bare `Bearer <token>` is
  // rejected, which is why every account showed `credit err`.
  const raw = typeof cred["apiKey"] === "string"
    ? (typeof cred["secret"] === "string" && cred["secret"] ? `${cred["apiKey"]}.${cred["secret"]}` : cred["apiKey"])
    : (cred.accessToken ?? cred.jwt);
  if (!raw) return { at: now, windows: [], exhausted: false, error: "credential has no token" };
  let origin: string;
  try {
    origin = deps.originFor(cred);
  } catch (e) {
    return { at: now, windows: [], exhausted: false, error: (e as Error).message };
  }
  try {
    const res = await deps.fetchJson(`${origin.replace(/\/+$/, "")}/api/monitor/usage/quota/limit`, {
      authorization: raw,
      // The panel's own headers, so the request is indistinguishable from it.
      "user-agent": "ZCode/4.0.0 ai-sdk/anthropic/3.0.81",
      accept: "application/json",
    });
    if (res.status < 200 || res.status >= 300) {
      return { at: now, windows: [], exhausted: false, error: `http ${res.status}` };
    }
    return parseQuotaBody(res.body, now);
  } catch (e) {
    return { at: now, windows: [], exhausted: false, error: (e as Error).message.slice(0, 120) };
  }
}

export interface TimerHandle {
  unref?(): void;
}

export interface QuotaRefresherOptions {
  refreshMs: number;
  refreshAfterTokens: number;
  /** Refresh every account once. */
  refreshAll(): Promise<void>;
  setInterval?(fn: () => void, ms: number): TimerHandle;
  clearInterval?(t: TimerHandle): void;
}

/**
 * Store that refreshes on a timer and after N consumed tokens, whichever
 * comes first. `noteTokens` is called on each completed request.
 */
export class QuotaRefresher {
  private tokensSinceScrape = 0;
  private timer: TimerHandle | null = null;
  private inFlight: Promise<void> | null = null;

  constructor(private readonly opts: QuotaRefresherOptions) {}

  start(): void {
    if (this.timer) return;
    const set = (this.opts.setInterval ?? setInterval) as (fn: () => void, ms: number) => TimerHandle;
    const t = set(() => { void this.refresh(); }, this.opts.refreshMs);
    t.unref?.();
    this.timer = t;
  }

  stop(): void {
    if (!this.timer) return;
    const clear = (this.opts.clearInterval ?? clearInterval) as (t: TimerHandle) => void;
    clear(this.timer);
    this.timer = null;
  }

  /** Record consumed tokens; triggers a scrape once the threshold is crossed. */
  noteTokens(n: number): void {
    this.tokensSinceScrape += Math.max(0, n);
    if (this.tokensSinceScrape >= this.opts.refreshAfterTokens) void this.refresh();
  }

  /** Serialized: concurrent callers share one scrape. */
  refresh(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.tokensSinceScrape = 0;
    this.inFlight = this.opts.refreshAll().finally(() => { this.inFlight = null; });
    return this.inFlight;
  }
}
