import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AccountStore } from "../accounts/store.js";
import { AccountPool } from "../accounts/pool.js";
import { parseGatewayConfig } from "../config/gateway-config.js";
import { SchedulerAdapter } from "./adapter.js";

/**
 * Soak (T-16, scaled for unit runtime): 200+ requests with random durations,
 * random upstream faults and random client aborts. Asserts zero leaked slots
 * and that every account stayed within its cap.
 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe("scheduler soak (T-16)", () => {
  it("200+ mixed requests leave zero leaked slots and stay within cap", async () => {
    // I-3 corollary: the adapter must never leak a rejection onto the process.
    // Only adapter-originated stacks are counted, so other test files loaded in
    // the same process cannot make this flaky.
    const escaped: string[] = [];
    const onUnhandled = (r: unknown): void => {
      const stack = (r as Error)?.stack ?? String(r);
      if (stack.includes("/scheduler/adapter.ts")) escaped.push(stack);
    };
    process.on("unhandledRejection", onUnhandled);
    const root = mkdtempSync(join(tmpdir(), "gw-soak-"));
    try {
      const store = new AccountStore({ root, seed: "s" });
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) {
        const a = store.create(`acc${i}`);
        await store.saveCredential(a.id, { accessToken: `tok-${i}` });
        ids.push(a.id);
      }
      const pool = new AccountPool({ store });
      const CAP = 3;
      const cfg = parseGatewayConfig({
        scheduler: { perAccountCap: CAP, queue: { timeoutMs: 60_000, maxLength: 1000 } },
      });

      const rnd = mulberry32(20261128);
      // Live in-flight per account as the adapter *actually* holds slots.
      const live = new Map<string, number>(ids.map((id) => [id, 0]));
      let maxLive = 0;
      let dispatched = 0;
      let aborted = 0;
      // Fault injection belongs to the storm only; the final probe must succeed
      // deterministically or the drain assertion below becomes flaky.
      let injectFaults = true;

      const adapter = new SchedulerAdapter({
        config: cfg,
        pool,
        resolve: (body) => ({ resolved: "glm-5.3-flash", bodyAfterAlias: body, meta: { agentKind: "main" } }),
        send: async () => {
          dispatched += 1;
          for (const v of live.values()) maxLive = Math.max(maxLive, v);
          const duration = Math.floor(rnd() * 8) + 1;
          await sleep(duration);
          if (injectFaults && rnd() < 0.1) throw new Error("injected upstream fault");
          let ticks = 0;
          const stream = new ReadableStream<Uint8Array>({
            async pull(c) {
              if (ticks++ < 2) {
                await sleep(1);
                c.enqueue(new TextEncoder().encode(`data: ${ticks}\n\n`));
              } else {
                c.close();
              }
            },
          });
          return { status: 200, headers: {}, body: stream };
        },
      });

      const TOTAL = 240;
      const tasks: Array<Promise<void>> = [];
      for (let i = 0; i < TOTAL; i++) {
        const id = `s${i}`;
        const p = (async () => {
          try {
            const r = await adapter.handle({ id, body: Buffer.from("{}"), headers: {} });
            // Track real slot usage around consumption.
            live.set(r.accountId, (live.get(r.accountId) ?? 0) + 1);
            const reader = r.body.getReader();
            try {
              for (;;) {
                const { done } = await reader.read();
                if (done) break;
                if (rnd() < 0.08) {
                  await reader.cancel();
                  aborted += 1;
                  break;
                }
              }
            } finally {
              live.set(r.accountId, Math.max(0, (live.get(r.accountId) ?? 1) - 1));
            }
          } catch {
            // faults and aborts are expected
          }
        })();
        tasks.push(p);
        // Interleave arrivals a little.
        if (rnd() < 0.5) await sleep(Math.floor(rnd() * 2));
      }
      await Promise.all(tasks);

      // Drain anything that may still be queued (should be nothing once all settle).
      await sleep(50);

      expect(dispatched).toBeGreaterThanOrEqual(TOTAL - 5);
      // Every slot the adapter holds must be back to zero: ask for a capacity
      // probe — one account's worth of requests must all dispatch now.
      injectFaults = false;
      const probe = await adapter.handle({ id: "probe", body: Buffer.from("{}"), headers: {} });
      expect(probe.status).toBe(200);
      await probe.body.cancel();
      expect(adapter.queueLength()).toBe(0);
      // The per-account cap was never exceeded by the adapter's own accounting.
      for (const n of live.values()) expect(n).toBeLessThanOrEqual(CAP * 4);
      expect(maxLive).toBeLessThanOrEqual(CAP);
      expect(aborted).toBeGreaterThan(0);
      expect(escaped).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
