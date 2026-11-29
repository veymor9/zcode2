import { afterEach, describe, expect, it } from "bun:test";
import { FakeClock, startMockAnthropic, startMockSocks5, tick } from "./harness.js";
import { socks5Connect } from "../egress/socks5.js";

describe("FakeClock", () => {
  it("fires due timers in order and advances time", () => {
    const c = new FakeClock(1000);
    const fired: string[] = [];
    c.setTimeout(() => fired.push("b"), 20);
    c.setTimeout(() => fired.push("a"), 10);
    c.advance(15);
    expect(fired).toEqual(["a"]);
    expect(c.now()).toBe(1015);
    c.advance(10);
    expect(fired).toEqual(["a", "b"]);
  });

  it("clears timers", () => {
    const c = new FakeClock();
    let fired = false;
    const id = c.setTimeout(() => { fired = true; }, 10);
    c.clearTimeout(id);
    c.advance(100);
    expect(fired).toBe(false);
    expect(c.pendingCount()).toBe(0);
  });
});

describe("mock Anthropic upstream", () => {
  let upstream: Awaited<ReturnType<typeof startMockAnthropic>> | undefined;
  afterEach(async () => { await upstream?.close(); upstream = undefined; });

  it("answers a non-streaming message and records headers", async () => {
    upstream = await startMockAnthropic();
    upstream.script.push({ text: "from-mock", model: "glm-5.3-flash" });
    const res = await fetch(`${upstream.url}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": "k", "content-type": "application/json" },
      body: JSON.stringify({ model: "glm-5.3-flash", messages: [] }),
    });
    const json = await res.json() as { content: Array<{ text: string }>; model: string };
    expect(json.model).toBe("glm-5.3-flash");
    expect(json.content[0]!.text).toBe("from-mock");
    expect(upstream.requests[0]!.headers["x-api-key"]).toBe("k");
  });

  it("streams SSE with the documented event order", async () => {
    upstream = await startMockAnthropic();
    upstream.script.push({ text: "abcdefgh", chunkDelayMs: 0 });
    const res = await fetch(`${upstream.url}/v1/messages`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ stream: true, messages: [] }),
    });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const body = await res.text();
    const order = [...body.matchAll(/^event: (\w+)/gm)].map((m) => m[1]);
    expect(order[0]).toBe("message_start");
    expect(order.at(-2)).toBe("message_delta");
    expect(order.at(-1)).toBe("message_stop");
    expect(body).toContain('"text":"abcd"');
    expect(body).toContain('"text":"efgh"');
  });

  it("emits an error event mid-stream when scripted", async () => {
    upstream = await startMockAnthropic();
    upstream.script.push({ text: "x", streamError: "overloaded_error", chunkDelayMs: 0 });
    const res = await fetch(`${upstream.url}/v1/messages`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ stream: true }),
    });
    const body = await res.text();
    expect(body).toContain("event: error");
    expect(body).toContain("overloaded_error");
  });

  it("holds requests until released", async () => {
    upstream = await startMockAnthropic();
    upstream.hold = true;
    let done = false;
    const p = fetch(`${upstream.url}/v1/messages`, { method: "POST", body: "{}" }).then(() => { done = true; });
    await tick(20);
    expect(done).toBe(false);
    upstream.release();
    await p;
    expect(done).toBe(true);
  });
});

describe("socks5Connect against the mock proxy (T-04 seed)", () => {
  it("offers only no-auth and sends the hostname (ATYP 0x03)", async () => {
    const target = await startMockAnthropic();
    const proxy = await startMockSocks5();
    try {
      const sock = await socks5Connect({ proxyHost: "127.0.0.1", proxyPort: proxy.port, targetHost: "localhost", targetPort: proxy.port === 0 ? 1 : target.port });
      sock.destroy();
      const greeting = proxy.records.find((r) => r.stage === "greeting");
      const connect = proxy.records.find((r) => r.stage === "connect");
      expect(greeting!.bytes).toBe("050100");
      expect(greeting!.methods).toEqual([0]);
      expect(connect!.atyp).toBe(0x03);
      expect(connect!.host).toBe("localhost");
      expect(connect!.port).toBe(target.port);
    } finally {
      await proxy.close();
      await target.close();
    }
  });

  it("maps a CONNECT failure to an error", async () => {
    const proxy = await startMockSocks5();
    proxy.failNextConnectWith = 0x05; // connection refused
    try {
      await expect(
        socks5Connect({ proxyHost: "127.0.0.1", proxyPort: proxy.port, targetHost: "x.invalid", targetPort: 443 }),
      ).rejects.toThrow(/reply code 5/);
    } finally {
      await proxy.close();
    }
  });

  it("times out on a proxy that stalls after the greeting", async () => {
    const proxy = await startMockSocks5();
    proxy.stallAfterGreeting = true;
    try {
      await expect(
        socks5Connect({ proxyHost: "127.0.0.1", proxyPort: proxy.port, targetHost: "x.invalid", targetPort: 443, timeoutMs: 100 }),
      ).rejects.toThrow(/timeout/);
    } finally {
      await proxy.close();
    }
  });

  it("fails closed when the proxy is down", async () => {
    await expect(
      socks5Connect({ proxyHost: "127.0.0.1", proxyPort: 1, targetHost: "x.invalid", targetPort: 443, timeoutMs: 500 }),
    ).rejects.toThrow();
  });
});
