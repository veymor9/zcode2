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
import { compileAliasTable, resolveModel } from "./alias.js";
import { createForwarder } from "./forward.js";
import { startGateway, type GatewayListener, type GatewayRequest, type GatewayResponse } from "./server.js";
import { createDialer, type Dialer } from "../egress/dialer.js";
import { parseSocks5Url, Socks5Error, EgressError } from "../egress/socks5.js";
import { SchedulerAdapter } from "../scheduler/adapter.js";
import type { AccountPool } from "../accounts/pool.js";
import { StatsRing } from "../stats/ring.js";
import { buildStatus } from "../stats/status.js";
import { scrapeCredits, QuotaRefresher, type CreditSnapshot } from "../accounts/credit.js";
import { getProvider } from "../../provider/providers.js";
import { classify } from "./classify.js";

export interface GatewayApp {
  listener: GatewayListener;
  dialer: Dialer;
  stats: StatsRing;
  /** Current gateway view-model (status endpoint + TUI panels share it). */
  status(): ReturnType<typeof buildStatus>;
  /** Refresh every account's credit now (manual / TUI `r`). */
  refreshCredits(): Promise<void>;
  close(): Promise<void>;
}

export interface GatewayAppOptions {
  config: GatewayConfig;
  /**
   * Account pool. When provided, every /v1/messages request goes through the
   * scheduler (cap, queue, affinity) and the pool's per-account credentials.
   * When absent, `buildHeaders` is used directly (single-credential mode, the
   * G3/G4 wiring kept for tests and for a one-account deployment).
   */
  pool?: AccountPool;
  buildHeaders?(resolvedModel: string): Record<string, string>;
  /** Upstream base URL, e.g. `https://api.z.ai/api/anthropic`. */
  upstreamBaseUrl: string;
  transformBody?(body: string, resolvedModel: string, requested: string | undefined): string;
  ready?(): { ready: boolean; detail: string };
  /** Enables GET /gateway/status on loopback. Token required when set. */
  statusToken?: string;
}

export async function startGatewayApp(opts: GatewayAppOptions): Promise<GatewayApp> {
  const { config } = opts;
  if (!config.enabled) throw new Error("gateway: gateway.enabled is false");
  if (!config.egress) throw new Error("gateway: gateway.egress.socks5 is required — the gateway never dials directly (R-06)");
  if (!opts.pool && !opts.buildHeaders) throw new Error("gateway: provide an account pool or a header builder");
  validateSocks5Url(config.egress.socks5);

  const ca = config.egress.caFile ? (await import("node:fs")).readFileSync(config.egress.caFile) : undefined;
  const makeDialer = (url: string): Dialer => {
    const p = parseSocks5Url(url);
    return createDialer({
      proxyHost: p.proxyHost,
      proxyPort: p.proxyPort,
      targetHost: "unused", // overwritten per request by the dialer
      targetPort: 0,
      ...(ca ? { ca } : {}),
    });
  };
  const dialer = makeDialer(config.egress.socks5);
  // Per-account egress (G-07): one dialer per distinct SOCKS5 URL, so an
  // account can leave through its own exit IP. The default dialer is shared.
  const dialers = new Map<string, Dialer>([[config.egress.socks5, dialer]]);
  const dialerFor = (socks5: string | undefined): Dialer => {
    if (!socks5 || socks5 === config.egress!.socks5) return dialer;
    let d = dialers.get(socks5);
    if (!d) {
      validateSocks5Url(socks5);
      d = makeDialer(socks5);
      dialers.set(socks5, d);
    }
    return d;
  };

  const aliases = compileAliasTable(config.models);
  const statsRing = new StatsRing({ windows: config.stats.windows, ringSize: config.stats.ringSize });
  const startedAt = Date.now();

  /** One upstream call with fully built headers; the shared transport. */
  const callUpstream = async (body: string | Buffer, headers: Record<string, string>, signal?: AbortSignal, via: Dialer = dialer) => {
    const res = await via.fetch(`${opts.upstreamBaseUrl.replace(/\/+$/, "")}/v1/messages`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body,
      ...(signal ? { signal } : {}),
    });
    const outHeaders: Record<string, string> = {};
    res.headers.forEach((v, k) => { outHeaders[k] = v; });
    return { status: res.status, headers: outHeaders, body: res.body };
  };

  let adapter: SchedulerAdapter | null = null;
  if (opts.pool) {
    const pool = opts.pool;
    adapter = new SchedulerAdapter({
      config,
      pool,
      resolve: (body: Buffer, headers: Record<string, string>) => {
        let requested: string | undefined;
        let resolved = aliases.defaultModel;
        let bodyAfterAlias = body;
        try {
          const parsed = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
          const decision = resolveModel(parsed["model"], aliases);
          requested = decision.requested;
          resolved = decision.resolved;
          if (decision.requested !== undefined && decision.resolved !== decision.requested) {
            parsed["model"] = decision.resolved;
            bodyAfterAlias = Buffer.from(JSON.stringify(parsed));
          }
        } catch { /* non-JSON forwarded as-is */ }
        // RQ-04 classification: class + chain key from headers and body.
        let parsed: Record<string, unknown> = {};
        try { parsed = JSON.parse(body.toString("utf8")) as Record<string, unknown>; } catch { /* non-JSON */ }
        const c = classify({ headers, body: parsed });
        return {
          ...(requested !== undefined ? { requested } : {}),
          resolved,
          bodyAfterAlias,
          meta: {
            agentKind: c.agentKind,
            ...(c.chainKey ? { chainKey: c.chainKey } : {}),
            ...(c.cacheTtlMs !== undefined ? { cacheTtlMs: c.cacheTtlMs } : {}),
            ...(headers["x-request-id"] ? { clientRequestId: headers["x-request-id"] } : {}),
          },
        };
      },
      send: async ({ account, body, headers, signal }) => {
        const upstream = await callUpstream(body, headers, signal, dialerFor(account.socks5));
        return { status: upstream.status, headers: upstream.headers, body: upstream.body };
      },
      onComplete: (rec) => {
        statsRing.push({
          requestId: rec.requestId,
          ...(rec.accountId ? { accountId: rec.accountId } : {}),
          resolvedModel: rec.resolvedModel,
          ...(rec.requestedModel !== undefined ? { requestedModel: rec.requestedModel } : {}),
          agentKind: rec.agentKind,
          status: rec.status,
          queueWaitMs: rec.queueWaitMs,
          ttfbMs: rec.ttfbMs,
          totalMs: rec.totalMs,
          errored: rec.errored,
        });
      },
    });
  }

  // Per-account in-flight counts for the status/TUI (F-10).
  const inFlight = new Map<string, number>();
  const bumpInFlight = (accountId: string | undefined, delta: number): void => {
    if (!accountId) return;
    const next = Math.max(0, (inFlight.get(accountId) ?? 0) + delta);
    if (next === 0) inFlight.delete(accountId);
    else inFlight.set(accountId, next);
  };

  // Credit refresher: timer (default 3 min) plus a token threshold.
  const quotaCfg = config.quota ?? { refreshMs: 180_000, refreshAfterTokens: 2_000_000 };
  const refresher =
    opts.pool
      ? new QuotaRefresher({
          refreshMs: quotaCfg.refreshMs,
          refreshAfterTokens: quotaCfg.refreshAfterTokens,
          refreshAll: async () => {
            await refreshCredits();
          },
        })
      : null;

  async function refreshCredits(): Promise<void> {
    const pool = opts.pool;
    if (!pool) return;
    await Promise.all(
      pool.refresh().map(async (a) => {
        let cred;
        try {
          cred = await a.runtime.getCredential();
        } catch {
          return; // no credential yet: nothing to scrape
        }
        let origin: string;
        try {
          origin = new URL(getProvider(cred.provider === "zai_cn" ? "zai_cn" : "zai").anthropicBaseURL).origin;
        } catch {
          return;
        }
        const snap: CreditSnapshot = await scrapeCredits(cred, {
          originFor: () => origin,
          fetchJson: async (url, headers) => {
            const res = await dialerFor(a.socks5).fetch(url, { method: "GET", headers });
            const text = await new Response(res.body).text();
            let body: unknown = null;
            try { body = JSON.parse(text); } catch { /* non-JSON */ }
            return { status: res.status, body };
          },
        });
        pool.setCredit(a.identity.accountId, snap);
        if (!snap.error && snap.exhausted) pool.parkExhausted(a.identity.accountId);
      }),
    );
  }

  const listener = await startGateway({
    config,
    aliases,
    forward: async (req: GatewayRequest): Promise<GatewayResponse> => {
      try {
        if (adapter) {
          const result = await adapter.handle({
            id: crypto.randomUUID(),
            body: req.body,
            headers: req.headers,
            signal: req.signal,
          });
          // In-flight follows the response stream, not the dispatch: the
          // adapter records completion at header time, which is before the
          // client has consumed anything.
          bumpInFlight(result.accountId, 1);
          let released = false;
          const release = (): void => {
            if (released) return;
            released = true;
            bumpInFlight(result.accountId, -1);
          };
          // A reader-level guard releases on normal end AND on cancel, since
          // TransformStream has no cancel hook.
          const reader = result.body.getReader();
          const body = new ReadableStream<Uint8Array>({
            async pull(c) {
              try {
                const { done, value } = await reader.read();
                if (done) { release(); c.close(); return; }
                c.enqueue(value);
              } catch (e) { release(); c.error(e); }
            },
            cancel(reason) { release(); return reader.cancel(reason); },
          });
          // ~4 chars/token trips the token-threshold refresh at roughly the
          // right time; the timer is the authoritative cadence.
          refresher?.noteTokens(Math.ceil(req.body.length / 4));
          return { status: result.status, headers: result.headers, body };
        }
        // Single-credential mode (no pool): direct forwarder.
        const forwarder = createForwarder({
          baseUrl: opts.upstreamBaseUrl,
          aliases,
          transport: async (_url, init) => callUpstream(init.body, init.headers, init.signal),
          buildHeaders: opts.buildHeaders!,
          ...(opts.transformBody ? { transformBody: opts.transformBody } : {}),
        });
        const out = await forwarder({ headers: req.headers, body: req.body, signal: req.signal });
        return { status: out.status, headers: out.headers, body: out.body };
      } catch (err) {
        if (err instanceof Error && err.name === "QueuedTimeout") {
          return {
            status: 529,
            headers: { "content-type": "application/json", "retry-after": "60" },
            body: Buffer.from(JSON.stringify({
              type: "error",
              error: { type: "overloaded_error", message: "queue timeout — retry shortly" },
              request_id: "req_gateway_queue",
            }), "utf8"),
          };
        }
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
    },
    ...(opts.ready ? { ready: opts.ready } : {}),
    ...(opts.statusToken !== undefined
      ? {
          statusToken: opts.statusToken,
          status: (token: string | null) => {
            if (opts.statusToken && token !== opts.statusToken) {
              return { status: 401, body: { type: "error", error: { type: "authentication_error", message: "bad or missing x-gateway-token" }, request_id: "req_gateway_status" } };
            }
            return { status: 200, body: buildStatusNow() };
          },
        }
      : {}),
  });

  refresher?.start();

  const buildStatusNow = () =>
    buildStatus({
      config,
      ...(opts.pool ? { pool: opts.pool } : {}),
      stats: statsRing,
      listener: { addresses: listener.addresses, port: listener.port },
      startedAt,
      queue: { queueLength: adapter?.queueLength() ?? 0, oldestWaitMs: adapter?.oldestWaitMs() ?? 0 },
      inFlight,
      ...(opts.pool
        ? { waiting: new Set(opts.pool.refresh().filter((a) => opts.pool!.isWaiting(a.identity.accountId)).map((a) => a.identity.accountId)) }
        : {}),
    });

  return {
    listener,
    dialer,
    stats: statsRing,
    status: buildStatusNow,
    refreshCredits,
    close: async () => {
      refresher?.stop();
      for (const d of dialers.values()) d.close();
      await listener.close();
    },
  };
}
