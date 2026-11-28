/**
 * Spike (RQ-10): SOCKS5 no-auth egress in Bun 1.4.0 without fetch proxy support.
 *
 * Proves, in one run:
 *  - a mock SOCKS5 server receives ONLY method 0x00 (no-auth);
 *  - the CONNECT request carries ATYP 0x03 (hostname), never a local IP;
 *  - TLS with SNI + certificate verification runs THROUGH the tunnel;
 *  - HTTP/1.1 request/response + streaming + abort work over the socket;
 *  - a dead proxy fails closed (no direct fallback).
 *
 * Run: bun run spike-socks5-connector.ts
 */
import net from "node:net";
import tls from "node:tls";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Inside a compiled binary import.meta.url points into $bunfs; fixture paths
// (TLS cert/key) must come from the filesystem. SPIKE_FIXTURES_DIR wins.
const DIR = process.env.SPIKE_FIXTURES_DIR ?? new URL(".", import.meta.url).pathname;

// ---------- component under test ----------

interface Socks5Options {
  proxyHost: string;
  proxyPort: number;
  targetHost: string;
  targetPort: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** Negotiate SOCKS5 (no-auth, CONNECT, ATYP 0x03) and return the raw socket. */
function socks5Connect(opts: Socks5Options): Promise<net.Socket> {
  const { proxyHost, proxyPort, targetHost, targetPort, timeoutMs = 10_000, signal } = opts;
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: proxyHost, port: proxyPort });
    let settled = false;
    const fail = (e: Error): void => {
      if (settled) return;
      settled = true;
      sock.destroy();
      reject(e);
    };
    const timer = setTimeout(() => fail(new Error("socks5: timeout")), timeoutMs);
    timer.unref?.();
    const onAbort = (): void => fail(new Error("socks5: aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });
    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      sock.removeListener("error", fail);
    };
    sock.once("error", fail);
    sock.once("connect", () => {
      // greeting: version 5, 1 method, method 0x00 only
      sock.write(Buffer.from([0x05, 0x01, 0x00]));
    });

    let stage: "greeting" | "connect" = "greeting";
    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === "greeting") {
        if (buf.length < 2) return;
        if (buf[0] !== 0x05) return fail(new Error(`socks5: bad version ${buf[0]}`));
        if (buf[1] !== 0x00) return fail(new Error(`socks5: proxy insisted on auth method ${buf[1]}`));
        buf = buf.subarray(2);
        stage = "connect";
        const host = Buffer.from(targetHost, "utf8");
        if (host.length > 255) return fail(new Error("socks5: hostname too long"));
        const req = Buffer.concat([
          Buffer.from([0x05, 0x01, 0x00, 0x03, host.length]),
          host,
          Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff]),
        ]);
        sock.write(req);
      }
      if (stage === "connect") {
        if (buf.length < 4) return;
        if (buf[0] !== 0x05) return fail(new Error(`socks5: bad reply version ${buf[0]}`));
        if (buf[1] !== 0x00) return fail(new Error(`socks5: CONNECT failed, reply code ${buf[1]}`));
        const atyp = buf[3];
        const addrLen = atyp === 0x01 ? 4 : atyp === 0x04 ? 16 : atyp === 0x03 ? 1 + buf[4] : -1;
        if (addrLen < 0) return fail(new Error(`socks5: bad reply ATYP ${atyp}`));
        const need = 4 + addrLen + 2;
        if (buf.length < need) return;
        sock.removeListener("data", onData);
        // Any bytes past the reply belong to the tunnel; hand them back by
        // unshifting into the socket's readable side.
        const rest = buf.subarray(need);
        cleanup();
        settled = true;
        if (rest.length) sock.unshift(rest);
        resolve(sock);
      }
    };
    sock.on("data", onData);
  });
}

/** fetch()-compatible request over a socket: raw HTTP/1.1 with TLS. */
async function fetchThroughSocks5(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal; ca?: string; servername?: string } = {},
): Promise<{ status: number; headers: Record<string, string>; body: AsyncIterable<Buffer>; socket: net.Socket }> {
  const u = new URL(url);
  const port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
  const raw = await socks5Connect({
    proxyHost: process.env.SPIKE_SOCKS_HOST ?? "127.0.0.1",
    proxyPort: Number(process.env.SPIKE_SOCKS_PORT ?? "0"),
    targetHost: u.hostname,
    targetPort: port,
    signal: init.signal,
  });
  let sock: tls.TLSSocket | net.Socket = raw;
  if (u.protocol === "https:") {
    sock = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const t = tls.connect(
        {
          socket: raw,
          servername: init.servername ?? u.hostname,
          ca: init.ca ? readFileSync(init.ca) : undefined,
          ALPNProtocols: ["http/1.1"],
        },
        () => {
          if (!t.authorized) return reject(new Error(`tls: not authorized: ${t.authorizationError}`));
          resolve(t);
        },
      );
      t.once("error", reject);
    });
  }

  // minimal HTTP/1.1 framing
  const headers = { host: u.host, connection: "close", ...(init.headers ?? {}) };
  if (init.body) headers["content-length"] = String(Buffer.byteLength(init.body));
  let head = `${init.method ?? "GET"} ${u.pathname}${u.search} HTTP/1.1\r\n`;
  for (const [k, v] of Object.entries(headers)) head += `${k}: ${v}\r\n`;
  head += "\r\n";
  sock.write(head + (init.body ?? ""));

  return await new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    let resolved = false;
    const onData = (d: Buffer): void => {
      buf = Buffer.concat([buf, d]);
      if (resolved) return;
      const idx = buf.indexOf("\r\n\r\n");
      if (idx < 0) return;
      const lines = buf.subarray(0, idx).toString("latin1").split("\r\n");
      const m = /^HTTP\/1\.[01] (\d{3})/.exec(lines[0] ?? "");
      if (!m) return reject(new Error(`bad status line: ${lines[0]}`));
      const hdrs: Record<string, string> = {};
      for (const line of lines.slice(1)) {
        const c = line.indexOf(":");
        if (c > 0) hdrs[line.slice(0, c).trim().toLowerCase()] = line.slice(c + 1).trim();
      }
      const rest = buf.subarray(idx + 4);
      resolved = true;
      sock.removeListener("data", onData);
      async function* body(): AsyncGenerator<Buffer> {
        if (rest.length) yield rest;
        for await (const chunk of sock as unknown as AsyncIterable<Buffer>) yield chunk;
      }
      resolve({ status: Number(m[1]), headers: hdrs, body: body(), socket: sock });
    };
    sock.on("data", onData);
    sock.once("error", reject);
  });
}

// ---------- fixtures ----------

interface Rec { stage: string; data: string }

async function withFixture<T>(fn: (ctx: {
  proxyPort: number;
  httpsPort: number;
  recs: Rec[];
}) => Promise<T>): Promise<T> {
  const recs: Rec[] = [];

  // target: an HTTPS server that answers /json and streams SSE on /stream
  const tlsServer = tls.createServer(
    { cert: readFileSync(join(DIR, "cert.pem")), key: readFileSync(join(DIR, "key.pem")) },
    (socket) => {
      let buf = "";
      socket.on("data", (d) => {
        buf += d.toString("latin1");
        const idx = buf.indexOf("\r\n\r\n");
        if (idx < 0) return;
        const line = buf.split("\r\n")[0] ?? "";
        if (line.startsWith("POST /echo")) {
          socket.write("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nconnection: close\r\n\r\n{\"ok\":true}");
          socket.end();
        } else if (line.startsWith("GET /stream")) {
          socket.write("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n");
          socket.write("event: message_start\ndata: {\"type\":\"message_start\"}\n\n");
          setTimeout(() => {
            socket.write("event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n");
            socket.end();
          }, 50);
        } else {
          socket.write("HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n");
          socket.end();
        }
        buf = "";
      });
    },
  );
  await new Promise<void>((r) => tlsServer.listen(0, "127.0.0.1", () => r()));
  const httpsPort = (tlsServer.address() as net.AddressInfo).port;

  // mock SOCKS5: assert no-auth only, hostname addressing, then dial target
  const socks = net.createServer((client) => {
    let stage = "greeting";
    let buf = Buffer.alloc(0);
    client.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === "greeting") {
        if (buf.length < 2) return;
        const n = buf[1];
        if (buf.length < 2 + n) return;
        recs.push({ stage: "greeting", data: buf.subarray(0, 2 + n).toString("hex") });
        const methods = [...buf.subarray(2, 2 + n)];
        recs.push({ stage: "methods", data: JSON.stringify(methods) });
        client.write(Buffer.from([0x05, 0x00]));
        buf = buf.subarray(2 + n);
        stage = "connect";
      }
      if (stage === "connect") {
        if (buf.length < 5) return;
        const atyp = buf[3];
        const addrLen = atyp === 0x01 ? 4 : atyp === 0x04 ? 16 : 1 + buf[4];
        const need = 4 + addrLen + 2;
        if (buf.length < need) return;
        const host = atyp === 0x03 ? buf.subarray(5, 4 + addrLen).toString("utf8")
          : atyp === 0x01 ? [...buf.subarray(4, 8)].join(".") : "ipv6";
        const port = buf.readUInt16BE(4 + addrLen);
        recs.push({ stage: "connect", data: `atyp=0x0${atyp} host=${host} port=${port}` });
        if (atyp !== 0x03) { client.end(Buffer.from([0x05, 0x08, 0, 1, 0, 0, 0, 0, 0, 0])); return; }
        stage = "tunnel";
        const rest = buf.subarray(need);
        const up = net.connect(port, "127.0.0.1", () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          if (rest.length) up.write(rest);
          client.pipe(up);
          up.pipe(client);
        });
        up.on("error", () => client.destroy());
        client.on("error", () => up.destroy());
      }
    });
  });
  await new Promise<void>((r) => socks.listen(0, "127.0.0.1", () => r()));
  const proxyPort = (socks.address() as net.AddressInfo).port;

  try {
    return await fn({ proxyPort, httpsPort, recs });
  } finally {
    socks.close();
    tlsServer.close();
  }
}

// ---------- run ----------

const results: Record<string, unknown> = {};
await withFixture(async ({ proxyPort, httpsPort, recs }) => {
  process.env.SPIKE_SOCKS_HOST = "127.0.0.1";
  process.env.SPIKE_SOCKS_PORT = String(proxyPort);

  // 1) plain request through the tunnel with verified TLS
  const r1 = await fetchThroughSocks5(`https://localhost:${httpsPort}/echo`, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{\"hi\":1}", ca: join(DIR, "cert.pem"),
  });
  let body1 = "";
  for await (const c of r1.body) body1 += c.toString();
  results.request = { status: r1.status, body: body1, tls: "verified" };

  // 2) streaming SSE frames through the tunnel
  const r2 = await fetchThroughSocks5(`https://localhost:${httpsPort}/stream`, { ca: join(DIR, "cert.pem") });
  let body2 = "";
  for await (const c of r2.body) body2 += c.toString();
  results.stream = { status: r2.status, sse: body2.includes("event: message_stop") };

  // 3) abort mid-connect: a proxy that accepts nothing
  const dead = net.createServer(() => {});
  await new Promise<void>((r) => dead.listen(0, "127.0.0.1", () => r()));
  process.env.SPIKE_SOCKS_PORT = String((dead.address() as net.AddressInfo).port);
  const ac = new AbortController();
  const p = fetchThroughSocks5(`https://localhost:${httpsPort}/echo`, { signal: ac.signal, ca: join(DIR, "cert.pem") });
  setTimeout(() => ac.abort(), 30);
  try { await p; results.abort = "NOT ABORTED"; } catch (e) { results.abort = (e as Error).message; }
  dead.close();

  // 4) fail closed: proxy down → error, no direct fallback
  process.env.SPIKE_SOCKS_PORT = "1";
  try {
    await fetchThroughSocks5(`https://localhost:${httpsPort}/echo`, { ca: join(DIR, "cert.pem") });
    results.failClosed = "NOT CLOSED";
  } catch (e) {
    results.failClosed = (e as Error).message.slice(0, 60);
  }

  results.recs = recs;
});

console.log(JSON.stringify(results, null, 2));
process.exit(0);
