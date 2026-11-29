import { afterEach, describe, expect, it } from "bun:test";
import { createDialer } from "./dialer.js";
import { startMockAnthropic, startMockSocks5 } from "../testing/harness.js";

const live: Array<{ close(): unknown }> = [];
afterEach(async () => {
  while (live.length) await live.pop()!.close();
});

async function setup() {
  const upstream = await startMockAnthropic();
  const proxy = await startMockSocks5();
  const dialer = createDialer({ proxyHost: "127.0.0.1", proxyPort: proxy.port, targetHost: "unused", targetPort: 0 });
  live.push(dialer as unknown as { close(): void }, proxy, upstream);
  return { upstream, proxy, dialer };
}

async function text(res: { body: ReadableStream<Uint8Array> }): Promise<string> {
  let out = "";
  for await (const chunk of res.body) out += Buffer.from(chunk).toString("utf8");
  return out;
}



describe("dialer.fetch through SOCKS5 (T-04, F-01)", () => {
  it("performs a non-streaming POST and returns status, headers and body", async () => {
    const { upstream, proxy, dialer } = await setup();
    upstream.script.push({ text: "via-dialer" });
    const url = new URL(`${upstream.url}/v1/messages`);
    const res = await dialer.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", host: url.host },
      body: JSON.stringify({ model: "glm-5.3-flash", messages: [] }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("request-id")).toBe("req_mock_plain");
    const json = JSON.parse(await text(res)) as { content: Array<{ text: string }> };
    expect(json.content[0]!.text).toBe("via-dialer");

    // The proxy saw exactly no-auth + hostname addressing.
    expect(proxy.records[0]!.methods).toEqual([0]);
    const connect = proxy.records.find((r) => r.stage === "connect")!;
    expect(connect.atyp).toBe(0x03);
    expect(connect.host).toBe("127.0.0.1");
    expect(connect.port).toBe(Number(url.port));
  });

  it("streams SSE incrementally and preserves event order", async () => {
    const { upstream, dialer } = await setup();
    upstream.script.push({ text: "abcdefgh", chunkDelayMs: 5 });
    const url = new URL(`${upstream.url}/v1/messages`);
    const res = await dialer.fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ stream: true }) });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const chunks: string[] = [];
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(dec.decode(value, { stream: true }));
    }
    const all = chunks.join("");
    const order = [...all.matchAll(/^event: (\w+)/gm)].map((m) => m[1]);
    expect(order[0]).toBe("message_start");
    expect(order.at(-1)).toBe("message_stop");
    // Incremental: the first read must not contain message_stop.
    expect(chunks[0]).not.toContain("message_stop");
  });

  it("passes upstream error statuses and the Anthropic envelope through", async () => {
    const { upstream, dialer } = await setup();
    upstream.script.push({ status: 529, errorBody: { type: "error", error: { type: "overloaded_error", message: "Overloaded" }, request_id: "req_x" } });
    const url = new URL(`${upstream.url}/v1/messages`);
    const res = await dialer.fetch(url, { method: "POST", body: "{}" });
    expect(res.status).toBe(529);
    const json = JSON.parse(await text(res)) as { error: { type: string } };
    expect(json.error.type).toBe("overloaded_error");
  });

  it("aborts an in-flight request and closes the socket", async () => {
    const { upstream, dialer } = await setup();
    upstream.hold = true;
    const url = new URL(`${upstream.url}/v1/messages`);
    const ac = new AbortController();
    const p = dialer.fetch(url, { method: "POST", body: "{}", signal: ac.signal });
    setTimeout(() => ac.abort(), 30);
    await expect(p).rejects.toThrow(/aborted/);
    upstream.release();
  });

  it("fails closed when the proxy is down — never a direct connection", async () => {
    const upstream = await startMockAnthropic();
    live.push(upstream);
    const dialer = createDialer({ proxyHost: "127.0.0.1", proxyPort: 1, targetHost: "x", targetPort: 0 });
    live.push(dialer as unknown as { close(): void });
    const url = new URL(`${upstream.url}/v1/messages`);
    await expect(dialer.fetch(url, { method: "POST", body: "{}" })).rejects.toThrow();
    // No request reached the upstream at all.
    expect(upstream.requests.length).toBe(0);
  });

  it("does not pool a connection the upstream said it would close", async () => {
    // Regression: a `connection: close` response used to be released into the
    // keep-alive pool; the next request then reused a dying socket and failed
    // with "connection closed before response".
    const { createServer } = await import("node:http");
    const sockets = new Set<import("node:net").Socket>();
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", connection: "close" });
      res.end('{"ok":true}');
    });
    server.on("connection", (s) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const upstreamPort = (server.address() as import("node:net").AddressInfo).port;
    live.push({
      close: async () => {
        for (const s of sockets) s.destroy();
        await new Promise<void>((r) => server.close(() => r()));
      },
    });

    const proxy = await startMockSocks5();
    const dialer = createDialer({ proxyHost: "127.0.0.1", proxyPort: proxy.port, targetHost: "unused", targetPort: 0 });
    live.push(dialer as unknown as { close(): void }, proxy);

    const url = `http://127.0.0.1:${upstreamPort}/`;
    const first = await dialer.fetch(url, { method: "POST", body: "{}" });
    expect(await text(first)).toBe('{"ok":true}');
    // Give the upstream's FIN a moment to reach the client socket.
    await new Promise((r) => setTimeout(r, 50));

    const second = await dialer.fetch(url, { method: "POST", body: "{}" });
    expect(second.status).toBe(200);
    expect(await text(second)).toBe('{"ok":true}');

    // Poisoned-pool symptom check: the second request needed a fresh tunnel.
    const connects = proxy.records.filter((r) => r.stage === "connect");
    expect(connects.length).toBe(2);
  });
});
