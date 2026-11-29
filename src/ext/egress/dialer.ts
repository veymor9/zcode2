/**
 * Dialer-owned HTTP client (F-01, F-11).
 *
 * `fetch` in Bun cannot use SOCKS5 (RQ-10), so this module provides a
 * `fetch`-shaped function that tunnels HTTP/1.1 through the SOCKS5 dialer.
 * It is the only sanctioned way for gateway code to reach the Internet.
 *
 * Supported: GET/POST/etc, request headers and body, response headers and
 * streamed body, abort. Not supported (by design): redirects, HTTP/2, caching.
 */

import type { TLSSocket } from "node:tls";
import type { Socket } from "node:net";
import { socks5Connect, socks5TlsConnect, EgressError, type Socks5TlsOptions } from "./socks5.js";

export interface DialerFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  signal?: AbortSignal;
  /** Request deadline (socket + response headers), default 600s (no premature LLM timeouts). */
  timeoutMs?: number;
  /** Custom CA for TLS verification (tests / private CA). */
  ca?: string | Buffer | Array<string | Buffer>;
}

export interface DialerResponse {
  status: number;
  statusText: string;
  headers: Headers;
  body: ReadableStream<Uint8Array>;
  /** Underlying socket; closing it aborts the body. */
  socket: Socket | TLSSocket;
}

export interface Dialer {
  fetch(url: string | URL, init?: DialerFetchOptions): Promise<DialerResponse>;
  /** Close idle tunneled sockets. */
  close(): void;
  /** Number of live sockets (diagnostics/tests). */
  liveCount(): number;
}

export interface DialerConfig extends Socks5TlsOptions {
  /** Disable pooling for tests that need a fresh socket per request. */
  noPool?: boolean;
}

interface Frame {
  head: string;
  body: Buffer;
}

function encodeRequest(method: string, target: string, headers: Record<string, string>, body?: string | Uint8Array): Frame {
  const b = body === undefined ? Buffer.alloc(0) : typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body);
  const h: Record<string, string> = { ...headers };
  if (b.length > 0 || method === "POST" || method === "PUT" || method === "PATCH") {
    h["content-length"] = String(b.length);
  }
  let head = `${method} ${target} HTTP/1.1\r\n`;
  for (const [k, v] of Object.entries(h)) head += `${k}: ${v}\r\n`;
  head += "\r\n";
  return { head, body: b };
}

function isTls(url: URL): boolean {
  return url.protocol === "https:";
}

interface PoolEntry {
  key: string;
  socket: Socket | TLSSocket;
  lastUsedAt: number;
  alive: boolean;
}

/**
 * Create a dialer bound to one SOCKS5 proxy. One dialer per account/proxy
 * (G-07 allows a per-account proxy override later).
 */
export function createDialer(cfg: DialerConfig): Dialer {
  const pool: PoolEntry[] = [];
  const maxIdle = cfg.noPool ? 0 : 16;
  const idleMs = 60_000;

  function pruneIdle(now: number): void {
    for (let i = pool.length - 1; i >= 0; i--) {
      const e = pool[i]!;
      if (!e.alive || now - e.lastUsedAt > idleMs) {
        e.socket.destroy();
        pool.splice(i, 1);
      }
    }
  }

  async function openTunnel(url: URL, signal?: AbortSignal): Promise<{ socket: Socket | TLSSocket; reused: boolean }> {
    const port = Number(url.port || (isTls(url) ? 443 : 80));
    const key = `${url.hostname}:${port}:${isTls(url) ? "tls" : "tcp"}`;
    pruneIdle(Date.now());
    // Reuse a live pooled socket for the same origin.
    for (let i = pool.length - 1; i >= 0; i--) {
      const e = pool[i]!;
      if (e.key === key && e.alive && !e.socket.destroyed && !e.socket.readableEnded) {
        pool.splice(i, 1);
        return { socket: e.socket, reused: true };
      }
    }
    const base = {
      proxyHost: cfg.proxyHost,
      proxyPort: cfg.proxyPort,
      targetHost: url.hostname,
      targetPort: port,
      ...(signal ? { signal } : {}),
    };
    const socket = isTls(url)
      ? await socks5TlsConnect({ ...base, ...(cfg.ca ? { ca: cfg.ca } : {}), ...(cfg.minVersion ? { minVersion: cfg.minVersion } : {}) })
      : await socks5Connect(base);
    socket.on("error", () => { /* surfaced per request */ });
    return { socket, reused: false };
  }

  function dropFromPool(socket: Socket | TLSSocket): void {
    for (let i = pool.length - 1; i >= 0; i--) {
      if (pool[i]!.socket === socket) pool.splice(i, 1);
    }
  }

  const watched = new WeakSet<Socket | TLSSocket>();
  function release(key: string, socket: Socket | TLSSocket, alive: boolean): void {
    if (maxIdle === 0 || !alive) {
      socket.destroy();
      return;
    }
    // An idle pooled socket may die (upstream idle timeout). One listener per
    // socket drops it from the pool so the next lookup never picks a dead one.
    if (!watched.has(socket)) {
      watched.add(socket);
      socket.once("close", () => dropFromPool(socket));
      socket.once("end", () => dropFromPool(socket));
    }
    pool.push({ key, socket, lastUsedAt: Date.now(), alive: true });
    if (pool.length > maxIdle) {
      const evicted = pool.shift()!;
      evicted.socket.destroy();
    }
  }

  async function doFetch(urlInput: string | URL, init: DialerFetchOptions = {}): Promise<DialerResponse> {
    const url = new URL(typeof urlInput === "string" ? urlInput : urlInput.toString());
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error(`dialer: unsupported protocol ${url.protocol}`);
    }
    const timeoutMs = init.timeoutMs ?? 600_000;
    const port = Number(url.port || (isTls(url) ? 443 : 80));
    const key = `${url.hostname}:${port}:${isTls(url) ? "tls" : "tcp"}`;

    const { socket } = await openTunnel(url, init.signal);
    const headers = { host: url.host, connection: "keep-alive", ...(init.headers ?? {}) };
    const { head, body } = encodeRequest(init.method ?? "GET", `${url.pathname}${url.search}`, headers, init.body);

    return await new Promise<DialerResponse>((resolve, reject) => {
      let buf = Buffer.alloc(0);
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = (): void => finish(new Error("dialer: aborted"));
      function finish(err: Error): void {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        init.signal?.removeEventListener("abort", onAbort);
        socket.removeListener("data", onData);
        socket.removeListener("error", onError);
        socket.removeListener("close", onClose);
        socket.destroy();
        reject(err);
      }
      function onError(e: Error): void { finish(new EgressError(`dialer: ${e.message}`, e)); }
      function onClose(): void { finish(new Error("dialer: connection closed before response")); }
      function onData(chunk: Buffer): void {
        buf = Buffer.concat([buf, chunk]);
        const idx = buf.indexOf("\r\n\r\n");
        if (idx < 0) {
          if (buf.length > 1_048_576) finish(new Error("dialer: response headers too large"));
          return;
        }
        const lines = buf.subarray(0, idx).toString("latin1").split("\r\n");
        const m = /^HTTP\/1\.[01] (\d{3})(?: (.*))?$/.exec(lines[0] ?? "");
        if (!m) return finish(new Error(`dialer: bad status line "${lines[0]}"`));
        const hdrs = new Headers();
        for (const line of lines.slice(1)) {
          const c = line.indexOf(":");
          if (c > 0) hdrs.append(line.slice(0, c).trim(), line.slice(c + 1).trim());
        }
        settled = true;
        if (timer) clearTimeout(timer);
        init.signal?.removeEventListener("abort", onAbort);
        socket.removeListener("data", onData);
        socket.removeListener("error", onError);
        socket.removeListener("close", onClose);

        const rest = buf.subarray(idx + 4);
        const closeDelimited = !hdrs.has("content-length") && !/chunked/i.test(hdrs.get("transfer-encoding") ?? "");
        // Only return the socket to the keep-alive pool when both sides agreed
        // the connection survives this response. An upstream `connection: close`
        // (or a close-delimited body, which ends with the socket) marks it dead.
        const connHdr = (hdrs.get("connection") ?? "").toLowerCase();
        const reusable = !closeDelimited && connHdr !== "close" && !socket.destroyed && !socket.readableEnded;
        const stream = makeBodyStream(socket, rest, hdrs, closeDelimited, () => release(key, socket, reusable));
        resolve({ status: Number(m[1]), statusText: m[2] ?? "", headers: hdrs, body: stream, socket });
      }
      timer = setTimeout(() => finish(new Error("dialer: timeout waiting for response headers")), timeoutMs);
      timer.unref?.();
      init.signal?.addEventListener("abort", onAbort, { once: true });
      if (init.signal?.aborted) return onAbort();
      socket.on("data", onData);
      socket.on("error", onError);
      socket.on("close", onClose);
      socket.write(head);
      if (body.length) socket.write(body);
    });
  }

  return {
    fetch: doFetch,
    close: () => {
      for (const e of pool) e.socket.destroy();
      pool.length = 0;
    },
    liveCount: () => pool.length,
  };
}

/**
 * Turn the socket tail into a web ReadableStream, decoding chunked framing
 * when present and ending at content-length when present.
 */
function makeBodyStream(
  socket: Socket | TLSSocket,
  initial: Buffer,
  headers: Headers,
  closeDelimited: boolean,
  onDone: () => void,
): ReadableStream<Uint8Array> {
  const contentLengthHeader = headers.get("content-length");
  const total = contentLengthHeader ? Number(contentLengthHeader) : undefined;
  const chunked = /chunked/i.test(headers.get("transfer-encoding") ?? "");
  let sent = 0;
  let chunkBuf = Buffer.alloc(0);
  let done = false;
  let controller!: ReadableStreamDefaultController<Uint8Array>;

  const cleanup = (): void => {
    if (done) return;
    done = true;
    socket.removeListener("data", push);
    socket.removeListener("end", endNow);
    socket.removeListener("error", endNow);
    onDone();
  };
  const end = (): void => {
    if (done) return;
    cleanup();
    try { controller.close(); } catch { /* already closed */ }
  };
  function endNow(): void { end(); }

  function emit(data: Buffer): void {
    if (data.length === 0) return;
    if (total !== undefined) {
      const remaining = total - sent;
      if (remaining <= 0) return end();
      const out = data.length > remaining ? data.subarray(0, remaining) : data;
      sent += out.length;
      controller.enqueue(new Uint8Array(out));
      if (sent >= total) end();
      return;
    }
    controller.enqueue(new Uint8Array(data));
  }

  function push(chunk: Buffer): void {
    if (done) return;
    if (!chunked) {
      emit(chunk);
      return;
    }
    chunkBuf = Buffer.concat([chunkBuf, chunk]);
    for (;;) {
      if (done) return;
      const lineEnd = chunkBuf.indexOf("\r\n");
      if (lineEnd < 0) return;
      const size = parseInt(chunkBuf.subarray(0, lineEnd).toString("latin1"), 16);
      if (Number.isNaN(size)) { cleanup(); try { controller.error(new Error("dialer: bad chunk size")); } catch { /* closed */ } return; }
      if (size === 0) {
        // consume trailers up to the blank line
        const trailerEnd = chunkBuf.indexOf("\r\n\r\n", lineEnd);
        if (trailerEnd < 0 && chunkBuf.length < lineEnd + 4) return;
        end();
        return;
      }
      const start = lineEnd + 2;
      if (chunkBuf.length < start + size + 2) return;
      const data = chunkBuf.subarray(start, start + size);
      chunkBuf = chunkBuf.subarray(start + size + 2);
      emit(data);
    }
  }

  return new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      socket.on("data", push);
      socket.once("end", endNow);
      socket.once("error", endNow);
      if (initial.length) push(initial);
      // If headers said close-delimited and the socket already ended, end.
      if (closeDelimited && socket.readableEnded) end();
    },
    cancel() {
      cleanup();
      socket.destroy();
    },
  });
}
