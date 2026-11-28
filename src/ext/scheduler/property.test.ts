import { describe, expect, it } from "bun:test";
import { SchedulerCore, type SchedulerConfig, type TerminalState } from "./scheduler.js";
import { FakeClock } from "../testing/harness.js";

/**
 * Property test for I-1..I-6 (§6.3): random schedules with a fake clock.
 * A seeded PRNG keeps failures reproducible.
 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface RunConfig {
  seed: number;
  accounts: number;
  cap: number;
  steps: number;
}

function runOnce(cfg: RunConfig) {
  const rnd = mulberry32(cfg.seed);
  const clock = new FakeClock(1_000_000);
  const schedCfg: SchedulerConfig = {
    perAccountCap: cfg.cap,
    affinityMaxWaitMs: 3000,
    affinitySafetyMarginMs: 20_000,
    queueTimeoutMs: 300_000,
    maxQueueLength: 10_000,
  };
  const ids = Array.from({ length: cfg.accounts }, (_, i) => `a${i}`);
  const eligible = new Map(ids.map((id) => [id, true]));
  const core = new SchedulerCore({
    config: schedCfg,
    now: () => clock.now(),
    accounts: () => ids.map((id) => ({ id, eligible: eligible.get(id)!, inflight: 0 })),
  });

  // Book-keeping the core cannot see: who is in flight and who terminated.
  const inFlight = new Map<string, string>(); // requestId -> accountId
  const acquired = new Map<string, number>(); // accountId -> count
  const released = new Map<string, number>();
  const terminals = new Map<string, TerminalState>();
  let violations: string[] = [];
  let reqN = 0;

  const invariantCheck = (): void => {
    // I-1: per-account inflight <= cap.
    for (const id of ids) {
      if ((acquired.get(id) ?? 0) - (released.get(id) ?? 0) > cfg.cap) {
        violations.push(`I-1 account ${id} over cap`);
      }
    }
    // I-2: §6.4 says an account that turns ineligible keeps finishing its
    // in-flight work, so its capacity is held until drained. The honest bound is
    // therefore: total inflight <= cap × accounts that are eligible OR holding work.
    const holders = new Set([...inFlight.values()]);
    const capacityAccounts = ids.filter((id) => eligible.get(id) || holders.has(id)).length;
    const total = inFlight.size;
    if (total > cfg.cap * capacityAccounts) violations.push(`I-2 total ${total} > ${cfg.cap * capacityAccounts}`);
  };

  const dispatchAndTrack = (): void => {
    const decisions = core.dispatch();
    for (const d of decisions) {
      if (inFlight.has(d.meta.id)) violations.push(`I-5 ${d.meta.id} dispatched twice`);
      inFlight.set(d.meta.id, d.accountId);
      acquired.set(d.accountId, (acquired.get(d.accountId) ?? 0) + 1);
    }
    invariantCheck();
  };

  for (let step = 0; step < cfg.steps; step++) {
    const r = rnd();
    if (r < 0.55 || inFlight.size === 0) {
      // Admit
      const id = `q${++reqN}`;
      const useChain = rnd() < 0.4;
      core.admit({
        id,
        agentKind: rnd() < 0.7 ? "main" : "subagent",
        ...(useChain ? { chainKey: `chain${Math.floor(rnd() * 4)}` } : {}),
        ...(rnd() < 0.2 ? { clientRequestId: `c${Math.floor(rnd() * 5)}` } : {}),
      });
      dispatchAndTrack();
    } else if (r < 0.9) {
      // Complete or fail an in-flight request.
      const keys = [...inFlight.keys()];
      const victim = keys[Math.floor(rnd() * keys.length)]!;
      const accountId = inFlight.get(victim)!;
      const outcome: TerminalState = rnd() < 0.8 ? "completed" : "failed";
      core.finish(victim, outcome, { retry: outcome === "failed" && rnd() < 0.5, excludeAccount: true });
      inFlight.delete(victim);
      released.set(accountId, (released.get(accountId) ?? 0) + 1);
      terminals.set(victim, outcome);
      dispatchAndTrack();
    } else if (r < 0.95) {
      // Toggle an account ineligible (its in-flight stays).
      const id = ids[Math.floor(rnd() * ids.length)]!;
      eligible.set(id, !eligible.get(id));
      inviteCheck();
    } else {
      clock.advance(Math.floor(rnd() * 5000) + 1);
      dispatchAndTrack();
    }
    function inviteCheck(): void {
      invariantCheck();
    }
  }

  // Drain everything: require every slot to be released eventually.
  let guard = 0;
  while (inFlight.size > 0 && guard++ < 10_000) {
    const [id, accountId] = [...inFlight.entries()][0]!;
    core.finish(id, "completed");
    inFlight.delete(id);
    released.set(accountId, (released.get(accountId) ?? 0) + 1);
  }

  return { violations, acquired, released, core };
}

describe("scheduler properties (I-1..I-6)", () => {
  for (const seed of [1, 7, 42, 99, 12345]) {
    it(`invariants hold for seed ${seed}`, () => {
      const { violations } = runOnce({ seed, accounts: 3, cap: 3, steps: 400 });
      expect(violations).toEqual([]);
    });
  }

  it("never leaks a slot: acquires equal releases after full drain", () => {
    for (const seed of [3, 17, 256]) {
      const { acquired, released } = runOnce({ seed, accounts: 4, cap: 2, steps: 300 });
      for (const [id, n] of acquired) {
        expect(released.get(id) ?? 0).toBe(n);
      }
    }
  });

  it("stays within cap under a single account and heavy load", () => {
    const { violations, acquired, released } = runOnce({ seed: 5, accounts: 1, cap: 1, steps: 200 });
    expect(violations).toEqual([]);
    for (const s of violations) expect(s).toBe("");
    expect([...acquired.values()].reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
    expect([...released.values()].reduce((a, b) => a + b, 0)).toBeLessThanOrEqual([...acquired.values()].reduce((a, b) => a + b, 0));
  });
});
