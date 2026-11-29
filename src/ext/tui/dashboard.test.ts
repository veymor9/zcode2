import { describe, expect, it } from "bun:test";
import { GatewayDashboard, toView } from "./dashboard.js";
import type { GatewayStatus } from "../stats/status.js";
import type { RequestRecord } from "../stats/ring.js";

const status: GatewayStatus = {
  version: "4.10.0",
  now: 0,
  uptimeMs: 1000,
  listener: { addresses: ["0.0.0.0:601"], port: 601, tls: true, domain: "gw.example.com" },
  egress: { configured: true },
  load: { queueLength: 2, oldestWaitMs: 500, perAccountCap: 3, eligibleAccounts: 1 },
  windows: [{ window: 50, count: 1, avgTotalMs: 100, avgQueueWaitMs: 5, avgTtfbMs: 10, errorRate: 0, cacheHitRatio: 0.5 }],
  accounts: [
    {
      id: "a1", label: "ali", state: "active", reason: "ok", eligible: true, requests: 5,
      deviceIdShort: "11ab22cd", inFlight: 2, priority: 5,
      credit: { at: 0, remaining: 1_450_000, usedRatio: 0.29, level: "max", windows: [{ type: "TOKENS_LIMIT", total: 2_000_000, remaining: 1_450_000, usedRatio: 0.29 }] },
    },
    {
      id: "a2", label: "reza", state: "exhausted", reason: "credit_exhausted", eligible: false, requests: 3,
      deviceIdShort: "33ef44aa", inFlight: 0,
      credit: { at: 0, remaining: 0, usedRatio: 1, windows: [{ type: "TOKENS_LIMIT", total: 1_000_000, remaining: 0, usedRatio: 1 }], waiting: true },
    },
  ],
  totals: { requests: 8, inFlight: 2 },
  models: { default: "glm-5.3-flash", aliases: { "claude-opus-5-5": "glm-5.3-flash" } },
  lines: [],
};

const recent: RequestRecord[] = [
  { requestId: "r2", accountId: "ali", resolvedModel: "glm-5.3-flash", agentKind: "main", status: 200, queueWaitMs: 10, ttfbMs: 20, totalMs: 30, errored: false, at: 1_700_000_060_000 },
  { requestId: "r1", accountId: "ali", resolvedModel: "glm-5.3-flash", agentKind: "main", status: 429, queueWaitMs: 0, ttfbMs: null, totalMs: 5, errored: true, at: 1_700_000_000_000 },
];

describe("gateway dashboard", () => {
  it("maps the status view-model to a TUI view with credit and totals", () => {
    const v = toView(status, recent);
    expect(v.totalRequests).toBe(8);
    expect(v.totalInFlight).toBe(2);
    expect(v.accounts[0]!.credit?.remaining).toBe(1_450_000);
    expect(v.accounts[1]!.credit?.waiting).toBe(true);
    expect(v.recent.length).toBe(2);
    expect(v.recent[0]!.time).toMatch(/\d{1,2}:\d{2}/);
  });

  it("renders every requested section to the output stream", () => {
    const chunks: string[] = [];
    const out = { write: (s: string) => { chunks.push(s); return true; } } as unknown as NodeJS.WriteStream;
    const d = new GatewayDashboard({ status: () => status, recent: () => recent, refreshCredits: async () => {}, out });
    d.render();
    const text = chunks.join("").replace(/\x1b\[[0-9;]*m/g, "");
    expect(text).toContain("8 done");
    expect(text).toContain("2 running");
    expect(text).toContain("queue 2 waiting");
    expect(text).toContain("ali");
    expect(text).toContain("left 1.4M");
    expect(text).toContain("reza");
    expect(text).toContain("waiting");
    expect(text).toContain("TLS gw.example.com");
  });

  it("start/stop manage a timer and never throw without a TTY", () => {
    const out = { write: () => true } as unknown as NodeJS.WriteStream;
    const d = new GatewayDashboard({ status: () => status, recent: () => recent, refreshCredits: async () => {}, out, intervalMs: 10 });
    d.start();
    d.stop();
    expect(true).toBe(true);
  });
});
