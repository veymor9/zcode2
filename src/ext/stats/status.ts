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
    stats?: AccountStats;
  }>;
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
  now?(): number;
  version?: string;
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
      label: input.labels?.get(a.identity.accountId) ?? a.identity.accountId,
      state: st.state,
      reason: st.reason,
      eligible: a.enabled && a.runtime.eligible().eligible,
      requests: st.totalRequests,
      deviceIdShort: a.identity.deviceId.slice(0, 8),
      ...(per ? { stats: per } : {}),
    };
  });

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
    models: { default: input.config.models.default, aliases: input.config.models.aliases },
    lines,
  };
}
