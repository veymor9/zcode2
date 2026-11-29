import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AccountStore } from "./store.js";
import { AccountRuntime } from "./runtime.js";
import { FakeClock } from "../testing/harness.js";

const dirs: string[] = [];
function tempRoot(): string {
  const d = mkdtempSync(join(tmpdir(), "gw-runtime-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function setup(opts: { unhealthyAfter?: number; seed?: number } = {}) {
  const clock = new FakeClock(1_000_000);
  const store = new AccountStore({ root: tempRoot(), seed: "s", now: () => clock.now() });
  const created = store.create("acc");
  const rt = new AccountRuntime({
    id: created.id,
    store,
    now: () => clock.now(),
    ...(opts.unhealthyAfter !== undefined ? { unhealthyAfter: opts.unhealthyAfter } : {}),
  });
  return { clock, store, rt, id: created.id };
}

describe("account state machine (ADR-009, T-11)", () => {
  it("starts active and eligible", () => {
    const { rt } = setup();
    expect(rt.current().state).toBe("active");
    expect(rt.eligible()).toEqual({ eligible: true });
  });

  it("cooling honours retry-after and returns to eligible after it", () => {
    const { rt, clock } = setup();
    rt.noteCooling("429", 5000);
    expect(rt.eligible()).toEqual({ eligible: false, reason: "cooling", retryAt: clock.now() + 5000 });
    clock.advance(4999);
    expect(rt.eligible().eligible).toBe(false);
    clock.advance(1);
    expect(rt.eligible().eligible).toBe(true);
  });

  it("cooling without retry-after uses capped exponential backoff", () => {
    const { rt, clock } = setup();
    rt.noteCooling("529");
    const first = rt.current().retryAt! - clock.now();
    clock.advance(60_000); // the cooldown passes but no success is recorded
    rt.noteCooling("529");
    const second = rt.current().retryAt! - clock.now();
    expect(second).toBeGreaterThan(first);
  });

  it("exhausted stays out until the reset time", () => {
    const { rt, clock } = setup();
    rt.noteExhausted("quota", clock.now() + 60_000);
    expect(rt.eligible().eligible).toBe(false);
    clock.advance(60_000);
    expect(rt.eligible().eligible).toBe(true);
  });

  it("auth_failed never becomes eligible until re-enabled", () => {
    const { rt } = setup();
    rt.noteAuthFailed("401_after_refresh");
    expect(rt.eligible()).toEqual({ eligible: false, reason: "auth_failed" });
    rt.noteReenabled();
    expect(rt.eligible().eligible).toBe(true);
  });

  it("opens unhealthy after K consecutive failures and half-opens after cooldown", () => {
    const { rt, clock } = setup({ unhealthyAfter: 3 });
    rt.noteFailure("net");
    rt.noteFailure("net");
    expect(rt.current().state).toBe("active");
    rt.noteFailure("net");
    expect(rt.current().state).toBe("unhealthy");
    expect(rt.eligible().eligible).toBe(false);
    clock.advance(5 * 60_000);
    expect(rt.eligible().eligible).toBe(true);
  });

  it("a success resets failures and returns to active", () => {
    const { rt } = setup({ unhealthyAfter: 2 });
    rt.noteFailure("net");
    rt.noteSuccess();
    expect(rt.current().failures).toBe(0);
    expect(rt.current().state).toBe("active");
  });

  it("a disabled store entry is ineligible regardless of state", () => {
    const { rt, store, id } = setup();
    store.setEnabled(id, false);
    expect(rt.eligible()).toEqual({ eligible: false, reason: "disabled" });
  });

  it("persists state across instances (restart)", () => {
    const { rt, store, id } = setup();
    rt.noteCooling("429", 10_000);
    const rt2 = new AccountRuntime({ id, store, now: () => 1_000_000 });
    expect(rt2.current().state).toBe("cooling");
  });
});

describe("credential + refresh (rotation safety)", () => {
  it("persists a credential before it is used", async () => {
    const { rt, store, id } = setup();
    await rt.setCredential({ accessToken: "tok1" });
    // A fresh runtime (as after a crash) sees the persisted credential.
    const rt2 = new AccountRuntime({ id, store });
    expect((await rt2.getCredential()).accessToken).toBe("tok1");
  });

  it("serializes concurrent refreshes into one call", async () => {
    const { rt } = setup();
    await rt.setCredential({ accessToken: "old", refreshToken: "r" });
    let calls = 0;
    const fn = async (): Promise<{ accessToken: string }> => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 10));
      return { accessToken: "new" };
    };
    const [a, b, c] = await Promise.all([rt.refresh(fn), rt.refresh(fn), rt.refresh(fn)]);
    expect(calls).toBe(1);
    expect(a.accessToken).toBe("new");
    expect(b.accessToken).toBe("new");
    expect(c.accessToken).toBe("new");
  });

  it("marks auth_failed when the refresh function throws", async () => {
    const { rt } = setup();
    await rt.setCredential({ accessToken: "old" });
    await expect(rt.refresh(async () => { throw new Error("refresh 400"); })).rejects.toThrow("refresh 400");
    expect(rt.current().state).toBe("auth_failed");
  });

  it("needsRefresh reflects the 5-minute lead time", async () => {
    const { rt, clock } = setup();
    await rt.setCredential({ accessToken: "x", expiresAt: clock.now() + 10 * 60_000 });
    expect(rt.needsRefresh()).toBe(false);
    clock.advance(5 * 60_000);
    expect(rt.needsRefresh()).toBe(true);
    await rt.setCredential({ accessToken: "y" });
    expect(rt.needsRefresh()).toBe(false);
  });
});
