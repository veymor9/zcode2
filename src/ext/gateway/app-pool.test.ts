import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseGatewayConfig } from "../config/gateway-config.js";
import { startGatewayApp } from "./app.js";
import { AccountStore } from "../accounts/store.js";
import { AccountPool } from "../accounts/pool.js";
import { startMockAnthropic, startMockSocks5 } from "../testing/harness.js";

const live: Array<{ close(): unknown }> = [];
const dirs: string[] = [];
afterEach(async () => {
  while (live.length) await live.pop()!.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function poolApp(opts: { accounts: number; cap: number; statusToken?: string }) {
  const root = mkdtempSync(join(tmpdir(), "gw-app-pool-"));
  dirs.push(root);
  const store = new AccountStore({ root, seed: "s" });
  const ids: string[] = [];
  for (let i = 0; i < opts.accounts; i++) {
    const a = store.create(`acc${i}`);
    await store.saveCredential(a.id, { accessToken: `tok-${i}` });
    ids.push(a.id);
  }
  const pool = new AccountPool({ store });
  const upstream = await startMockAnthropic();
  const proxy = await startMockSocks5();
  live.push(upstream, proxy);
  const cfg = parseGatewayConfig({
    server: { port: 0, bind: ["127.0.0.1"] },
    access: { allowCidrs: ["127.0.0.1/32"] },
    egress: { socks5: `socks5://127.0.0.1:${proxy.port}` },
    models: { default: "glm-5.3-flash", aliases: { "claude-opus-5-5": "glm-5.3-flash" } },
    scheduler: { perAccountCap: opts.cap, queue: { timeoutMs: 5000 } },
  });
  const app = await startGatewayApp({
    config: cfg,
    pool,
    upstreamBaseUrl: upstream.url,
    ...(opts.statusToken !== undefined ? { statusToken: opts.statusToken } : {}),
  });
  live.push(app);
  return { app, upstream, proxy, base: `http://127.0.0.1:${app.listener.port}`, ids };
}

describe("gateway app with the account pool (F-07, F-16, F-17)", () => {
  it("serves a request with a real account credential and alias rewrite", async () => {
    const { base, upstream, ids } = await poolApp({ accounts: 1, cap: 1 });
    upstream.script.push({ text: "pooled" });
    const res = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "client" },
      body: JSON.stringify({ model: "claude-opus-5-5", stream: true }),
    });
    expect(res.status).toBe(200);
    await res.text();
    // The upstream saw the account's token (tok-0) and the alias target.
    expect(upstream.requests[0]!.headers["x-api-key"]).toMatch(/^tok-/);
    expect(JSON.parse(upstream.requests[0]!.body).model).toBe("glm-5.3-flash");
    expect(ids.length).toBe(1);
  });

  it("round-robins balanced fill across accounts for concurrent requests", async () => {
    const { base, upstream } = await poolApp({ accounts: 3, cap: 3 });
    for (let i = 0; i < 6; i++) upstream.script.push({ text: `r${i}`, chunkDelayMs: 2 });
    // Six concurrent streaming requests: all should dispatch (2 per account).
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        fetch(`${base}/v1/messages`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "claude-opus-5-5", stream: true, n: i }),
        }).then(async (r) => { await r.text(); return r.status; }),
      ),
    );
    expect(results).toEqual([200, 200, 200, 200, 200, 200]);
    // All six reached the upstream (nothing starved), and they used three tokens.
    const tokens = new Set(upstream.requests.map((r) => r.headers["x-api-key"]));
    expect(upstream.requests.length).toBe(6);
    expect(tokens.size).toBe(3);
  });

  it("queues beyond capacity and still completes all requests", async () => {
    const { base, upstream, app } = await poolApp({ accounts: 1, cap: 1 });
    for (let i = 0; i < 3; i++) upstream.script.push({ text: `s${i}`, chunkDelayMs: 10 });
    const statuses = await Promise.all(
      Array.from({ length: 3 }, () =>
        fetch(`${base}/v1/messages`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "x", stream: true }),
        }).then(async (r) => { await r.text(); return r.status; }),
      ),
    );
    expect(statuses).toEqual([200, 200, 200]);
    expect(app.stats.globalWindows()[0]!.count).toBe(3);
  });
});

describe("headless status endpoint (G-02)", () => {
  it("serves the view-model on loopback with a token, and rejects a missing/wrong token", async () => {
    const { base } = await poolApp({ accounts: 2, cap: 3, statusToken: "s3cret-token-123456" });
    const ok = await fetch(`${base}/gateway/status`, { headers: { "x-gateway-token": "s3cret-token-123456" } });
    expect(ok.status).toBe(200);
    const body = await ok.json() as { listener: { tls: boolean }; accounts: unknown[]; load: { perAccountCap: number }; egress: { configured: boolean } };
    expect(body.listener.tls).toBe(false);
    expect(body.accounts.length).toBe(2);
    expect(body.load.perAccountCap).toBe(3);
    expect(body.egress.configured).toBe(true);

    const noToken = await fetch(`${base}/gateway/status`);
    expect(noToken.status).toBe(401);
    const wrong = await fetch(`${base}/gateway/status`, { headers: { "x-gateway-token": "nope" } });
    expect(wrong.status).toBe(401);
  });

  it("is 404 when status is not enabled", async () => {
    const { base } = await poolApp({ accounts: 1, cap: 1 });
    expect((await fetch(`${base}/gateway/status`)).status).toBe(404);
  });

  it("status reflects finished requests after real traffic", async () => {
    const { base, upstream, app } = await poolApp({ accounts: 1, cap: 2, statusToken: "t".repeat(16) });
    upstream.script.push({ text: "hello" });
    await (await fetch(`${base}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "x", stream: true }) })).text();
    expect(app.stats.globalWindows()[0]!.count).toBe(1);
    const res = await fetch(`${base}/gateway/status`, { headers: { "x-gateway-token": "t".repeat(16) } });
    const body = await res.json() as { windows: Array<{ count: number; avgTotalMs: number | null }> };
    expect(body.windows[0]!.count).toBe(1);
    expect(body.windows[0]!.avgTotalMs).not.toBeNull();
  });
});
