import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AccountStore } from "./store.js";
import { AccountPool } from "./pool.js";

const dirs: string[] = [];
function tempRoot(): string {
  const d = mkdtempSync(join(tmpdir(), "gw-pool-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("account pool (F-16 backend)", () => {
  it("lists accounts with their identities and preserves runtimes across refreshes", () => {
    const store = new AccountStore({ root: tempRoot(), seed: "s" });
    const a = store.create("a");
    const b = store.create("b");
    const pool = new AccountPool({ store });
    const first = pool.refresh();
    expect(first.map((x) => x.identity.accountId)).toEqual([a.id, b.id]);
    expect(first[0]!.identity.deviceId).toBe(a.deviceId);
    const rtBefore = first[0]!.runtime;
    const second = pool.refresh();
    expect(second[0]!.runtime).toBe(rtBefore);
  });

  it("excludes disabled, cooling and excluded accounts from pickable", () => {
    const store = new AccountStore({ root: tempRoot(), seed: "s" });
    const a = store.create("a");
    store.create("b");
    const c = store.create("c");
    const pool = new AccountPool({ store });
    const all = pool.refresh();
    all[1]!.runtime.noteCooling("429", 60_000);
    store.setEnabled(c.id, false);
    const pickable = pool.pickable(new Set([a.id]));
    expect(pickable).toEqual([]);
  });

  it("builds headers from the account's stored credential", async () => {
    const store = new AccountStore({ root: tempRoot(), seed: "s" });
    const a = store.create("a");
    await store.saveCredential(a.id, { accessToken: "tok-a" });
    const pool = new AccountPool({ store });
    const acc = pool.pickable()[0]!;
    const headers = await pool.headersFor(acc, "glm-5.3-flash");
    expect(headers["x-api-key"]).toBe("tok-a");
    expect(headers["X-Device-Mid"]).toBe(a.deviceId);
  });

  it("throws for an account with no credential", async () => {
    const store = new AccountStore({ root: tempRoot(), seed: "s" });
    store.create("a");
    const pool = new AccountPool({ store });
    const acc = pool.pickable()[0]!;
    await expect(pool.headersFor(acc, "m")).rejects.toThrow(/no credential/);
  });
});
