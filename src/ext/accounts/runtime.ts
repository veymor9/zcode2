/**
 * Account runtime: state machine and serialized token refresh (ADR-009).
 *
 * A state change only stops NEW dispatch; the scheduler (G6) asks
 * `eligible()` before assigning work. In-flight requests on an account that
 * turns cooling finish normally.
 */

import type { AccountState, AccountStateName, StoredCredential } from "./types.js";
import type { AccountStore } from "./store.js";

export interface AccountRuntimeOptions {
  id: string;
  store: AccountStore;
  now?: () => number;
  /** Circuit breaker: consecutive failures that open the account. Default 5. */
  unhealthyAfter?: number;
  /** Cooling backoff when no retry-after is known (ms): base × 2^attempt, capped. */
  coolingBaseMs?: number;
  coolingMaxMs?: number;
  /** Proactive refresh lead time (default 5 min). */
  refreshLeadMs?: number;
}

export interface Eligibility {
  eligible: boolean;
  /** Why not (reason code), when ineligible. */
  reason?: string;
  /** Earliest known recovery time, when known. */
  retryAt?: number;
}

export type RefreshFn = (credential: StoredCredential) => Promise<StoredCredential>;

export class AccountRuntime {
  readonly id: string;
  private readonly store: AccountStore;
  private readonly now: () => number;
  private readonly unhealthyAfter: number;
  private readonly coolingBaseMs: number;
  private readonly coolingMaxMs: number;
  private readonly refreshLeadMs: number;
  private state: AccountState;
  private credential: StoredCredential | null = null;
  private credentialLoaded = false;
  private refreshInFlight: Promise<StoredCredential> | null = null;
  private coolingAttempts = 0;

  constructor(opts: AccountRuntimeOptions) {
    this.id = opts.id;
    this.store = opts.store;
    this.now = opts.now ?? Date.now;
    this.unhealthyAfter = opts.unhealthyAfter ?? 5;
    this.coolingBaseMs = opts.coolingBaseMs ?? 1000;
    this.coolingMaxMs = opts.coolingMaxMs ?? 5 * 60_000;
    this.refreshLeadMs = opts.refreshLeadMs ?? 5 * 60_000;
    this.state = this.store.state(opts.id);
  }

  current(): AccountState {
    return { ...this.state };
  }

  /**
   * Re-read the persisted state after an out-of-band change (waitlist park or
   * release done through the store). The runtime otherwise caches state in
   * memory for the life of the process.
   */
  reloadState(): void {
    this.state = this.store.state(this.id);
    this.coolingAttempts = 0;
  }

  private persist(): void {
    this.store.saveState(this.id, this.state);
  }

  private transition(state: AccountStateName, reason: string, retryAt?: number): void {
    this.state = {
      ...this.state,
      state,
      reason,
      changedAt: this.now(),
      ...(retryAt !== undefined ? { retryAt } : { retryAt: undefined }),
    };
    this.persist();
  }

  /** True when the entry is enabled in the store (a disabled account takes no work). */
  private enabled(): boolean {
    return this.store.get(this.id)?.enabled !== false;
  }

  /**
   * Whether the account can take new work now. `cooling`/`exhausted` become
   * eligible again once `retryAt` has passed (the scheduler probes then).
   */
  eligible(): Eligibility {
    if (!this.enabled()) return { eligible: false, reason: "disabled" };
    const now = this.now();
    switch (this.state.state) {
      case "active":
        return { eligible: true };
      case "cooling":
      case "exhausted":
        if (this.state.retryAt !== undefined && now >= this.state.retryAt) return { eligible: true };
        return { eligible: false, reason: this.state.state, ...(this.state.retryAt !== undefined ? { retryAt: this.state.retryAt } : {}) };
      case "auth_failed":
        return { eligible: false, reason: "auth_failed" };
      case "unhealthy":
        if (this.state.retryAt !== undefined && now >= this.state.retryAt) return { eligible: true };
        return { eligible: false, reason: "unhealthy", ...(this.state.retryAt !== undefined ? { retryAt: this.state.retryAt } : {}) };
      case "disabled":
        return { eligible: false, reason: "disabled" };
    }
  }

  /** Record one completed request (for stats). */
  noteRequest(): void {
    this.state = { ...this.state, totalRequests: this.state.totalRequests + 1 };
    this.persist();
  }

  /** A successful request clears failure counters and returns to active. */
  noteSuccess(): void {
    this.coolingAttempts = 0;
    if (this.state.state !== "active" || this.state.failures !== 0 || this.state.retryAt !== undefined) {
      this.state = { ...this.state, failures: 0 };
      this.transition("active", "ok");
    }
  }

  /** 429 / 529 / overload: cooling until retry-after or exponential backoff. */
  noteCooling(reason: string, retryAfterMs?: number): void {
    const backoff = retryAfterMs ?? Math.min(this.coolingBaseMs * 2 ** this.coolingAttempts, this.coolingMaxMs);
    this.coolingAttempts += 1;
    this.transition("cooling", reason, this.now() + Math.max(0, backoff));
  }

  /** Quota/credit exhaustion: out until the reset time (if known). */
  noteExhausted(reason: string, resetAtMs?: number): void {
    this.transition("exhausted", reason, resetAtMs);
  }

  /** 401 after a refresh, or an account-level 403. */
  noteAuthFailed(reason: string): void {
    this.transition("auth_failed", reason);
  }

  /** A network/5xx failure; opens the circuit after `unhealthyAfter` in a row. */
  noteFailure(reason: string): void {
    const failures = this.state.failures + 1;
    if (failures >= this.unhealthyAfter) {
      this.state = { ...this.state, failures };
      this.transition("unhealthy", reason, this.now() + this.coolingMaxMs);
      return;
    }
    this.state = { ...this.state, failures };
    this.persist();
  }

  /** The PO re-enabled a disabled account (or reset auth_failed after re-login). */
  noteReenabled(): void {
    this.coolingAttempts = 0;
    this.transition("active", "reenabled");
  }

  /** Load the credential from the store once. */
  async getCredential(): Promise<StoredCredential> {
    if (!this.credentialLoaded) {
      this.credential = await this.store.loadCredential(this.id);
      this.credentialLoaded = true;
    }
    if (!this.credential) throw new Error(`account ${this.id}: no credential`);
    return this.credential;
  }

  /** Set a credential in memory and persist it immediately (before first use). */
  async setCredential(cred: StoredCredential): Promise<void> {
    // Persist BEFORE swapping in memory: a crash leaves the old or the new pair,
    // never a token that was used but not written (rotation safety, ADR-009).
    await this.store.saveCredential(this.id, cred);
    this.credential = cred;
    this.credentialLoaded = true;
  }

  /** True when the credential expires within the refresh lead time. */
  needsRefresh(): boolean {
    if (!this.credential?.expiresAt) return false;
    return this.now() >= this.credential.expiresAt - this.refreshLeadMs;
  }

  /**
   * Serialized refresh: concurrent callers share one refresh. On success the new
   * pair is persisted before being returned (rotation safety).
   */
  async refresh(fn: RefreshFn): Promise<StoredCredential> {
    if (this.refreshInFlight) return this.refreshInFlight;
    this.refreshInFlight = (async () => {
      const current = await this.getCredential();
      let next: StoredCredential;
      try {
        next = await fn(current);
      } catch (e) {
        this.noteAuthFailed("refresh_failed");
        throw e;
      }
      await this.setCredential(next);
      this.noteSuccess();
      return next;
    })();
    try {
      return await this.refreshInFlight;
    } finally {
      this.refreshInFlight = null;
    }
  }
}
