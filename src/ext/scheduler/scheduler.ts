/**
 * Scheduler core: pure decision logic (ADR-008, §6.3).
 *
 * No I/O, no sockets, no timers. Inputs are events; outputs are decisions.
 * The adapter (G6b) performs the upstream call. This separation is what makes
 * the invariants testable with a fake clock.
 *
 * Invariants the adapter must never violate:
 *   I-1 per-account inflight <= cap
 *   I-2 total inflight <= sum(cap over eligible accounts)
 *   I-3 acquires == releases (no leaked slots)
 *   I-5 exactly one terminal state per request
 */

export type AgentKind = "main" | "subagent" | "background" | "other";

export interface RequestMeta {
  /** Gateway request id. */
  id: string;
  /** Chain key = sessionId + ":" + agentKey (ADR-004). Absent = no affinity. */
  chainKey?: string;
  agentKind: AgentKind;
  /** Client request id for retry coalescing (ADR-008). */
  clientRequestId?: string;
  /** TTL of the prompt cache for this chain, ms (RQ-07). */
  cacheTtlMs?: number;
}

export type RequestState = "queued" | "dispatched" | "completed" | "failed" | "cancelled" | "expired";

export interface QueueEntry {
  meta: RequestMeta;
  arrivedAt: number;
  attempts: number;
  /** Accounts excluded after failures (never retried on these). */
  excluded: Set<string>;
}

export interface SchedulerConfig {
  perAccountCap: number;
  affinityMaxWaitMs: number;
  affinitySafetyMarginMs: number;
  queueTimeoutMs: number;
  maxQueueLength: number;
}

export interface AccountSnapshot {
  id: string;
  eligible: boolean;
  /** In-flight requests currently held (from the adapter, not guessed). */
  inflight: number;
  /** Credit remaining when a snapshot exists (drives the credit preference). */
  creditRemaining?: number;
  /** 0..1 used share when only a ratio is known (lower is better). */
  creditUsedRatio?: number;
  /** Operator preference when credit is unknown (higher wins). */
  priority?: number;
  /** Completed requests so far, used to balance when credit/priority tie. */
  requests?: number;
}

export interface ChainRecord {
  accountId: string;
  lastTouchAt: number;
  ttlMs: number;
  requestCount: number;
}

export interface DispatchDecision {
  kind: "dispatch";
  accountId: string;
  meta: RequestMeta;
  /** 1-based attempt number for this request (failover increments it, §6.3). */
  attempt: number;
  /** Accounts already tried and excluded for this request. */
  excluded: ReadonlySet<string>;
}

export interface WaitDecision {
  kind: "wait";
  /** Why the head-of-queue entry cannot be dispatched now. */
  reason: "no_capacity" | "affinity_wait";
  /** Earliest time it may be re-evaluated (affinity wait only). */
  retryAt?: number;
}

export type TerminalState = "completed" | "failed" | "cancelled" | "expired";

export interface SchedulerEvents {
  onDispatched?(decision: DispatchDecision): void;
  onTerminal?(requestId: string, state: TerminalState, accountId?: string): void;
  onQueueChange?(length: number): void;
}

export class SchedulerCore {
  private readonly cfg: SchedulerConfig;
  private readonly now: () => number;
  private readonly accounts: () => AccountSnapshot[];
  private readonly events: SchedulerEvents;
  private queue: QueueEntry[] = [];
  private chainTable = new Map<string, ChainRecord>();
  private inflight = new Map<string, string>(); // requestId -> accountId
  private terminals = new Map<string, TerminalState>();
  private byClientId = new Map<string, string>(); // clientRequestId -> requestId

  constructor(opts: {
    config: SchedulerConfig;
    accounts(): AccountSnapshot[];
    now?(): number;
    events?: SchedulerEvents;
  }) {
    this.cfg = opts.config;
    this.accounts = opts.accounts;
    this.now = opts.now ?? Date.now;
    this.events = opts.events ?? {};
  }

  queueLength(): number {
    return this.queue.length;
  }

  oldestWaitMs(): number {
    const head = this.queue[0];
    return head ? this.now() - head.arrivedAt : 0;
  }

  chainFor(chainKey: string | undefined): ChainRecord | undefined {
    if (!chainKey) return undefined;
    return this.chainTable.get(chainKey);
  }

  /** In-flight counts as the core sees them (must equal the adapter's). */
  inflightCounts(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const accountId of this.inflight.values()) {
      counts.set(accountId, (counts.get(accountId) ?? 0) + 1);
    }
    return counts;
  }

  /**
   * Enqueue a request. Returns the existing request id when a duplicate
   * client request id is already queued or in flight (coalescing, ADR-008),
   * otherwise the new entry id.
   */
  admit(meta: RequestMeta): { requestId: string; coalesced: boolean } {
    if (meta.clientRequestId) {
      const existing = this.byClientId.get(meta.clientRequestId);
      if (existing) {
        const live = this.terminals.get(existing) === undefined;
        if (live) return { requestId: existing, coalesced: true };
      }
    }
    this.queue.push({ meta, arrivedAt: this.now(), attempts: 0, excluded: new Set() });
    this.metaById.set(meta.id, meta);
    // The §6.3 attempt cap is fixed at admission: min(eligible accounts, 3).
    // Computing it later would shrink it the moment the first account fails
    // and turns cooling — which must not cancel a failover already in flight.
    const eligibleAtAdmission = this.accounts().filter((a) => a.eligible).length;
    this.maxAttemptsById.set(meta.id, Math.max(1, Math.min(eligibleAtAdmission, 3)));
    if (meta.clientRequestId) this.byClientId.set(meta.clientRequestId, meta.id);
    this.events.onQueueChange?.(this.queue.length);
    return { requestId: meta.id, coalesced: false };
  }

  /** Remove an old chain record and any expired ones (called periodically). */
  evictChains(): void {
    const now = this.now();
    for (const [key, rec] of this.chainTable) {
      if (now - rec.lastTouchAt >= rec.ttlMs * 2) this.chainTable.delete(key);
    }
  }

  /**
   * Decide which queued requests to dispatch now. Walks in arrival order and
   * skips ahead only for bounded affinity waits. Called after enqueue, slot
   * release, account state change and config reload.
   */
  dispatch(): DispatchDecision[] {
    const out: DispatchDecision[] = [];
    const accounts = this.accounts();
    const counts = this.inflightCounts();
    const now = this.now();
    const remaining: QueueEntry[] = [];

    for (const entry of this.queue) {
      // Expire queued requests past their deadline (§6.6 queueTimeoutMs).
      if (now - entry.arrivedAt >= this.cfg.queueTimeoutMs) {
        this.finish(entry.meta.id, "expired");
        continue;
      }
      const accountId = this.pick(entry, accounts, counts, now);
      if (accountId === "wait_affinity") {
        // Bounded affinity wait: keep it and later entries may proceed.
        remaining.push(entry);
        continue;
      }
      if (accountId === null) {
        remaining.push(entry);
        continue;
      }
      // Dispatch on `accountId`.
      counts.set(accountId, (counts.get(accountId) ?? 0) + 1);
      this.inflight.set(entry.meta.id, accountId);
      if (entry.meta.chainKey) {
        const ttl = entry.meta.cacheTtlMs ?? 5 * 60_000;
        this.chainTable.set(entry.meta.chainKey, {
          accountId,
          lastTouchAt: now,
          ttlMs: ttl,
          requestCount: (this.chainTable.get(entry.meta.chainKey)?.requestCount ?? 0) + 1,
        });
      }
      const decision: DispatchDecision = {
        kind: "dispatch",
        accountId,
        meta: entry.meta,
        attempt: entry.attempts + 1,
        excluded: new Set(entry.excluded),
      };
      out.push(decision);
      this.events.onDispatched?.(decision);
    }

    this.queue = remaining;
    this.events.onQueueChange?.(this.queue.length);
    return out;
  }

  /**
   * Choose an account for one entry, or signal a wait.
   * Returns an account id, or:
   *   null             -> no capacity anywhere
   *   "wait_affinity"  -> a fresh binding exists but is saturated; wait briefly
   */
  private pick(entry: QueueEntry, accounts: AccountSnapshot[], counts: Map<string, number>, now: number): string | null | "wait_affinity" {
    const free = accounts.filter(
      (a) => a.eligible && (counts.get(a.id) ?? 0) < this.cfg.perAccountCap && !entry.excluded.has(a.id),
    );
    if (free.length === 0) return null;

    if (entry.meta.chainKey) {
      const rec = this.chainTable.get(entry.meta.chainKey);
      if (rec) {
        const fresh = now - rec.lastTouchAt < rec.ttlMs - this.cfg.affinitySafetyMarginMs;
        if (fresh) {
          const bound = accounts.find((a) => a.id === rec.accountId);
          const boundCount = counts.get(rec.accountId) ?? 0;
          if (bound && bound.eligible && !entry.excluded.has(rec.accountId)) {
            if (boundCount < this.cfg.perAccountCap) return rec.accountId;
            // Saturated but fresh: wait up to affinityMaxWaitMs, unless the wait
            // budget is spent — then migrate.
            const waited = now - entry.arrivedAt;
            if (waited < this.cfg.affinityMaxWaitMs) return "wait_affinity";
            // fall through to balanced pick (migration)
          }
        }
      }
    }

    // Balanced fill, with a credit preference tier on top:
    //   1. an account with known credit and more remaining (or a lower used
    //      share) is preferred over one without a snapshot;
    //   2. accounts without credit fall back to their configured priority
    //      (higher wins) — the operator's choice at login time;
    //   3. within a tier, fewest in-flight, then id order (balanced fill).
    // A saturated account is never picked: `free` already filtered by cap.
    const creditTier = (a: AccountSnapshot): [number, number] => {
      if (a.creditRemaining !== undefined) return [2, a.creditRemaining];
      if (a.creditUsedRatio !== undefined) return [2, -a.creditUsedRatio];
      return [1, a.priority ?? 0];
    };
    free.sort((a, b) => {
      const ta = creditTier(a);
      const tb = creditTier(b);
      if (ta[0] !== tb[0]) return tb[0] - ta[0];
      if (ta[1] !== tb[1]) return tb[1] - ta[1];
      const ca = counts.get(a.id) ?? 0;
      const cb = counts.get(b.id) ?? 0;
      if (ca !== cb) return ca - cb;
      // Without credit both tiers tie, so balance on lifetime requests before
      // falling back to id — otherwise one account takes every request.
      const ra = a.requests ?? 0;
      const rb = b.requests ?? 0;
      if (ra !== rb) return ra - rb;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    return free[0]!.id;
  }

  /** Mark a dispatched request as finished (success or failure). Releases the slot. */
  finish(requestId: string, state: TerminalState, opts: { retry?: boolean; excludeAccount?: boolean } = {}): {
    requeued: boolean;
  } {
    const accountId = this.inflight.get(requestId);
    if (accountId === undefined) {
      // Not in flight: it may be a queued request being cancelled.
      const idx = this.queue.findIndex((e) => e.meta.id === requestId);
      if (idx >= 0) {
        const entry = this.queue[idx]!;
        this.queue.splice(idx, 1);
        this.terminals.set(requestId, state);
        if (entry.meta.clientRequestId) this.byClientId.delete(entry.meta.clientRequestId);
        this.events.onTerminal?.(requestId, state);
        this.events.onQueueChange?.(this.queue.length);
      }
      return { requeued: false };
    }

    this.inflight.delete(requestId);
    this.events.onTerminal?.(requestId, state, accountId);
    this.terminals.set(requestId, state);

    // §6.3: requeue at the FRONT with the failed account excluded, but only
    // before any response byte reached the client and only up to the attempt
    // cap fixed at admission.
    const meta = this.findEntryMeta(requestId);
    const priorAttempts = meta ? (this.attemptsById.get(requestId) ?? 0) : 0;
    const maxAttempts = this.maxAttemptsById.get(requestId) ?? 1;
    const retryable =
      opts.retry === true &&
      state === "failed" &&
      opts.excludeAccount === true &&
      meta !== undefined &&
      priorAttempts + 1 < maxAttempts;

    if (!retryable) {
      if (state === "completed") {
        // Touch the chain so affinity knows the cache was just used.
        if (meta?.chainKey) {
          const rec = this.chainTable.get(meta.chainKey);
          if (rec) rec.lastTouchAt = this.now();
        }
      }
      this.attemptsById.delete(requestId);
      this.maxAttemptsById.delete(requestId);
      this.excludeById.delete(requestId);
      return { requeued: false };
    }

    // Keep every exclusion from earlier attempts: an account that failed once
    // must not be retried later in the same request.
    const prev = this.excludeById.get(requestId) ?? new Set<string>();
    prev.add(accountId);
    this.excludeById.set(requestId, prev);
    const entry: QueueEntry = {
      meta,
      arrivedAt: this.now(),
      attempts: priorAttempts + 1,
      excluded: prev,
    };
    this.queue.unshift(entry);
    this.terminals.delete(requestId);
    this.events.onQueueChange?.(this.queue.length);
    return { requeued: true };
  }

  private findEntryMeta(requestId: string): RequestMeta | undefined {
    return this.metaById.get(requestId);
  }

  // Registered on admit and on dispatch so `finish` can find the meta.
  private metaById = new Map<string, RequestMeta>();
  // Failover bookkeeping (§6.3): attempt count, cumulative exclusions, cap.
  private attemptsById = new Map<string, number>();
  private excludeById = new Map<string, Set<string>>();
  private maxAttemptsById = new Map<string, number>();

  registerMeta(meta: RequestMeta): void {
    this.metaById.set(meta.id, meta);
    if (meta.clientRequestId) this.byClientId.set(meta.clientRequestId, meta.id);
  }

  /** Drop a client-id mapping (after a coalesced duplicate finishes). */
  releaseClientId(clientRequestId: string | undefined): void {
    if (clientRequestId) this.byClientId.delete(clientRequestId);
  }
}
