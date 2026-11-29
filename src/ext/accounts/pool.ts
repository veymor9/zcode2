/**
 * Account pool (G5): the set of runtimes the scheduler picks from, and the
 * header builder the forwarder uses. No balancing here — G6 owns `pick()`.
 */

import { AccountStore } from "./store.js";
import { AccountRuntime } from "./runtime.js";
import { buildAccountHeaders, type AccountIdentity } from "./identity.js";
import type { StoredCredential } from "./types.js";
import type { CreditSnapshot } from "./credit.js";
import type { ProxyIdentity } from "../../config/types.js";

export interface AccountPoolOptions {
  store: AccountStore;
  now?(): number;
  /**
   * The fork identity the upstream expects (app version, referer, X-Title,
   * per-account device mid). Without it the headers are incomplete and the
   * coding-plan gate answers 401.
   */
  proxyIdentity?: ProxyIdentity;
}

export interface PooledAccount {
  runtime: AccountRuntime;
  identity: AccountIdentity;
  /** Operator-facing account name (the store label). */
  label: string;
  enabled: boolean;
  /** Operator-set preference used when credit is unknown (higher wins). */
  priority: number;
  /** Latest credit snapshot, when the refresher has one. */
  credit?: CreditSnapshot;
  /** Per-account SOCKS5 egress URL, when configured on the account. */
  socks5?: string;
}

export class AccountPool {
  private readonly store: AccountStore;
  private readonly now: () => number;
  private readonly proxyIdentity: ProxyIdentity;
  private runtimes = new Map<string, AccountRuntime>();
  private credits = new Map<string, CreditSnapshot>();
  private waiting = new Set<string>();

  constructor(opts: AccountPoolOptions) {
    this.store = opts.store;
    this.now = opts.now ?? Date.now;
    this.proxyIdentity = opts.proxyIdentity ?? { appVersion: "4.0.0", sourceTitle: "zcode-proxy", refererOrigin: "https://zcode.z.ai" };
  }

  /** (Re)load the account list from the store, preserving existing runtimes. */
  refresh(): PooledAccount[] {
    const next = new Map<string, AccountRuntime>();
    const out: PooledAccount[] = [];
    for (const entry of this.store.list()) {
      let rt = this.runtimes.get(entry.id);
      if (!rt) {
        rt = new AccountRuntime({ id: entry.id, store: this.store, now: this.now });
      }
      next.set(entry.id, rt);
      const credit = this.credits.get(entry.id);
      out.push({
        runtime: rt,
        identity: { accountId: entry.id, deviceId: entry.deviceId },
        label: entry.label,
        enabled: entry.enabled,
        priority: entry.priority ?? 0,
        ...(entry.socks5 ? { socks5: entry.socks5 } : {}),
        ...(credit ? { credit } : {}),
      });
    }
    this.runtimes = next;
    return out;
  }

  /**
   * Eligible accounts in store order, optionally excluding ids. Accounts on
   * the exhaustion waitlist (see `parkExhausted`) are filtered out until a
   * human re-enables them or a later scrape shows credit again.
   */
  pickable(exclude: Set<string> = new Set()): PooledAccount[] {
    return this.refresh().filter(
      (a) =>
        a.enabled &&
        !exclude.has(a.identity.accountId) &&
        !this.waiting.has(a.identity.accountId) &&
        a.runtime.eligible().eligible,
    );
  }

  /** Record a fresh credit snapshot for an account. */
  setCredit(accountId: string, snapshot: CreditSnapshot): void {
    this.credits.set(accountId, snapshot);
    // Credit came back: leave the waitlist automatically.
    if (!snapshot.error && !snapshot.exhausted && this.waiting.delete(accountId)) {
      this.store.saveState(accountId, { ...this.store.state(accountId), state: "active", reason: "credit_recovered", changedAt: this.now(), failures: 0, retryAt: undefined });
      this.runtimes.get(accountId)?.reloadState();
    }
  }

  creditFor(accountId: string): CreditSnapshot | undefined {
    return this.credits.get(accountId);
  }

  /**
   * Park an account that ran out of credit. It leaves rotation until a human
   * re-enables it (`releaseWaitlist`) or a later scrape sees credit again.
   */
  parkExhausted(accountId: string, reason = "credit_exhausted"): void {
    this.waiting.add(accountId);
    this.store.saveState(accountId, {
      ...this.store.state(accountId),
      state: "exhausted",
      reason,
      changedAt: this.now(),
      retryAt: undefined,
    });
    this.runtimes.get(accountId)?.reloadState();
  }

  /** Human confirmation: put a parked account back into rotation. */
  releaseWaitlist(accountId: string): void {
    this.waiting.delete(accountId);
    this.store.saveState(accountId, { ...this.store.state(accountId), state: "active", reason: "human_released", changedAt: this.now(), failures: 0, retryAt: undefined });
    this.runtimes.get(accountId)?.reloadState();
  }

  isWaiting(accountId: string): boolean {
    return this.waiting.has(accountId);
  }

  get(id: string): PooledAccount | undefined {
    return this.refresh().find((a) => a.identity.accountId === id);
  }

  /** Headers for a request served by `account` (throws when no credential). */
  async headersFor(account: PooledAccount, resolvedModel: string): Promise<Record<string, string>> {
    const cred: StoredCredential = await account.runtime.getCredential();
    return buildAccountHeaders({
      credential: cred,
      identity: account.identity,
      resolvedModel,
      proxyIdentity: { ...this.proxyIdentity, ...(account.identity.deviceId ? { deviceMid: account.identity.deviceId } : {}) },
    });
  }

  /** Total requests across accounts (for readiness/stats). */
  totalRequests(): number {
    return this.refresh().reduce((n, a) => n + a.runtime.current().totalRequests, 0);
  }
}
