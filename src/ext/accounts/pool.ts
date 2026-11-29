/**
 * Account pool (G5): the set of runtimes the scheduler picks from, and the
 * header builder the forwarder uses. No balancing here — G6 owns `pick()`.
 */

import { AccountStore } from "./store.js";
import { AccountRuntime } from "./runtime.js";
import { buildAccountHeaders, type AccountIdentity } from "./identity.js";
import type { StoredCredential } from "./types.js";

export interface AccountPoolOptions {
  store: AccountStore;
  now?(): number;
}

export interface PooledAccount {
  runtime: AccountRuntime;
  identity: AccountIdentity;
  enabled: boolean;
}

export class AccountPool {
  private readonly store: AccountStore;
  private readonly now: () => number;
  private runtimes = new Map<string, AccountRuntime>();

  constructor(opts: AccountPoolOptions) {
    this.store = opts.store;
    this.now = opts.now ?? Date.now;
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
      out.push({
        runtime: rt,
        identity: { accountId: entry.id, deviceId: entry.deviceId },
        enabled: entry.enabled,
      });
    }
    this.runtimes = next;
    return out;
  }

  /** Order-honouring pick over eligible accounts, optionally excluding ids. */
  pickable(exclude: Set<string> = new Set()): PooledAccount[] {
    return this.refresh().filter((a) => a.enabled && !exclude.has(a.identity.accountId) && a.runtime.eligible().eligible);
  }

  get(id: string): PooledAccount | undefined {
    return this.refresh().find((a) => a.identity.accountId === id);
  }

  /** Headers for a request served by `account` (throws when no credential). */
  async headersFor(account: PooledAccount, resolvedModel: string): Promise<Record<string, string>> {
    const cred: StoredCredential = await account.runtime.getCredential();
    return buildAccountHeaders(cred, account.identity, resolvedModel);
  }

  /** Total requests across accounts (for readiness/stats). */
  totalRequests(): number {
    return this.refresh().reduce((n, a) => n + a.runtime.current().totalRequests, 0);
  }
}
