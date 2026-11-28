import { afterEach, describe, expect, it } from "bun:test";
import { createDialer } from "./dialer.js";
import { startMockAnthropic, startMockSocks5 } from "../testing/harness.js";

/**
 * Overhead measurement (R-19, G8). Measures the dialer + mock SOCKS5 +
 * mock upstream round trip in-process; this is an UPPER bound for gateway
 * overhead because it includes the proxy hop and the upstream handler.
 * Run with: bun test src/ext/egress/overhead.test.ts
 */
const live: Array<{ close(): unknown }> = [];
afterEach(async () => {
  while (live.length) await live.pop()!.close();
});

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

describe("egress overhead (R-19 upper bound)", () => {
  it("measures p50/p99 for N round trips through the SOCKS5 dialer", async () => {
    const upstream = await startMockAnthropic();
    const proxy = await startMockSocks5();
    live.push(upstream, proxy);
    const dialer = createDialer({ proxyHost: "127.0.0.1", proxyPort: proxy.port, targetHost: "u", targetPort: 0, noPool: true });
    live.push(dialer as unknown as { close(): void });
    const url = new URL(`${upstream.url}/v1/messages`);
    const N = 60;
    const samples: number[] = [];
    for (let i = 0; i < N; i++) {
      upstream.script.push({ text: "ok" });
      const t0 = performance.now();
      const res = await dialer.fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [] }) });
      // Read the body fully so the sample covers the whole exchange.
      for await (const _ of res.body) { /* drain */ }
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    const p50 = percentile(samples, 50);
    const p99 = percentile(samples, 99);
    // Record the numbers; assert only that the rig is sane (not a latency gate,
    // which belongs on the PO host per R-19).
    console.log(`[overhead] dialer+SOCKS5+mock upstream: p50=${p50.toFixed(2)}ms p99=${p99.toFixed(2)}ms (n=${N})`);
    expect(p50).toBeGreaterThan(0);
    expect(p99).toBeGreaterThan(0);
  }, 30_000);
});
