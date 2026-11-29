/**
 * Rolling stats (F-06, F-10, §6.13).
 *
 * A ring buffer of finished requests per window size (default 50 and 100),
 * global and per account. "Window shorter than N until N requests exist" is
 * the documented semantic and is what the tests pin.
 */

export interface RequestRecord {
  requestId: string;
  /** When the record was pushed (epoch ms); the dashboard shows local time. */
  at?: number;
  accountId?: string;
  /** Model the client asked for and the model actually used. */
  requestedModel?: string;
  resolvedModel: string;
  agentKind: string;
  status: number;
  /** Milliseconds from admission to dispatch (queue wait); 0 when immediate. */
  queueWaitMs: number;
  /** Milliseconds from dispatch to first upstream byte; null when never. */
  ttfbMs: number | null;
  /** Milliseconds from admission to completion. */
  totalMs: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  errored: boolean;
}

export interface WindowStats {
  window: number;
  /** Number of records in the window (<= window). */
  count: number;
  avgTotalMs: number | null;
  avgQueueWaitMs: number | null;
  avgTtfbMs: number | null;
  errorRate: number | null;
  cacheHitRatio: number | null;
}

export interface AccountStats {
  accountId: string;
  requests: number;
  windows: WindowStats[];
}

export class StatsRing {
  private readonly records: RequestRecord[] = [];
  private readonly ringSize: number;
  private readonly windows: number[];

  constructor(opts: { windows?: number[]; ringSize?: number } = {}) {
    this.windows = opts.windows ?? [50, 100];
    this.ringSize = Math.max(opts.ringSize ?? 1000, ...this.windows);
  }

  push(record: RequestRecord): void {
    this.records.push({ ...record, at: record.at ?? Date.now() });
    if (this.records.length > this.ringSize) this.records.splice(0, this.records.length - this.ringSize);
  }

  /** Newest-last snapshot, capped at `max` records. */
  recent(max = 20): RequestRecord[] {
    return this.records.slice(-max).reverse();
  }

  globalWindows(): WindowStats[] {
    return this.windows.map((w) => this.compute(this.records.slice(-w), w));
  }

  perAccount(): AccountStats[] {
    const byAccount = new Map<string, RequestRecord[]>();
    for (const r of this.records) {
      if (!r.accountId) continue;
      const list = byAccount.get(r.accountId) ?? [];
      list.push(r);
      byAccount.set(r.accountId, list);
    }
    return [...byAccount.entries()].map(([accountId, list]) => ({
      accountId,
      requests: list.length,
      windows: this.windows.map((w) => this.compute(list.slice(-w), w)),
    }));
  }

  private compute(list: RequestRecord[], window: number): WindowStats {
    if (list.length === 0) {
      return { window, count: 0, avgTotalMs: null, avgQueueWaitMs: null, avgTtfbMs: null, errorRate: null, cacheHitRatio: null };
    }
    const avg = (vals: number[]): number | null => (vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null);
    const ttfb = list.map((r) => r.ttfbMs).filter((v): v is number => v !== null);
    let input = 0;
    let cacheRead = 0;
    for (const r of list) {
      input += (r.inputTokens ?? 0) + (r.cacheReadTokens ?? 0) + (r.cacheCreationTokens ?? 0);
      cacheRead += r.cacheReadTokens ?? 0;
    }
    return {
      window,
      count: list.length,
      avgTotalMs: avg(list.map((r) => r.totalMs)),
      avgQueueWaitMs: avg(list.map((r) => r.queueWaitMs)),
      avgTtfbMs: avg(ttfb),
      errorRate: list.filter((r) => r.errored).length / list.length,
      cacheHitRatio: input > 0 ? cacheRead / input : null,
    };
  }
}

/** Render window stats as a compact table row for the TUI/status endpoint. */
export function formatWindows(label: string, windows: WindowStats[]): string[] {
  if (windows.every((w) => w.count === 0)) return [`${label}: no requests yet`];
  return windows.map((w) => {
    const fmt = (v: number | null, unit = "ms"): string => (v === null ? "—" : `${Math.round(v)}${unit}`);
    const pct = (v: number | null): string => (v === null ? "—" : `${(v * 100).toFixed(0)}%`);
    return `${label} last ${w.window} (n=${w.count}): total ${fmt(w.avgTotalMs)} · queue ${fmt(w.avgQueueWaitMs)} · ttfb ${fmt(w.avgTtfbMs)} · err ${pct(w.errorRate)} · cache ${pct(w.cacheHitRatio)}`;
  });
}
