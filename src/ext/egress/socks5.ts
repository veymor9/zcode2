/**
 * SOCKS5 egress dialer (A-01, R-06, §6.11, ADR-013).
 *
 * The only code allowed to create sockets to the Internet. Built on
 * `node:net` + `node:tls` because Bun 1.4.0's `fetch` has no SOCKS5 support
 * (RQ-10, measured). No third-party dependency.
 *
 * Contract:
 *  - greeting offers exactly one method: 0x00 (no auth);
 *  - CONNECT always uses ATYP 0x03 (hostname) so DNS resolves at the proxy —
 *    there is no local lookup of the target name;
 *  - failure is a rejection, never a direct fallback (fail closed);
 *  - every socket creation happens here.
 */

import net from "node:net";
import tls from "node:tls";

export interface Socks5DialOptions {
  proxyHost: string;
  proxyPort: number;
  targetHost: string;
  targetPort: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const REPLY_CODES: Record<number, string> = {
  0x01: "general SOCKS server failure",
  0x02: "connection not allowed by ruleset",
  0x03: "network unreachable",
  0x04: "host unreachable",
  0x05: "connection refused",
  0x06: "TTL expired",
  0x07: "command not supported",
  0x08: "address type not supported",
};

export class Socks5Error extends Error {
  constructor(message: string, readonly replyCode?: number) {
    super(message);
    this.name = "Socks5Error";
  }
}

/**
 * A transport failure (proxy unreachable, tunnel dropped, TLS failure). The
 * listener maps this to 502 `api_error` per §6.9, never to a 500.
 */
export class EgressError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = "EgressError";
  }
}

/** Parse `socks5://host:port` / `socks5h://host:port` into dial options (validation lives in config). */
export function parseSocks5Url(raw: string): { proxyHost: string; proxyPort: number } {
  const url = new URL(raw);
  return { proxyHost: url.hostname, proxyPort: Number(url.port) };
}

/**
 * Negotiate SOCKS5 and return the raw TCP socket connected to the target.
 * Buffered bytes after the reply are unshifted back onto the socket so callers
 * (TLS or HTTP) see a clean stream.
 */
export function socks5Connect(opts: Socks5DialOptions): Promise<net.Socket> {
  const { proxyHost, proxyPort, targetHost, targetPort, timeoutMs = 10_000, signal } = opts;
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: proxyHost, port: proxyPort });
    let settled = false;
    const fail = (e: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      sock.destroy();
      // Transport-level failures are EgressError so callers map them to 502;
      // protocol rejections keep their Socks5Error type and reply code.
      reject(e instanceof Socks5Error || e instanceof EgressError ? e : new EgressError(e.message, e));
    };
    const timer = setTimeout(() => fail(new Socks5Error("socks5: timeout")), timeoutMs);
    timer.unref?.();
    const onAbort = (): void => fail(new Socks5Error("socks5: aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });
    function cleanup(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      sock.removeListener("error", fail);
      sock.removeListener("data", onData);
    }
    sock.once("error", fail);
    sock.once("connect", () => {
      sock.write(Buffer.from([0x05, 0x01, 0x00]));
    });
    sock.once("error", (e: Error) => fail(new EgressError(`socks5: socket error: ${e.message}`, e)));

    let stage: "greeting" | "connect" = "greeting";
    let buf = Buffer.alloc(0);
    function onData(chunk: Buffer): void {
      buf = Buffer.concat([buf, chunk]);
      if (stage === "greeting") {
        if (buf.length < 2) return;
        if (buf[0] !== 0x05) return fail(new Socks5Error(`socks5: bad version ${buf[0]}`));
        if (buf[1] !== 0x00) return fail(new Socks5Error(`socks5: proxy requires auth method ${buf[1]}`));
        buf = buf.subarray(2);
        stage = "connect";
        const host = Buffer.from(targetHost, "utf8");
        if (host.length === 0 || host.length > 255) return fail(new Socks5Error("socks5: invalid hostname length"));
        sock.write(Buffer.concat([
          Buffer.from([0x05, 0x01, 0x00, 0x03, host.length]),
          host,
          Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff]),
        ]));
      }
      if (stage === "connect") {
        if (buf.length < 4) return;
        if (buf[0] !== 0x05) return fail(new Socks5Error(`socks5: bad reply version ${buf[0]}`));
        if (buf[1] !== 0x00) {
          const code = buf[1]!;
          return fail(new Socks5Error(`socks5: CONNECT failed, reply code ${code} (${REPLY_CODES[code] ?? "unknown"})`, code));
        }
        const atyp = buf[3]!;
        const addrLen = atyp === 0x01 ? 4 : atyp === 0x04 ? 16 : atyp === 0x03 ? 1 + (buf[4] ?? 0) : -1;
        if (addrLen < 0) return fail(new Socks5Error(`socks5: bad reply ATYP ${atyp}`));
        const need = 4 + addrLen + 2;
        if (buf.length < need) return;
        const rest = buf.subarray(need);
        cleanup();
        settled = true;
        if (rest.length) sock.unshift(rest);
        resolve(sock);
      }
    }
    sock.on("data", onData);
  });
}

export interface Socks5TlsOptions extends Socks5DialOptions {
  servername?: string;
  ca?: string | Buffer | Array<string | Buffer>;
  minVersion?: "TLSv1.2" | "TLSv1.3";
}

/** Dial through SOCKS5 and wrap the tunnel in TLS with SNI and certificate verification. */
export async function socks5TlsConnect(opts: Socks5TlsOptions): Promise<tls.TLSSocket> {
  const raw = await socks5Connect(opts);
  return await new Promise<tls.TLSSocket>((resolve, reject) => {
    const t = tls.connect(
      {
        socket: raw,
        servername: opts.servername ?? opts.targetHost,
        ...(opts.ca ? { ca: opts.ca } : {}),
        ...(opts.minVersion ? { minVersion: opts.minVersion } : {}),
        ALPNProtocols: ["http/1.1"],
      },
      () => {
        if (!t.authorized) {
          const err = new EgressError(`tls: certificate not authorized: ${String(t.authorizationError)}`);
          t.destroy();
          reject(err);
          return;
        }
        resolve(t);
      },
    );
    t.once("error", (e: Error) => reject(new EgressError(`tls: ${e.message}`, e)));
    opts.signal?.addEventListener("abort", () => { t.destroy(); reject(new EgressError("tls: aborted")); }, { once: true });
  });
}
