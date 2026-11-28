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
