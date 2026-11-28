import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AccountStore } from "../accounts/store.js";
import { AccountPool } from "../accounts/pool.js";
import { StatsRing } from "./ring.js";
import { buildStatus } from "./status.js";
import { parseGatewayConfig } from "../config/gateway-config.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("gateway status view-model (F-10, T-12)", () => {
  it("reports listener, load, models and per-account state without secrets", () => {
    const root = mkdtempSync(join(tmpdir(), "gw-status-"));
    dirs.push(root);
    const store = new AccountStore({ root, seed: "s" });
    const a = store.create("work");
    const pool = new AccountPool({ store });
    const stats = new StatsRing({ windows: [50] });
    stats.push({ requestId: "r1", accountId: a.id, resolvedModel: "glm-5.3-flash", agentKind: "main", status: 200, queueWaitMs: 10, ttfbMs: 100, totalMs: 500, errored: false });
    const cfg = parseGatewayConfig({ scheduler: { perAccountCap: 3 }, tls: { certFile: "/c", keyFile: "/k" }, server: { domain: "gw.example", port: 601, bind: ["0.0.0.0"] } });

    const status = buildStatus({
      config: cfg,
      pool,
      stats,
      listener: { addresses: ["0.0.0.0:601"], port: 601 },
      startedAt: 1000,
      queue: { queueLength: 2, oldestWaitMs: 4000 },
      labels: new Map([[a.id, "work"]]),
      now: () => 11_000,
    });

    expect(status.listener).toEqual({ addresses: ["0.0.0.0:601"], port: 601, tls: true, domain: "gw.example" });
    expect(status.load).toMatchObject({ queueLength: 2, oldestWaitMs: 4000, perAccountCap: 3, eligibleAccounts: 1 });
    expect(status.accounts[0]).toMatchObject({ label: "work", state: "active", eligible: true, requests: 0 });
    expect(status.accounts[0]!.deviceIdShort.length).toBe(8);
    expect(status.models.default).toBe("glm-5.3-flash");
    expect(status.uptimeMs).toBe(10_000);
    expect(status.lines.some((l) => l.includes("queue: 2 waiting"))).toBe(true);
    // No secret leaks into the JSON view-model.
    const json = JSON.stringify(status);
    expect(json).not.toMatch(/accessToken|refreshToken|"encrypted"|tok-/);
  });

  it("works without a pool (single-credential mode)", () => {
    const cfg = parseGatewayConfig({});
    const status = buildStatus({
      config: cfg,
      stats: new StatsRing(),
      listener: { addresses: ["127.0.0.1:1"], port: 1 },
      startedAt: 0,
      queue: { queueLength: 0, oldestWaitMs: 0 },
      now: () => 0,
    });
    expect(status.accounts).toEqual([]);
    expect(status.load.eligibleAccounts).toBe(0);
  });
});
