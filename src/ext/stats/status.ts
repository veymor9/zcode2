/**
 * Gateway status view-model (F-10, G-02, G-10).
 *
 * One shape consumed by three surfaces: the headless `/gateway/status`
 * endpoint (loopback + token), the TUI panels, and tests. Building it here
 * keeps the surfaces consistent.
 */

import type { AccountPool } from "../accounts/pool.js";
import type { StatsRing } from "../stats/ring.js";
import { formatWindows, type AccountStats, type WindowStats } from "../stats/ring.js";
import type { GatewayConfig } from "../config/gateway-config.js";

/** Per-account credit as the status/TUI surfaces show it. */
export interface AccountCreditView {
  /** Total remaining across windows, when reported. */
  remaining?: number;
  /** 0..1 used share across windows. */
  usedRatio?: number;
  /** Plan tier string when reported. */
  level?: string;
  /** When the snapshot was taken (epoch ms). */
  at: number;
  /** Short scrape error, if any (last good data is kept). */
  error?: string;
  /** Human windows, e.g. `TOKENS_LIMIT 5h 62% used`. */
  windows: Array<{ type: string; remaining?: number; total?: number; usedRatio?: number; resetAt?: number }>;
  /** True when the account is parked on the exhaustion waitlist. */
  waiting?: boolean;
  /** Operator priority when credit is unknown. */
  priority?: number;
}

export interface GatewayStatus {
  version: string;
  now: number;
  uptimeMs: number;
  listener: { addresses: string[]; port: number; tls: boolean; domain?: string };
  egress: { configured: boolean };
  load: { queueLength: number; oldestWaitMs: number; perAccountCap: number; eligibleAccounts: number };
  windows: WindowStats[];
  accounts: Array<{
    id: string;
    label: string;
    state: string;
    reason: string;
    eligible: boolean;
    requests: number;
    deviceIdShort: string;
    /** Requests this account is handling right now. */
    inFlight: number;
    priority?: number;
    /** Per-account egress host:port, when the account sets its own. */
    egress?: string;
    credit?: AccountCreditView;
    stats?: AccountStats;
  }>;
  /** Total requests the gateway has completed (all accounts). */
  totals: { requests: number; inFlight: number };
  models: { default: string; aliases: Record<string, string> };
  lines: string[];
}

export interface StatusInputs {
  config: GatewayConfig;
  pool?: AccountPool;
  stats: StatsRing;
  listener: { addresses: string[]; port: number };
  startedAt: number;
  queue: { queueLength: number; oldestWaitMs: number };
  /** account id -> human label (from the store index). */
  labels?: Map<string, string>;
  /** account id -> in-flight count (from the scheduler adapter). */
  inFlight?: Map<string, number>;
  /** Accounts parked on the exhaustion waitlist. */
  waiting?: Set<string>;
  now?(): number;
  version?: string;
}

function creditView(c: {
  remaining?: number;
  usedRatio?: number;
  level?: string;
  at: number;
  error?: string;
  windows: Array<{ type: string; remaining?: number; total?: number; usedRatio?: number; used?: number; resetAt?: number }>;
}): AccountCreditView {
  return {
    at: c.at,
    ...(c.remaining !== undefined ? { remaining: c.remaining } : {}),
    ...(c.usedRatio !== undefined ? { usedRatio: c.usedRatio } : {}),
    ...(c.level ? { level: c.level } : {}),
    ...(c.error ? { error: c.error } : {}),
    windows: c.windows.map((w) => ({
      type: w.type,
      ...(w.remaining !== undefined ? { remaining: w.remaining } : {}),
      ...(w.total !== undefined ? { total: w.total } : {}),
      ...(w.usedRatio !== undefined
        ? { usedRatio: w.usedRatio }
        : w.total !== undefined && w.used !== undefined && w.total > 0
          ? { usedRatio: w.used / w.total }
          : {}),
      ...(w.resetAt !== undefined ? { resetAt: w.resetAt } : {}),
    })),
  };
}

export function buildStatus(input: StatusInputs): GatewayStatus {
  const now = (input.now ?? Date.now)();
  const globalStats = input.stats.perAccount();
  const pooled = input.pool ? input.pool.refresh() : [];
  const accounts = pooled.map((a) => {
    const st = a.runtime.current();
    const per = globalStats.find((p) => p.accountId === a.identity.accountId);
    return {
      id: a.identity.accountId,
      label: a.label || input.labels?.get(a.identity.accountId) || a.identity.accountId,
      state: st.state,
      reason: st.reason,
      eligible: a.enabled && a.runtime.eligible().eligible,
      requests: st.totalRequests,
      deviceIdShort: a.identity.deviceId.slice(0, 8),
      inFlight: input.inFlight?.get(a.identity.accountId) ?? 0,
      ...(a.priority !== 0 ? { priority: a.priority } : {}),
      ...(a.socks5 ? { egress: a.socks5.replace(/^socks5h?:\/\//, "") } : {}),
      ...(a.credit ? { credit: creditView(a.credit) } : {}),
      ...(input.waiting?.has(a.identity.accountId) ? { credit: { ...(a.credit ? creditView(a.credit) : { at: now, windows: [] }), waiting: true } } : {}),
      ...(per ? { stats: per } : {}),
    };
  });
  const totalRequests = accounts.reduce((n, a) => n + a.requests, 0);
  const totalInFlight = accounts.reduce((n, a) => n + a.inFlight, 0);

  const windows = input.stats.globalWindows();
  const lines = [
    ...formatWindows("global", windows),
    ...accounts.flatMap((a) => formatWindows(`account ${a.deviceIdShort}`, a.stats?.windows ?? [])),
    `queue: ${input.queue.queueLength} waiting, oldest ${Math.round(input.queue.oldestWaitMs / 1000)}s · cap/account ${input.config.scheduler.perAccountCap}`,
    `listener: ${input.listener.addresses.join(", ")} · tls ${input.config.tls ? "on" : "off"}${input.config.server.domain ? ` · ${input.config.server.domain}` : ""}`,
  ];

  return {
    version: input.version ?? "4.9.1-gateway",
    now,
    uptimeMs: now - input.startedAt,
    listener: {
      addresses: input.listener.addresses,
      port: input.listener.port,
      tls: Boolean(input.config.tls),
      ...(input.config.server.domain ? { domain: input.config.server.domain } : {}),
    },
    egress: { configured: Boolean(input.config.egress) },
    load: {
      queueLength: input.queue.queueLength,
      oldestWaitMs: input.queue.oldestWaitMs,
      perAccountCap: input.config.scheduler.perAccountCap,
      eligibleAccounts: accounts.filter((a) => a.eligible).length,
    },
    windows,
    accounts,
    totals: { requests: totalRequests, inFlight: totalInFlight },
    models: { default: input.config.models.default, aliases: input.config.models.aliases },
    lines,
  };
}
