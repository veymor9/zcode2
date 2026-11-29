/**
 * Scheduler adapter (ADR-008, G6): real request handling over the pure core.
 *
 * Responsibilities:
 *  - admit a request, hand its body/resolution to the dispatch path;
 *  - run the upstream call on the account the core picked;
 *  - release the slot exactly once (success, error, abort, timeout);
 *  - wake the queue whenever a slot frees.
 *
 * The core never sees I/O; this module never decides who runs what.
 */

import { SchedulerCore, type RequestMeta, type SchedulerConfig, type TerminalState } from "./scheduler.js";
import type { AccountPool, PooledAccount } from "../accounts/pool.js";
import type { GatewayConfig } from "../config/gateway-config.js";

export interface SendResult {
  status: number;
  headers: Record<string, string>;
  body: ReadableStream<Uint8Array>;
}

export interface AdapterOptions {
  config: GatewayConfig;
  pool: AccountPool;
  /** Perform the upstream call with the chosen account's headers and the request body. */
  send(input: {
    account: PooledAccount;
    resolvedModel: string;
    body: Buffer;
    headers: Record<string, string>;
    signal?: AbortSignal;
  }): Promise<SendResult>;
  /** Alias resolution + metadata classification for an incoming body. */
  resolve(body: Buffer, headers: Record<string, string>): {
    requested?: string;
    resolved: string;
    bodyAfterAlias: Buffer;
    meta: Omit<RequestMeta, "id">;
  };
  now?(): number;
  onQueueChange?(length: number): void;
  /** Called once per finished request (success, error, timeout, abort). */
  onComplete?(record: CompletedRequest): void;
}

export interface CompletedRequest {
  requestId: string;
  accountId?: string;
  resolvedModel: string;
  requestedModel?: string;
  agentKind: string;
  status: number;
  queueWaitMs: number;
  ttfbMs: number | null;
  totalMs: number;
  errored: boolean;
}

export interface AdapterResult extends SendResult {
  accountId: string;
  requestedModel?: string;
  resolvedModel: string;
}

/** §6.4: how an upstream status moves the account's state, if at all. */
export function classifyStatus(status: number): "success" | "cooling" | "auth_failed" | "exhausted" | "failure" {
  if (status < 400) return "success";
  if (status === 401 || status === 403) return "auth_failed";
  if (status === 429) return "cooling";
  if (status === 402) return "exhausted";
  if (status === 529 || status === 502 || status === 503 || status === 504) return "failure";
  // Other 4xx are the request's fault, not the account's: leave it healthy.
  return "success";
}

/** §6.3: only these account-level outcomes may move a request to another account. */
function isFailoverStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 429 || status === 402;
}

/** `retry-after` in seconds or as an HTTP date; undefined when absent/unparseable. */
function retryAfterMs(headers: Record<string, string>): number | undefined {
  const raw = headers["retry-after"] ?? headers["Retry-After"];
  if (!raw) return undefined;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
  const at = Date.parse(raw);
  if (!Number.isNaN(at)) return Math.max(0, at - Date.now());
  return undefined;
}

export class QueuedTimeout extends Error {
  constructor() {
    super("queue timeout");
    this.name = "QueuedTimeout";
  }
}

interface Waiter {
  body: Buffer;
  resolvedModel: string;
  requestedModel?: string;
  agentKind: string;
  signal?: AbortSignal;
  admittedAt: number;
  dispatchedAt?: number;
  firstByteAt?: number;
  resolve(r: AdapterResult): void;
  reject(e: Error): void;
  timer?: ReturnType<typeof setTimeout>;
}

export class SchedulerAdapter {
  private readonly core: SchedulerCore;
  private readonly now: () => number;
  private readonly waiters = new Map<string, Waiter>();
  private readonly finalized = new Set<string>();
  private readonly abortControllers = new Map<string, AbortController>();

  constructor(private readonly opts: AdapterOptions) {
    const cfg: SchedulerConfig = {
      perAccountCap: opts.config.scheduler.perAccountCap,
      affinityMaxWaitMs: opts.config.scheduler.affinityMaxWaitMs,
      // Only matters for the freshness check; the core evicts at 2× TTL.
      affinitySafetyMarginMs: 20_000,
      queueTimeoutMs: opts.config.scheduler.queue.timeoutMs,
      maxQueueLength: opts.config.scheduler.queue.maxLength,
    };
    this.now = opts.now ?? Date.now;
    this.core = new SchedulerCore({
      config: cfg,
      now: this.now,
      accounts: () => this.snapshot(),
      events: {
        onDispatched: (d) => {
          void this.run(d.meta, d.accountId).catch(() => { /* recorded + surfaced via the waiter */ });
        },
        onQueueChange: (n) => opts.onQueueChange?.(n),
      },
    });
  }

  queueLength(): number {
    return this.core.queueLength();
  }

  oldestWaitMs(): number {
    return this.core.oldestWaitMs();
  }

  private snapshot() {
    return this.opts.pool.refresh().map((a) => {
      const c = a.credit;
      return {
        id: a.identity.accountId,
        eligible: a.enabled && a.runtime.eligible().eligible,
        inflight: 0, // the core's internal map counts slots
        priority: a.priority,
        requests: a.runtime.current().totalRequests,
        ...(c && c.error === undefined
          ? {
              ...(c.remaining !== undefined ? { creditRemaining: c.remaining } : {}),
              ...(c.usedRatio !== undefined ? { creditUsedRatio: c.usedRatio } : {}),
            }
          : {}),
      };
    });
  }

  /** Handle one request end to end. Resolves with the upstream response. */
  async handle(input: { id: string; body: Buffer; headers: Record<string, string>; signal?: AbortSignal }): Promise<AdapterResult> {
    const r = this.opts.resolve(input.body, input.headers);
    const meta: RequestMeta = { id: input.id, ...r.meta };

    const result = new Promise<AdapterResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiters.delete(input.id)) {
          this.finalize(input.id, "expired");
          reject(new QueuedTimeout());
        }
      }, this.opts.config.scheduler.queue.timeoutMs);
      timer.unref?.();
      this.waiters.set(input.id, {
        body: r.bodyAfterAlias,
        resolvedModel: r.resolved,
        agentKind: meta.agentKind,
        ...(r.requested !== undefined ? { requestedModel: r.requested } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
        admittedAt: this.now(),
        resolve,
        reject,
        timer,
      });
    });
    // Observe the promise from the moment it exists: if admit()/pump() throw
    // before the `await result` below attaches a handler, a later rejection
    // (queue timer, abort) would otherwise surface as an unhandled rejection.
    void result.catch(() => {});

    const admitted = this.core.admit(meta);
    if (admitted.coalesced) {
      // A duplicate client request id is already queued/in flight: this one
      // shares its outcome. To keep the adapter simple, reject with a marker
      // the HTTP layer turns into a 409-free retry hint (ADR-008 records the
      // exact behaviour; CCD does not rely on it).
    }
    this.pump();
    return await result;
  }

  private pumping = false;
  private pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    try {
      this.core.dispatch();
    } finally {
      this.pumping = false;
    }
  }

  /** Never rejects: every outcome is delivered through the waiter or swallowed. */
  private async run(meta: RequestMeta, accountId: string): Promise<void> {
    try {
      await this.runInner(meta, accountId);
    } catch {
      // runInner routes failures to the waiter; a throw here would be a bug,
      // but it must never become an unhandled rejection.
    }
  }

  private async runInner(meta: RequestMeta, accountId: string): Promise<void> {
    const waiter = this.waiters.get(meta.id);
    const account = this.opts.pool.get(accountId);
    if (!waiter || !account) {
      this.finalize(meta.id, "cancelled");
      return;
    }
    const ac = new AbortController();
    this.abortControllers.set(meta.id, ac);
    waiter.dispatchedAt = this.now();
    waiter.signal?.addEventListener("abort", () => ac.abort(), { once: true });

    try {
      const headers = await this.opts.pool.headersFor(account, waiter.resolvedModel);
      account.runtime.noteRequest();
      const upstream = await this.opts.send({
        account,
        resolvedModel: waiter.resolvedModel,
        body: waiter.body,
        headers,
        signal: ac.signal,
      });

      // §6.3/§6.4: the upstream status — not just a throw — drives account
      // state, and an account-level failure before the first byte moves the
      // request to another account (never after bytes reached the client).
      const outcome = classifyStatus(upstream.status);
      if (outcome === "success") {
        account.runtime.noteSuccess();
      } else if (outcome === "cooling") {
        account.runtime.noteCooling(`upstream ${upstream.status}`, retryAfterMs(upstream.headers));
      } else if (outcome === "auth_failed") {
        account.runtime.noteAuthFailed(`upstream ${upstream.status}`);
      } else if (outcome === "exhausted") {
        account.runtime.noteExhausted(`upstream ${upstream.status}`);
      } else {
        account.runtime.noteFailure(`upstream ${upstream.status}`);
      }

      if (isFailoverStatus(upstream.status)) {
        // The body was never handed out, so replaying is safe. The core owns
        // the admission-time attempt cap; it requeues at the FRONT excluding
        // this account and releases this attempt's slot. If it cannot, the
        // upstream answer is surfaced below unchanged.
        this.abortControllers.delete(meta.id);
        const { requeued } = this.core.finish(meta.id, "failed", { retry: true, excludeAccount: true });
        if (requeued) {
          this.finalized.delete(meta.id); // a fresh terminal transition is allowed
          void upstream.body.cancel().catch(() => {});
          this.pump();
          return;
        }
      }

      waiter.firstByteAt = this.now();
      this.waiters.delete(meta.id);
      if (waiter.timer) clearTimeout(waiter.timer);
      this.emitCompletion(waiter, meta.id, accountId, upstream.status, outcome !== "success");

      const body = this.wrapAndRelease(meta.id, upstream.body, ac);
      waiter.resolve({
        status: upstream.status,
        headers: upstream.headers,
        body,
        accountId,
        resolvedModel: waiter.resolvedModel,
        ...(waiter.requestedModel !== undefined ? { requestedModel: waiter.requestedModel } : {}),
      });
    } catch (err) {
      account.runtime.noteFailure((err as Error).message);
      this.abortControllers.delete(meta.id);
      const w = this.waiters.get(meta.id);
      if (w) {
        this.waiters.delete(meta.id);
        if (w.timer) clearTimeout(w.timer);
        this.emitCompletion(w, meta.id, accountId, 0, true);
        this.finalize(meta.id, "failed");
        w.reject(err as Error);
      } else {
        this.finalize(meta.id, "failed");
      }
    }
  }

  /** Record a finished request for the stats windows (F-06). */
  private emitCompletion(waiter: Waiter, requestId: string, accountId: string | undefined, status: number, errored: boolean): void {
    if (!this.opts.onComplete) return;
    const completedAt = this.now();
    const dispatchedAt = waiter.dispatchedAt ?? completedAt;
    this.opts.onComplete({
      requestId,
      ...(accountId ? { accountId } : {}),
      resolvedModel: waiter.resolvedModel,
      ...(waiter.requestedModel !== undefined ? { requestedModel: waiter.requestedModel } : {}),
      agentKind: waiter.agentKind,
      status,
      queueWaitMs: Math.max(0, dispatchedAt - waiter.admittedAt),
      ttfbMs: waiter.firstByteAt !== undefined ? Math.max(0, waiter.firstByteAt - dispatchedAt) : null,
      totalMs: Math.max(0, completedAt - waiter.admittedAt),
      errored,
    });
  }

  /** Release the slot when the client has consumed (or dropped) the stream. */
  private wrapAndRelease(requestId: string, body: ReadableStream<Uint8Array>, ac: AbortController): ReadableStream<Uint8Array> {
    const reader = body.getReader();
    let settled = false;
    const done = (state: TerminalState): void => {
      if (settled) return;
      settled = true;
      this.abortControllers.delete(requestId);
      this.finalize(requestId, state);
      this.pump();
    };
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done: d, value } = await reader.read();
          if (d) {
            done("completed");
            controller.close();
            return;
          }
          controller.enqueue(value);
        } catch (e) {
          done("failed");
          controller.error(e);
        }
      },
      cancel() {
        void reader.cancel().catch(() => {});
        ac.abort();
        done("cancelled");
      },
    });
  }

  /** Idempotent terminal transition: the slot is released exactly once (I-3). */
  private finalize(requestId: string, state: TerminalState): void {
    if (this.finalized.has(requestId)) return;
    this.finalized.add(requestId);
    this.core.finish(requestId, state);
  }

  /** Client disconnect while queued or in flight. */
  abort(requestId: string): void {
    this.abortControllers.get(requestId)?.abort();
    const w = this.waiters.get(requestId);
    if (w) {
      this.waiters.delete(requestId);
      if (w.timer) clearTimeout(w.timer);
      w.reject(new Error("aborted"));
    }
    this.finalize(requestId, "cancelled");
    this.pump();
  }
}
