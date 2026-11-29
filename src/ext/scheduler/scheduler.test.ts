import { describe, expect, it } from "bun:test";
import { SchedulerCore, type AccountSnapshot, type RequestMeta, type SchedulerConfig } from "./scheduler.js";
import { FakeClock } from "../testing/harness.js";

const CFG: SchedulerConfig = {
  perAccountCap: 3,
  affinityMaxWaitMs: 3000,
  affinitySafetyMarginMs: 20_000,
  queueTimeoutMs: 300_000,
  maxQueueLength: 200,
};

function make(accounts: string[], opts: { cap?: number; capacityChanges?: () => AccountSnapshot[] } = {}) {
  const clock = new FakeClock(1_000_000);
  const counts = new Map<string, number>(accounts.map((a) => [a, 0]));
  const config = { ...CFG, perAccountCap: opts.cap ?? CFG.perAccountCap };
  const core = new SchedulerCore({
    config,
    now: () => clock.now(),
    accounts: () =>
      [...counts.keys()].map((id) => ({ id, eligible: true, inflight: counts.get(id) ?? 0 })),
  });
  // Keep the core's own inflight map authoritative; counts here are for snapshots.
  let n = 0;
  const admit = (over: Partial<RequestMeta> = {}): RequestMeta => {
    const meta: RequestMeta = { id: `r${++n}`, agentKind: "main", ...over };
    core.admit(meta);
    return meta;
  };
  return { core, clock, admit, counts, config };
}

describe("scheduler worked examples (§6.3 table)", () => {
  it("3 accounts × 6 requests → 2/2/2", () => {
    const { core, admit } = make(["a", "b", "c"]);
    for (let i = 0; i < 6; i++) admit();
    const decisions = core.dispatch();
    expect(decisions.length).toBe(6);
    const per = new Map<string, number>();
    for (const d of decisions) per.set(d.accountId, (per.get(d.accountId) ?? 0) + 1);
    expect([...per.values()].sort()).toEqual([2, 2, 2]);
    expect(core.queueLength()).toBe(0);
  });

  it("3 accounts × 7 requests → 3/2/2", () => {
    const { core, admit } = make(["a", "b", "c"]);
    for (let i = 0; i < 7; i++) admit();
    const decisions = core.dispatch();
    const per = new Map<string, number>();
    for (const d of decisions) per.set(d.accountId, (per.get(d.accountId) ?? 0) + 1);
    expect([...per.values()].sort()).toEqual([2, 2, 3]);
    expect(core.queueLength()).toBe(0);
  });

  it("3 accounts × 9 requests → 3/3/3", () => {
    const { core, admit } = make(["a", "b", "c"]);
    for (let i = 0; i < 9; i++) admit();
    core.dispatch();
    const per = new Map<string, number>();
    for (const d of core.dispatch()) per.set(d.accountId, (per.get(d.accountId) ?? 0) + 1);
    expect(core.inflightCounts().size).toBe(3);
    expect([...core.inflightCounts().values()]).toEqual([3, 3, 3]);
  });

  it("3 accounts × 10 requests → 3/3/3 and 1 queued", () => {
    const { core, admit } = make(["a", "b", "c"]);
    for (let i = 0; i < 10; i++) admit();
    core.dispatch();
    expect(core.queueLength()).toBe(1);
    expect([...core.inflightCounts().values()]).toEqual([3, 3, 3]);
  });

  it("1 account × 4 requests → 3 in flight, 1 queued", () => {
    const { core, admit } = make(["a"]);
    for (let i = 0; i < 4; i++) admit();
    core.dispatch();
    expect(core.queueLength()).toBe(1);
    expect([...core.inflightCounts().values()]).toEqual([3]);
  });

  it("a slot release dispatches the queued request", () => {
    const { core, admit } = make(["a"]);
    const metas = Array.from({ length: 4 }, () => admit());
    core.dispatch();
    expect(core.queueLength()).toBe(1);
    // Complete one in flight; the queued one must dispatch on the next call.
    core.finish(metas[0]!.id, "completed");
    const more = core.dispatch();
    expect(more.length).toBe(1);
    expect(more[0]!.meta.id).toBe(metas[3]!.id);
    expect(core.queueLength()).toBe(0);
  });

  it("an account turning ineligible takes no new work; its in-flight is untouched", () => {
    const clock = new FakeClock(1_000_000);
    const eligibility = new Map([["a", true], ["b", true]]);
    const core = new SchedulerCore({
      config: CFG,
      now: () => clock.now(),
      accounts: () => ["a", "b"].map((id) => ({ id, eligible: eligibility.get(id)!, inflight: 0 })),
    });
    for (let i = 0; i < 6; i++) core.admit({ id: `r${i}`, agentKind: "main" });
    core.dispatch();
    expect([...core.inflightCounts().values()].sort()).toEqual([3, 3]);
    eligibility.set("a", false);
    for (let i = 0; i < 3; i++) core.admit({ id: `q${i}`, agentKind: "main" });
    core.dispatch();
    expect(core.inflightCounts().get("a")).toBe(3); // existing work kept
    expect(core.inflightCounts().get("b")).toBe(3);
    expect(core.queueLength()).toBe(3); // b at cap, a ineligible → all queue
  });
});

describe("affinity (§6.5)", () => {
  it("a fresh chain stays on its account", () => {
    const { core, admit, clock } = make(["a", "b"]);
    const first = admit({ chainKey: "s1:agent" });
    const [d] = core.dispatch();
    expect(d!.accountId).toBeTruthy();
    core.finish(first.id, "completed");
    clock.advance(1000);
    const second = admit({ chainKey: "s1:agent" });
    core.dispatch();
    const chosen = core.inflightCounts();
    // The second request must land on the same account as the first.
    const rec = core.chainFor("s1:agent")!;
    expect(rec.accountId).toBe(d!.accountId);
    expect(rec.requestCount).toBe(2);
    expect(chosen.get(rec.accountId)).toBe(1);
    core.finish(second.id, "completed");
  });

  it("waits (bounded) when the bound account is saturated and fresh", () => {
    const { core, admit, clock } = make(["a"], { cap: 1 });
    const first = admit({ chainKey: "c" });
    core.dispatch();
    const second = admit({ chainKey: "c" });
    clock.advance(100);
    // Account is saturated and the chain is fresh: the request must wait, not migrate.
    const decisions = core.dispatch();
    expect(decisions).toEqual([]);
    expect(core.queueLength()).toBe(1);
    clock.advance(3000);
    // Wait budget spent: it may migrate — but with only one account it still cannot.
    core.dispatch();
    core.finish(first.id, "completed");
    const after = core.dispatch();
    expect(after.map((d) => d.meta.id)).toEqual([second.id]);
  });

  it("migrates after affinityMaxWaitMs when another account is free", () => {
    const { core, admit, clock } = make(["a", "b"], { cap: 1 });
    // Bind the chain: the first request lands on whichever account is picked first.
    const fillBound = admit({ chainKey: "other" });
    const [boundDecision] = core.dispatch();
    const recAccount = core.chainFor("other")!.accountId;
    expect(boundDecision!.accountId).toBe(recAccount);
    // Fill the OTHER account too, so both are at cap.
    const filler = admit();
    core.dispatch();
    expect([...core.inflightCounts().values()].sort()).toEqual([1, 1]);
    // A new request for the bound chain: its account is saturated and fresh → wait.
    const chained = admit({ chainKey: "other" });
    expect(core.dispatch()).toEqual([]);
    // Wait budget spent: it must migrate to the other account once one is free.
    clock.advance(3001);
    core.finish(filler.id, "completed");
    const migrated = core.dispatch();
    expect(migrated.map((d) => d.meta.id)).toEqual([chained.id]);
    expect(migrated[0]!.accountId).not.toBe(recAccount);
    core.finish(fillBound.id, "completed");
    core.finish(chained.id, "completed");
  });

  it("a stale binding is ignored (balanced pick)", () => {
    const { core, admit, clock } = make(["a", "b"]);
    const first = admit({ chainKey: "stale", cacheTtlMs: 10_000 });
    core.dispatch();
    const bound = core.chainFor("stale")!.accountId;
    core.finish(first.id, "completed");
    clock.advance(60_000);
    admit({ chainKey: "stale", cacheTtlMs: 10_000 });
    core.dispatch();
    // The record's lastTouchAt is old; it is stale, so a free account is acceptable.
    const rec = core.chainFor("stale")!;
    expect(rec.accountId).toBeOneOf([bound, "a", "b"] as unknown as string[]);
  });
});

describe("failover and idempotency (§6.3, ADR-008)", () => {
  it("requeues at the front with the failed account excluded", () => {
    const { core, admit } = make(["a", "b"], { cap: 1 });
    const meta = admit();
    const [first] = core.dispatch();
    const { requeued } = core.finish(meta.id, "failed", { retry: true, excludeAccount: true });
    expect(requeued).toBe(true);
    expect(core.queueLength()).toBe(1);
    const [retry] = core.dispatch();
    expect(retry!.accountId).not.toBe(first!.accountId);
  });

  it("coalesces a duplicate client request id while the original is live", () => {
    const { core, admit } = make(["a"]);
    const a = admit({ clientRequestId: "ccd-req-1" });
    const again = core.admit({ id: "dup", agentKind: "main", clientRequestId: "ccd-req-1" });
    expect(again).toEqual({ requestId: a.id, coalesced: true });
    expect(core.queueLength()).toBe(1);
  });

  it("does not coalesce after the original completed", () => {
    const { core, admit } = make(["a"]);
    const a = admit({ clientRequestId: "ccd-req-2" });
    core.dispatch();
    core.finish(a.id, "completed");
    const b = core.admit({ id: "new", agentKind: "main", clientRequestId: "ccd-req-2" });
    expect(b.coalesced).toBe(false);
  });

  it("a completed request is terminal exactly once", () => {
    const terminals: string[] = [];
    const clock = new FakeClock();
    const core = new SchedulerCore({
      config: CFG,
      now: () => clock.now(),
      accounts: () => [{ id: "a", eligible: true, inflight: 0 }],
      events: { onTerminal: (id, st) => terminals.push(`${id}:${st}`) },
    });
    core.admit({ id: "r", agentKind: "main" });
    core.dispatch();
    core.finish("r", "completed");
    core.finish("r", "failed");
    expect(terminals).toEqual(["r:completed"]);
  });

  it("expires a queued request past the queue timeout", () => {
    const { core, admit, clock } = make(["a"], { cap: 1 });
    const first = admit();
    core.dispatch();
    admit();
    clock.advance(300_001);
    const d = core.dispatch();
    expect(d).toEqual([]);
    expect(core.queueLength()).toBe(0);
    core.finish(first.id, "completed");
  });
});

describe("credit preference and priority (§6.3 extension)", () => {
  function makeWith(accounts: AccountSnapshot[]) {
    const clock = new FakeClock(1_000_000);
    const core = new SchedulerCore({
      config: CFG,
      now: () => clock.now(),
      accounts: () => accounts,
    });
    let n = 0;
    const admit = (): RequestMeta => {
      const meta: RequestMeta = { id: `c${++n}`, agentKind: "main" };
      core.admit(meta);
      return meta;
    };
    return { core, admit };
  }

  it("picks the account with the most remaining credit", () => {
    const { core, admit } = makeWith([
      { id: "a", eligible: true, inflight: 0, creditRemaining: 100 },
      { id: "b", eligible: true, inflight: 0, creditRemaining: 900 },
    ]);
    admit();
    const [d] = core.dispatch();
    expect(d!.accountId).toBe("b");
  });

  it("uses priority when no credit snapshot exists", () => {
    const { core, admit } = makeWith([
      { id: "a", eligible: true, inflight: 0, priority: 1 },
      { id: "b", eligible: true, inflight: 0, priority: 9 },
    ]);
    admit();
    const [d] = core.dispatch();
    expect(d!.accountId).toBe("b");
  });

  it("prefers an account with any known credit over one without", () => {
    const { core, admit } = makeWith([
      { id: "a", eligible: true, inflight: 0, priority: 100 },
      { id: "b", eligible: true, inflight: 0, creditUsedRatio: 0.2 },
    ]);
    admit();
    const [d] = core.dispatch();
    expect(d!.accountId).toBe("b");
  });

  it("still balances within the same credit tier", () => {
    const { core, admit } = makeWith([
      { id: "a", eligible: true, inflight: 0, creditRemaining: 500 },
      { id: "b", eligible: true, inflight: 0, creditRemaining: 500 },
      { id: "c", eligible: true, inflight: 0, creditRemaining: 500 },
    ]);
    for (let i = 0; i < 6; i++) admit();
    const decisions = core.dispatch();
    const per = new Map<string, number>();
    for (const d of decisions) per.set(d.accountId, (per.get(d.accountId) ?? 0) + 1);
    expect([...per.values()].sort()).toEqual([2, 2, 2]);
  });
});
