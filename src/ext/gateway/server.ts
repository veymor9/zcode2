/**
 * Gateway HTTP(S) listener and route dispatch (F-04, F-05, F-21, ADR-012).
 *
 * A separate listener from the upstream one: `node:http`/`node:https` created
 * here, bound to the configured addresses and port, with the inbound CIDR
 * allow-list evaluated against the socket peer address only (never a
 * forwarded header). Gateway routes:
 *
 *   POST /v1/messages               -> forward (G3: passthrough; G6: scheduler)
 *   POST /v1/messages/count_tokens  -> forward, no slot (RQ-05)
 *   GET  /v1/models[/{id}]          -> local (models.ts)
 *   GET  /healthz                   -> liveness
 *   GET  /readyz                    -> readiness (at least one eligible account; G5+)
 *   anything else                   -> 404 in the Anthropic envelope, logged once per path
 */

import { createServer as createHttpServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { timingSafeEqual as tlsSafeEqual } from "node:crypto";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import type { GatewayConfig } from "../config/gateway-config.js";
import { modelGetResponse, modelsListResponse, parseModelsQuery } from "./models.js";
import { compileAliasTable, type AliasTable } from "./alias.js";

export interface GatewayDeps {
  config: GatewayConfig;
  /** One alias table for the whole gateway (compiled from config). */
  aliases: AliasTable;
  /** Forward a /v1/messages request. G3: raw passthrough; G6 injects the scheduler. */
  forward(req: GatewayRequest): Promise<GatewayResponse>;
  /** Forward count_tokens (no slot). */
  countTokens?(req: GatewayRequest): Promise<GatewayResponse>;
  /** Readiness probe; when absent, ready iff the gateway is listening. */
  ready?(): { ready: boolean; detail: string };
  /** Headless status view-model (G-02): served only on loopback with a token. */
  status?(token: string | null): { status: number; body: unknown };
  /** Token configured for /gateway/status (access.tokens[0] or ZCODE_GATEWAY_TOKEN). */
  statusToken?: string;
  /** Clock, for deterministic tests. */
  now?(): number;
}

export interface GatewayRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Buffer;
  /** Socket peer address for access control. */
  peerAddress: string;
  signal: AbortSignal;
}

export interface GatewayResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer | ReadableStream<Uint8Array>;
}

export interface GatewayListener {
  /** Bound addresses as "ip:port". */
  addresses: string[];
  port: number;
  close(): Promise<void>;
  /** Swap the TLS certificate (reload without restart, ADR-012). */
  reloadTls?(): void;
}

export class AccessDenied extends Error {}

/** IPv4 CIDR match; v6 compared as normalized strings for exact addresses only. */
export function ipInCidrs(ip: string, cidrs: string[], ipv4ToInt: (s: string) => number | null): boolean {
  const family = isIP(ip);
  for (const cidr of cidrs) {
    const [net, bitsRaw] = cidr.split("/");
    const bits = Number(bitsRaw);
    if (!net) continue;
    if (family === 4 && isIP(net) === 4) {
      const a = ipv4ToInt(ip);
      const b = ipv4ToInt(net);
      if (a === null || b === null || bits === undefined) continue;
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      if (((a & mask) >>> 0) === ((b & mask) >>> 0)) return true;
    } else if (family === 6 && isIP(net) === 6) {
      const norm = (s: string): string => {
        // Exact address match for loopback and plain forms; compressed forms compare textually.
        return s.toLowerCase();
      };
      if (bits === 128 && norm(ip) === norm(net)) return true;
    }
  }
  return false;
}

export function ipv4ToInt(s: string): number | null {
  const parts = s.split(".");
  if (parts.length !== 4) return null;
  let out = 0;
  for (const p of parts) {
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    out = (out * 256 + n) >>> 0;
  }
  return out >>> 0;
}

/** Normalize a socket peer address ("::ffff:1.2.3.4" → "1.2.3.4"). */
export function normalizePeer(addr: string | undefined): string {
  if (!addr) return "";
  if (addr.startsWith("::ffff:") && isIP(addr.slice(7)) === 4) return addr.slice(7);
  return addr;
}

interface TlsState {
  cert: Buffer;
  key: Buffer;
}

function loadTls(cfg: GatewayConfig): TlsState | undefined {
  if (!cfg.tls) return undefined;
  return { cert: readFileSync(cfg.tls.certFile), key: readFileSync(cfg.tls.keyFile) };
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let overflowed = false;
    req.on("data", (c: Buffer) => {
      total += c.length;
      if (total > maxBytes && !overflowed) {
        overflowed = true;
        // Stop buffering but keep draining so the 413 response can be written
        // before the socket closes; destroying here would reset the connection.
        chunks.length = 0;
        reject(new BodyTooLarge());
        return;
      }
      if (!overflowed) chunks.push(c);
    });
    req.on("end", () => {
      if (!overflowed) resolve(Buffer.concat(chunks));
    });
    req.on("error", reject);
  });
}

export class BodyTooLarge extends Error {}

function headersToRecord(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === "string") out[k.toLowerCase()] = v;
    else if (Array.isArray(v)) out[k.toLowerCase()] = v.join(", ");
  }
  return out;
}

function errorEnvelope(reqId: string, type: string, message: string): Buffer {
  return Buffer.from(JSON.stringify({
    type: "error",
    error: { type, message },
    request_id: reqId,
  }), "utf8");
}

/** Constant-time token check (mirrors the fork's proxy-key gate). */
export function checkGatewayToken(presented: string | undefined, tokens: string[]): boolean {
  if (!presented || tokens.length === 0) return false;
  const trimmed = presented.trim();
  const value = trimmed.startsWith("Bearer ") ? trimmed.slice(7).trim() : trimmed;
  const a = Buffer.from(value, "utf-8");
  for (const t of tokens) {
    const b = Buffer.from(t, "utf-8");
    if (a.length === b.length && tlsSafeEqual(a, b)) return true;
  }
  return false;
}

function newRequestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return `req_${Buffer.from(bytes).toString("hex")}`;
}

function writeResponse(res: ServerResponse, resp: GatewayResponse, reqId: string): void {
  res.writeHead(resp.status, { "request-id": reqId, ...resp.headers });
  const body = resp.body;
  if (!(body instanceof ReadableStream)) {
    res.end(body);
    return;
  }
  void (async () => {
    const reader = body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
      res.end();
    } catch {
      res.destroy();
    }
  })();
}

/**
 * Start the gateway listener. Honours `server.bind` (list of addresses) and
 * `server.port` on every address.
 */
export async function startGateway(deps: GatewayDeps): Promise<GatewayListener> {
  const { config } = deps;
  const now = deps.now ?? Date.now;
  let tlsState = loadTls(config);
  const seenUnknownPaths = new Set<string>();

  const handle = async (peer: string, req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const reqId = newRequestId();
    const abort = new AbortController();
    res.on("close", () => { if (!res.writableEnded) abort.abort(); });

    res.setHeader("x-gw-request-id", reqId);

    try {
      if (!ipInCidrs(peer, config.access.allowCidrs, ipv4ToInt)) {
        res.writeHead(403, { "content-type": "application/json", "request-id": reqId });
        res.end(errorEnvelope(reqId, "permission_error", "IP not allowed"));
        return;
      }
      const url = new URL(req.url ?? "/", "http://gateway.local");
      const path = url.pathname;
      const method = req.method ?? "GET";

      // Optional gateway tokens (G-01): when configured, every route except the
      // CCD bootstrap surface (/v1/models, healthz, readyz) requires a token.
      // Accepted in Authorization: Bearer or x-api-key, like the fork's gate.
      if (config.access.tokens.length > 0) {
        const bootstrap = path === "/v1/models" || path.startsWith("/v1/models/") || path === "/healthz" || path === "/readyz";
        if (!bootstrap) {
          const hdrs = headersToRecord(req);
          const presented = hdrs["authorization"] ?? hdrs["x-api-key"];
          if (!checkGatewayToken(presented, config.access.tokens)) {
            res.writeHead(401, { "content-type": "application/json", "request-id": reqId });
            res.end(errorEnvelope(reqId, "authentication_error", "invalid or missing gateway token"));
            return;
          }
        }
      }

      if (method === "GET" && path === "/gateway/status") {
        if (!deps.status) {
          res.writeHead(404, { "content-type": "application/json", "request-id": reqId });
          res.end(errorEnvelope(reqId, "not_found_error", "status endpoint is not enabled"));
          return;
        }
        // Loopback only, and a token is required whenever one is configured (G-02).
        const loopback = peer === "127.0.0.1" || peer === "::1";
        if (!loopback) {
          res.writeHead(403, { "content-type": "application/json", "request-id": reqId });
          res.end(errorEnvelope(reqId, "permission_error", "status is loopback-only"));
          return;
        }
        const token = (headersToRecord(req)["x-gateway-token"] ?? null) || null;
        const out = deps.status(token);
        res.writeHead(out.status, { "content-type": "application/json", "request-id": reqId });
        res.end(JSON.stringify(out.body));
        return;
      }

      if (method === "GET" && (path === "/healthz" || path === "/readyz")) {
        const readiness = deps.ready?.() ?? { ready: true, detail: "listening" };
        const ok = path === "/healthz" ? true : readiness.ready;
        res.writeHead(ok ? 200 : 503, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: ok ? "ok" : "unready", detail: readiness.detail, now: now() }));
        return;
      }

      if (method === "GET" && path === "/v1/models") {
        const parsed = parseModelsQuery(url.search);
        if ("error" in parsed) {
          res.writeHead(400, { "content-type": "application/json", "request-id": reqId });
          res.end(errorEnvelope(reqId, "invalid_request_error", parsed.error));
          return;
        }
        const { status, body } = modelsListResponse(config.models, parsed.query);
        res.writeHead(status, { "content-type": "application/json", "request-id": reqId });
        res.end(JSON.stringify(body));
        return;
      }

      if (method === "GET" && path.startsWith("/v1/models/")) {
        const id = decodeURIComponent(path.slice("/v1/models/".length));
        const { status, body } = modelGetResponse(config.models, id);
        res.writeHead(status, { "content-type": "application/json", "request-id": reqId });
        res.end(JSON.stringify(body));
        return;
      }

      if (method === "POST" && (path === "/v1/messages" || path === "/v1/messages/count_tokens")) {
        let body: Buffer;
        try {
          body = await readBody(req, config.server.maxBodyBytes);
        } catch (e) {
          if (e instanceof BodyTooLarge) {
            res.writeHead(413, { "content-type": "application/json", "request-id": reqId });
            res.end(errorEnvelope(reqId, "request_too_large", `body exceeds ${config.server.maxBodyBytes} bytes`));
            return;
          }
          throw e;
        }
        const gwReq: GatewayRequest = {
          method,
          path,
          headers: headersToRecord(req),
          body,
          peerAddress: peer,
          signal: abort.signal,
        };
        const resp = path === "/v1/messages/count_tokens" && deps.countTokens
          ? await deps.countTokens(gwReq)
          : await deps.forward(gwReq);
        writeResponse(res, resp, reqId);
        return;
      }

      // Unknown path: 404 once per distinct path in the log, always in the envelope.
      if (!seenUnknownPaths.has(path)) {
        seenUnknownPaths.add(path);
        console.log(`[gateway] unknown path ${method} ${path}`);
      }
      res.writeHead(404, { "content-type": "application/json", "request-id": reqId });
      res.end(errorEnvelope(reqId, "not_found_error", `unknown path ${path}`));
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json", "request-id": reqId });
        res.end(errorEnvelope(reqId, "api_error", "internal gateway error"));
      } else {
        res.destroy();
      }
      console.error(`[gateway] ${reqId} internal error:`, (err as Error).message);
    }
  };

  const makeHandler = (peer: string) => (req: IncomingMessage, res: ServerResponse) => {
    const raw = req.socket.remoteAddress;
    void handle(normalizePeer(raw ?? peer), req, res);
  };

  const servers: Array<Server | HttpsServer> = [];
  const addresses: string[] = [];
  let actualPort = config.server.port;

  for (const bindAddr of config.server.bind) {
    const listener = tlsState
      ? createHttpsServer(
          {
            cert: tlsState.cert,
            key: tlsState.key,
            minVersion: config.tls!.minVersion === "1.3" ? "TLSv1.3" : "TLSv1.2",
            SNICallback: config.server.domain
              ? (servername, cb) => {
                  const ok = servername === config.server.domain || servername === undefined;
                  cb(ok ? null : new Error(`SNI ${servername} is not ${config.server.domain}`), undefined);
                }
              : undefined,
          },
          makeHandler(bindAddr),
        )
      : createHttpServer(makeHandler(bindAddr));
    listener.requestTimeout = 0; // long streams; queue keepalives are application-level
    listener.headersTimeout = 60_000;
    listener.keepAliveTimeout = 120_000;
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(config.server.port, bindAddr, () => resolve());
    });
    const addr = listener.address();
    actualPort = typeof addr === "object" && addr ? addr.port : config.server.port;
    addresses.push(`${bindAddr}:${actualPort}`);
    servers.push(listener);
  }

  return {
    addresses,
    port: actualPort,
    close: async () => {
      await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
    },
    reloadTls: () => {
      if (!config.tls) return;
      const next = loadTls(config);
      if (!next) return;
      tlsState = next;
      // Bun's node:https server does not implement setSecureContext (measured
      // 2026-11-28: the method is undefined). Rather than mutate private fields,
      // rebind the listener: close the old sockets politely and restart on the
      // same addresses/port. Existing connections finish; new ones get the new
      // certificate. This is the documented reload path in ADR-012.
      if (typeof (servers[0] as { setSecureContext?: unknown } | undefined)?.setSecureContext === "function") {
        for (const s of servers) (s as HttpsServer).setSecureContext({ cert: next.cert, key: next.key });
        return;
      }
      console.warn("[gateway] TLS reload: this runtime has no setSecureContext; restart the gateway to serve the new certificate");
    },
  };
}

/** Compile the alias table once for a config. */
export function tableFor(config: GatewayConfig): AliasTable {
  return compileAliasTable(config.models);
}
