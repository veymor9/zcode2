import { afterEach, describe, expect, it } from "bun:test";
import { parseGatewayConfig } from "../config/gateway-config.js";
import { startGatewayApp } from "./app.js";
import { startMockAnthropic, startMockSocks5 } from "../testing/harness.js";

const live: Array<{ close(): unknown }> = [];
afterEach(async () => {
  while (live.length) await live.pop()!.close();
});

async function app(upstreamBase: string, proxyPort: number, extra: Record<string, unknown> = {}) {
  const cfg = parseGatewayConfig({
    server: { port: 0, bind: ["127.0.0.1"] },
    access: { allowCidrs: ["127.0.0.1/32"] },
    egress: { socks5: `socks5://127.0.0.1:${proxyPort}` },
    models: { default: "glm-5.3-flash", aliases: { "claude-opus-5-5": "glm-5.3-flash" } },
    ...extra,
  });
  const a = await startGatewayApp({
    config: cfg,
    upstreamBaseUrl: upstreamBase,
    buildHeaders: () => ({ authorization: "Bearer up", "x-api-key": "up" }),
  });
  live.push(a);
  return { app: a, cfg, base: `http://127.0.0.1:${a.listener.port}` };
}

describe("gateway app — end to end through SOCKS5 (F-01, F-11)", () => {
  it("carries a real request client -> gateway -> SOCKS5 -> upstream", async () => {
    const upstream = await startMockAnthropic();
    const proxy = await startMockSocks5();
    live.push(upstream, proxy);
    upstream.script.push({ text: "end-to-end" });
    const { base } = await app(upstream.url, proxy.port);

    const res = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "client-secret" },
      body: JSON.stringify({ model: "claude-opus-5-5", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { content: Array<{ text: string }> }).content[0]!.text).toBe("end-to-end");

    // The proxy saw a no-auth greeting and a hostname CONNECT.
    expect(proxy.records[0]!.methods).toEqual([0]);
    expect(proxy.records.find((r) => r.stage === "connect")!.atyp).toBe(0x03);
    // The upstream saw the alias target and the gateway credential, not the client's.
    expect(JSON.parse(upstream.requests[0]!.body).model).toBe("glm-5.3-flash");
    expect(upstream.requests[0]!.headers["x-api-key"]).toBe("up");
  });

  it("streams SSE through the tunnel without buffering the whole stream", async () => {
    const upstream = await startMockAnthropic();
    const proxy = await startMockSocks5();
    live.push(upstream, proxy);
    upstream.script.push({ text: "stream-through", chunkDelayMs: 3 });
    const { base } = await app(upstream.url, proxy.port);

    const res = await fetch(`${base}/v1/messages`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-opus-5-5", stream: true }),
    });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const first = await reader.read();
    const firstText = new TextDecoder().decode(first.value);
    expect(firstText).toContain("message_start");
    let rest = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest += new TextDecoder().decode(value);
    }
    expect(rest).toContain("message_stop");
  });

  it("fails closed: with the proxy down the upstream sees nothing", async () => {
    const upstream = await startMockAnthropic();
    live.push(upstream);
    const cfg = parseGatewayConfig({
      server: { port: 0, bind: ["127.0.0.1"] },
      access: { allowCidrs: ["127.0.0.1/32"] },
      egress: { socks5: "socks5://127.0.0.1:1" },
    });
    const a = await startGatewayApp({ config: cfg, upstreamBaseUrl: upstream.url, buildHeaders: () => ({}) });
    live.push(a);
    const res = await fetch(`http://127.0.0.1:${a.listener.port}/v1/messages`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "x" }),
    });
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: { type: string } }).error.type).toBe("api_error");
    expect(upstream.requests.length).toBe(0);
  });

  it("refuses to start without an egress config (R-06)", async () => {
    const cfg = parseGatewayConfig({ server: { port: 0, bind: ["127.0.0.1"] } });
    await expect(startGatewayApp({ config: cfg, upstreamBaseUrl: "http://127.0.0.1:1", buildHeaders: () => ({}) }))
      .rejects.toThrow(/egress/);
  });
});

describe("app error mapping (§6.9)", () => {
  it("maps a TLS failure through the tunnel to 502 api_error, never 500", async () => {
    // The proxy tunnels to a TLS server whose certificate the dialer does not trust.
    const net = await import("node:net");
    const tls = await import("node:tls");
    const { execFileSync } = await import("node:child_process");
    const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "gw-badtls-"));
    const key = join(dir, "k.pem");
    const cert = join(dir, "c.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-keyout", key, "-out", cert, "-days", "1", "-nodes", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"], { stdio: "pipe" });
    // A TLS server with a DIFFERENT cert than the client trusts.
    const otherDir = mkdtempSync(join(tmpdir(), "gw-badtls2-"));
    const otherKey = join(otherDir, "k.pem");
    const otherCert = join(otherDir, "c.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-keyout", otherKey, "-out", otherCert, "-days", "1", "-nodes", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"], { stdio: "pipe" });
    const tlsServer = tls.createServer({ cert: readFileSync(otherCert), key: readFileSync(otherKey) }, (sock) => { sock.on("error", () => {}); sock.end(); });
    await new Promise<void>((r) => tlsServer.listen(0, "127.0.0.1", () => r()));
    const tlsPort = (tlsServer.address() as import("node:net").AddressInfo).port;
    const proxy = net.createServer((c) => {
      let stage = "g"; let buf = Buffer.alloc(0);
      c.on("error", () => c.destroy());
      c.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        if (stage === "g" && buf.length >= 3) { c.write(Buffer.from([5, 0])); buf = buf.subarray(3); stage = "c"; }
        if (stage === "c" && buf.length >= 5) {
          const atyp = buf[3]; const al = atyp === 3 ? 1 + buf[4] : atyp === 1 ? 4 : 16;
          if (buf.length < 4 + al + 2) return;
          stage = "t";
          const up = net.connect(tlsPort, "127.0.0.1", () => { c.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); c.pipe(up); up.pipe(c); });
          up.on("error", () => c.destroy());
        }
      });
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", () => r()));
    const proxyPort = (proxy.address() as import("node:net").AddressInfo).port;
    try {
      const cfg = parseGatewayConfig({
        server: { port: 0, bind: ["127.0.0.1"] }, access: { allowCidrs: ["127.0.0.1/32"] },
        egress: { socks5: `socks5://127.0.0.1:${proxyPort}` },
      });
      const a = await startGatewayApp({ config: cfg, upstreamBaseUrl: `https://localhost:${tlsPort}`, buildHeaders: () => ({}) });
      live.push(a);
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 4000);
      try {
        const res = await fetch(`http://127.0.0.1:${a.listener.port}/v1/messages`, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "x" }), signal: ac.signal,
        });
        expect(res.status).toBe(502);
        expect(((await res.json()) as { error: { type: string } }).error.type).toBe("api_error");
      } finally { clearTimeout(timer); }
    } finally {
      (proxy as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      (tlsServer as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      await new Promise<void>((r) => proxy.close(() => r()));
      await new Promise<void>((r) => tlsServer.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
      rmSync(otherDir, { recursive: true, force: true });
    }
  });
});
