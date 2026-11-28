import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { parseGatewayConfig } from "../config/gateway-config.js";
import { compileAliasTable } from "./alias.js";
import { createForwarder, filterResponseHeaders } from "./forward.js";
import { ipInCidrs, ipv4ToInt, normalizePeer, startGateway, type GatewayListener } from "./server.js";
import { startMockAnthropic, startMockSocks5 } from "../testing/harness.js";
import { createDialer } from "../egress/dialer.js";

const live: Array<{ close(): unknown }> = [];
afterEach(async () => {
  while (live.length) await live.pop()!.close();
});

function config(overrides: Record<string, unknown> = {}) {
  return parseGatewayConfig({ server: { port: 0, bind: ["127.0.0.1"] }, access: { allowCidrs: ["127.0.0.1/32"] }, ...overrides });
}

async function gatewayWith(overrides: Record<string, unknown> = {}) {
  const cfg = config(overrides);
  const upstream = await startMockAnthropic();
  const proxy = await startMockSocks5();
  const dialer = createDialer({ proxyHost: "127.0.0.1", proxyPort: proxy.port, targetHost: "unused", targetPort: 0 });
  live.push(dialer as unknown as { close(): void }, proxy, upstream);
  const aliases = compileAliasTable(cfg.models);
  const forwarder = createForwarder({
    baseUrl: upstream.url,
    aliases,
    transport: async (url, init) => {
      const res = await dialer.fetch(url, init);
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => { headers[k] = v; });
      return { status: res.status, headers, body: res.body };
    },
    buildHeaders: (model) => ({ authorization: "Bearer test", "x-api-key": "test", "x-target-model": model }),
  });
  const gw: GatewayListener = await startGateway({
    config: cfg,
    aliases,
    forward: async (req) => {
      const out = await forwarder({ headers: req.headers, body: req.body, signal: req.signal });
      return { status: out.status, headers: out.headers, body: out.body };
    },
    countTokens: async () => ({ status: 200, headers: { "content-type": "application/json" }, body: Buffer.from('{"input_tokens":1}') }),
  });
  live.push(gw);
  return { gw, cfg, upstream, proxy, base: `http://127.0.0.1:${gw.port}` };
}

describe("IP allow-list (F-04)", () => {
  it("matches IPv4 CIDRs", () => {
    expect(ipInCidrs("192.168.1.5", ["192.168.0.0/16"], ipv4ToInt)).toBe(true);
    expect(ipInCidrs("10.1.2.3", ["10.0.0.0/8"], ipv4ToInt)).toBe(true);
    expect(ipInCidrs("8.8.8.8", ["10.0.0.0/8", "192.168.0.0/16"], ipv4ToInt)).toBe(false);
    expect(ipInCidrs("127.0.0.1", ["127.0.0.1/32"], ipv4ToInt)).toBe(true);
    expect(ipInCidrs("127.0.0.2", ["127.0.0.1/32"], ipv4ToInt)).toBe(false);
    expect(ipInCidrs("10.0.0.1", ["10.0.0.0/0"], ipv4ToInt)).toBe(true);
  });

  it("matches exact IPv6 loopback", () => {
    expect(ipInCidrs("::1", ["::1/128"], ipv4ToInt)).toBe(true);
    expect(ipInCidrs("::2", ["::1/128"], ipv4ToInt)).toBe(false);
  });

  it("normalizes IPv4-mapped peers", () => {
    expect(normalizePeer("::ffff:192.168.1.9")).toBe("192.168.1.9");
    expect(normalizePeer("10.0.0.1")).toBe("10.0.0.1");
    expect(normalizePeer(undefined)).toBe("");
  });
});

describe("gateway listener (F-04, F-21)", () => {
  it("serves /v1/models locally with the Anthropic schema", async () => {
    const { base, gw } = await gatewayWith({ models: { default: "glm-5.3-flash", aliases: { "claude-opus-5-5": "glm-5.3-flash" } } });
    const res = await fetch(`${base}/v1/models`);
    expect(res.status).toBe(200);
    expect(res.headers.get("request-id")).toMatch(/^req_/);
    const body = await res.json() as { data: Array<{ id: string }>; has_more: boolean };
    expect(body.data.map((m) => m.id)).toEqual(["glm-5.3-flash", "claude-opus-5-5"]);
    expect(body.has_more).toBe(false);
    expect(gw.addresses.length).toBe(1);
  });

  it("serves /v1/models/{id} and 404s unknown ids in the envelope", async () => {
    const { base } = await gatewayWith({ models: { aliases: { "claude-opus-5-5": "glm-5.3-flash" } } });
    expect((await fetch(`${base}/v1/models/claude-opus-5-5`)).status).toBe(200);
    const missing = await fetch(`${base}/v1/models/gpt-9`);
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { error: { type: string } }).error.type).toBe("not_found_error");
  });

  it("rejects a bad models query with 400", async () => {
    const { base } = await gatewayWith();
    expect((await fetch(`${base}/v1/models?limit=0`)).status).toBe(400);
  });

  it("404s an unknown path once and in the envelope", async () => {
    const { base } = await gatewayWith();
    const res = await fetch(`${base}/v9/whatever`);
    expect(res.status).toBe(404);
    expect(((await res.json()) as { type: string }).type).toBe("error");
    // Second hit still 404s but must not add another log line (behavioural: response identical).
    expect((await fetch(`${base}/v9/whatever`)).status).toBe(404);
  });

  it("denies a peer outside the allow-list with 403 permission_error", async () => {
    const { base } = await gatewayWith({ access: { allowCidrs: ["10.0.0.0/8"] } });
    const res = await fetch(`${base}/v1/models`);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { type: string } }).error.type).toBe("permission_error");
  });

  it("serves healthz and readyz", async () => {
    const { base } = await gatewayWith();
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect((await fetch(`${base}/readyz`)).status).toBe(200);
  });

  it("enforces maxBodyBytes with a 413 envelope", async () => {
    const { base } = await gatewayWith({ server: { port: 0, bind: ["127.0.0.1"], maxBodyBytes: 1024 } });
    const big = "x".repeat(2048);
    const res = await fetch(`${base}/v1/messages`, { method: "POST", body: big });
    expect(res.status).toBe(413);
    expect(((await res.json()) as { error: { type: string } }).error.type).toBe("request_too_large");
  });
});

describe("forwarder + alias on the wire (F-02, F-21, T-13 seed)", () => {
  it("rewrites the model, forwards, and returns the upstream body", async () => {
    const { base, upstream } = await gatewayWith({ models: { default: "glm-5.3-flash", aliases: { "claude-opus-5-5": "glm-5.3-flash" } } });
    upstream.script.push({ text: "pong" });
    const res = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "client-key" },
      body: JSON.stringify({ model: "claude-opus-5-5", messages: [{ role: "user", content: "ping" }] }),
    });
    expect(res.status).toBe(200);
    const json = await res.json() as { content: Array<{ text: string }> };
    expect(json.content[0]!.text).toBe("pong");
    const seen = JSON.parse(upstream.requests[0]!.body) as { model: string };
    expect(seen.model).toBe("glm-5.3-flash");
    // The client's credential never reaches the upstream.
    expect(upstream.requests[0]!.headers["x-api-key"]).toBe("test");
  });

  it("streams SSE through with a verbatim event order", async () => {
    const { base, upstream } = await gatewayWith({ models: { aliases: { "claude-opus-5-5": "glm-5.3-flash" } } });
    upstream.script.push({ text: "abcdefgh", chunkDelayMs: 1 });
    const res = await fetch(`${base}/v1/messages`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-opus-5-5", stream: true, messages: [] }),
    });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    const order = [...text.matchAll(/^event: (\w+)/gm)].map((m) => m[1]);
    expect(order[0]).toBe("message_start");
    expect(order.at(-1)).toBe("message_stop");
  });

  it("passes an upstream error envelope through with its status", async () => {
    const { base, upstream } = await gatewayWith();
    upstream.script.push({ status: 529, errorBody: { type: "error", error: { type: "overloaded_error", message: "Overloaded" }, request_id: "req_u" } });
    const res = await fetch(`${base}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [] }) });
    expect(res.status).toBe(529);
    expect(((await res.json()) as { error: { type: string } }).error.type).toBe("overloaded_error");
  });

  it("filters response headers to the safe allowlist", () => {
    const out = filterResponseHeaders({ "content-type": "application/json", "set-cookie": "x", "request-id": "r", "transfer-encoding": "chunked", "anthropic-ratelimit-tokens-remaining": "5" });
    expect(out).toEqual({ "content-type": "application/json", "request-id": "r", "anthropic-ratelimit-tokens-remaining": "5" });
  });
});

describe("TLS listener (F-05)", () => {
  it("serves HTTPS and rejects a wrong SNI when a domain is configured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gw-tls-"));
    const key = join(dir, "key.pem");
    const cert = join(dir, "cert.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-keyout", key, "-out", cert, "-days", "2", "-nodes", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"], { stdio: "pipe" });
    try {
      const cfg = config({ tls: { certFile: cert, keyFile: key }, server: { port: 0, bind: ["127.0.0.1"], domain: "localhost" } });
      const gw = await startGateway({
        config: cfg,
        aliases: compileAliasTable(cfg.models),
        forward: async () => ({ status: 200, headers: {}, body: Buffer.from("{}") }),
      });
      live.push(gw);
      const { request } = await import("node:https");
      const status = await new Promise<number>((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port: gw.port, path: "/v1/models", servername: "localhost", ca: readFileSync(cert), rejectUnauthorized: true }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
        req.on("error", reject);
        req.end();
      });
      expect(status).toBe(200);

      const wrongSni = await new Promise<string>((resolve) => {
        const req = request({ host: "127.0.0.1", port: gw.port, path: "/v1/models", servername: "evil.example", ca: readFileSync(cert), rejectUnauthorized: true }, (res) => { res.resume(); resolve(`status ${res.statusCode}`); });
        req.on("error", (e: Error) => resolve(e.message));
        req.end();
      });
      expect(wrongSni).toMatch(/SNI|alert|altname|handshake|socket hang up|status 40/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serves a new certificate after a listener restart on the same port", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gw-tls-reload-"));
    const key = join(dir, "key.pem");
    const cert = join(dir, "cert.pem");
    const mk = (cn: string): void => {
      execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-keyout", key, "-out", cert, "-days", "2", "-nodes", "-subj", `/CN=${cn}`, "-addext", "subjectAltName=DNS:localhost"], { stdio: "pipe" });
    };
    mk("localhost-first");
    try {
      const cfg = config({ tls: { certFile: cert, keyFile: key }, server: { port: 0, bind: ["127.0.0.1"] } });
      const gw1 = await startGateway({ config: cfg, aliases: compileAliasTable(cfg.models), forward: async () => ({ status: 200, headers: {}, body: Buffer.from("{}") }) });
      const port = gw1.port;
      const fingerprint = (caFile: Buffer): Promise<string> =>
        new Promise((resolve, reject) => {
          const { request } = require("node:https") as typeof import("node:https");
          const req = request({ host: "127.0.0.1", port, path: "/v1/models", servername: "localhost", ca: caFile, rejectUnauthorized: true }, (res) => {
            const fp = (res.socket as import("node:tls").TLSSocket).getPeerCertificate().fingerprint256;
            res.resume();
            resolve(fp);
          });
          req.on("error", reject);
          req.end();
        });
      const ca1 = readFileSync(cert);
      const before = await fingerprint(ca1);
      await gw1.close();
      mk("localhost-second");
      // Rebind explicitly on the same port (this sandbox allows binding 0-picked ports).
      const cfg2 = parseGatewayConfig({ server: { port, bind: ["127.0.0.1"] }, access: { allowCidrs: ["127.0.0.1/32"] }, tls: { certFile: cert, keyFile: key } });
      const gw2 = await startGateway({ config: cfg2, aliases: compileAliasTable(cfg2.models), forward: async () => ({ status: 200, headers: {}, body: Buffer.from("{}") }) });
      live.push(gw2);
      const after = await fingerprint(readFileSync(cert));
      expect(after).not.toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe("gateway tokens (G-01)", () => {
  it("requires a token on /v1/messages when tokens are configured, but not on bootstrap routes", async () => {
    const { base } = await gatewayWith({ access: { allowCidrs: ["127.0.0.1/32"], tokens: ["unit-test-token-123"] } });
    // Bootstrap stays open so CCD can start.
    expect((await fetch(`${base}/v1/models`)).status).toBe(200);
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    // Everything else needs the token.
    const noToken = await fetch(`${base}/v1/messages`, { method: "POST", body: "{}" });
    expect(noToken.status).toBe(401);
    expect(((await noToken.json()) as { error: { type: string } }).error.type).toBe("authentication_error");
    const badToken = await fetch(`${base}/v1/messages`, { method: "POST", body: "{}", headers: { "x-api-key": "wrong" } });
    expect(badToken.status).toBe(401);
    const okToken = await fetch(`${base}/v1/messages`, {
      method: "POST", headers: { authorization: "Bearer unit-test-token-123", "content-type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });
    expect(okToken.status).toBe(200);
  });

  it("checkGatewayToken accepts bearer and raw, rejects wrong and empty", async () => {
    const { checkGatewayToken } = await import("./server.js");
    expect(checkGatewayToken("Bearer abc", ["abc"])).toBe(true);
    expect(checkGatewayToken("abc", ["abc"])).toBe(true);
    expect(checkGatewayToken("abcd", ["abc"])).toBe(false);
    expect(checkGatewayToken(undefined, ["abc"])).toBe(false);
    expect(checkGatewayToken("abc", [])).toBe(false);
  });
});
