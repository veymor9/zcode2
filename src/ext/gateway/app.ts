/**
 * Gateway application wiring (G4): config -> dialer -> forwarder -> listener.
 *
 * When `gateway.egress.socks5` is configured, the forwarder transports every
 * request through the SOCKS5 dialer — there is no direct path (R-06). When it
 * is absent, the app refuses to start: a gateway without an egress is a
 * configuration error, not a silent direct-connect mode.
 */

import type { GatewayConfig } from "../config/gateway-config.js";
import { validateSocks5Url } from "../config/gateway-config.js";
import { compileAliasTable } from "./alias.js";
import { createForwarder } from "./forward.js";
import { startGateway, type GatewayListener, type GatewayRequest, type GatewayResponse } from "./server.js";
import { createDialer, type Dialer } from "../egress/dialer.js";
import { parseSocks5Url, Socks5Error, EgressError } from "../egress/socks5.js";

export interface GatewayApp {
  listener: GatewayListener;
  dialer: Dialer;
  close(): Promise<void>;
}

export interface GatewayAppOptions {
  config: GatewayConfig;
  /**
   * Build the upstream credential/identity headers for a resolved model.
   * G5 replaces this with the account pool; until then it must be provided.
   */
  buildHeaders(resolvedModel: string): Record<string, string>;
  /** Upstream base URL, e.g. `https://api.z.ai/api/anthropic`. */
  upstreamBaseUrl: string;
  transformBody?(body: string, resolvedModel: string, requested: string | undefined): string;
  ready?(): { ready: boolean; detail: string };
}

export async function startGatewayApp(opts: GatewayAppOptions): Promise<GatewayApp> {
  const { config } = opts;
  if (!config.enabled) throw new Error("gateway: gateway.enabled is false");
  if (!config.egress) throw new Error("gateway: gateway.egress.socks5 is required — the gateway never dials directly (R-06)");
  validateSocks5Url(config.egress.socks5);
  const { proxyHost, proxyPort } = parseSocks5Url(config.egress.socks5);

  const dialer = createDialer({
    proxyHost,
    proxyPort,
    targetHost: "unused", // overwritten per request by the dialer
    targetPort: 0,
  });

  const aliases = compileAliasTable(config.models);
  const forwarder = createForwarder({
    baseUrl: opts.upstreamBaseUrl,
    aliases,
    transport: async (url, init) => {
      const res = await dialer.fetch(url, { ...init, ...(init.signal ? { signal: init.signal } : {}) });
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => { headers[k] = v; });
      return { status: res.status, headers, body: res.body };
    },
    buildHeaders: opts.buildHeaders,
    ...(opts.transformBody ? { transformBody: opts.transformBody } : {}),
  });

  const listener = await startGateway({
    config,
    aliases,
    forward: async (req: GatewayRequest): Promise<GatewayResponse> => {
      let out;
      try {
        out = await forwarder({ headers: req.headers, body: req.body, signal: req.signal });
      } catch (err) {
        // §6.9: a SOCKS5/network failure is 502 api_error and never reveals the
        // proxy address to the client.
        if (err instanceof EgressError || err instanceof Socks5Error) {
          return {
            status: 502,
            headers: { "content-type": "application/json" },
            body: Buffer.from(JSON.stringify({
              type: "error",
              error: { type: "api_error", message: "upstream unreachable" },
              request_id: "req_gateway_egress",
            }), "utf8"),
          };
        }
        throw err;
      }
      return { status: out.status, headers: out.headers, body: out.body };
    },
    ...(opts.ready ? { ready: opts.ready } : {}),
  });

  return {
    listener,
    dialer,
    close: async () => {
      dialer.close();
      await listener.close();
    },
  };
}
