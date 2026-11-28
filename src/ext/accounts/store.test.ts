import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { AccountStore, acquireLock, atomicWriteFile, decryptJson, encryptJson } from "./store.js";

const dirs: string[] = [];
function tempRoot(): string {
  const d = mkdtempSync(join(tmpdir(), "gw-accounts-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const SEED = "test-seed-do-not-use-in-prod";

function store(root = tempRoot()) {
  return new AccountStore({ root, seed: SEED });
}

function mode(p: string): number {
  return statSync(p).mode & 0o777;
}

describe("credential crypto (reuses the fork's AES-GCM scheme)", () => {
  it("round-trips and rejects a wrong seed", async () => {
    const blob = await encryptJson({ accessToken: "secret-token" }, SEED);
    expect(blob).not.toContain("secret-token");
    expect(await decryptJson<{ accessToken: string }>(blob, SEED)).toEqual({ accessToken: "secret-token" });
    await expect(decryptJson(blob, "wrong-seed")).rejects.toThrow();
  });
});

describe("account store (F-15, T-11)", () => {
  it("creates accounts with random ids, stable device ids and an index without secrets", () => {
    const s = store();
    const a = s.create("work");
    const b = s.create("personal");
    expect(a.id).toMatch(/^[a-f0-9]{12}$/);
    expect(a.id).not.toBe(b.id);
    expect(a.deviceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(s.deviceId(a.id)).toBe(a.deviceId);
    expect(s.list().map((e) => e.label)).toEqual(["work", "personal"]);
    const index = readFileSync(join(s.root, "accounts.json"), "utf8");
    expect(index).not.toMatch(/token|secret|encrypted/i);
  });

  it("stores credentials atomically at 0600 and loads them back", async () => {
    const s = store();
    const a = s.create("x");
    await s.saveCredential(a.id, { accessToken: "tok", expiresAt: 123 });
    const file = join(s.root, "accounts", a.id, "credentials.json");
    expect(mode(file)).toBe(0o600);
    expect(mode(join(s.root, "accounts", a.id))).toBe(0o700);
    expect(await s.loadCredential(a.id)).toEqual({ accessToken: "tok", expiresAt: 123 });
  });

  it("returns null for a credential that does not decrypt (stale/corrupt)", async () => {
    const s = store();
    const a = s.create("x");
    writeFileSync(join(s.root, "accounts", a.id, "credentials.json"), JSON.stringify({ encrypted: "bm90LWEtYmxvYg==" }), { mode: 0o600 });
    expect(await s.loadCredential(a.id)).toBeNull();
  });

  it("leaves no temp files behind after a write", async () => {
    const s = store();
    const a = s.create("x");
    await s.saveCredential(a.id, { accessToken: "t1" });
    await s.saveCredential(a.id, { accessToken: "t2" });
    const names = readFileSync(join(s.root, "accounts", a.id, "credentials.json"), "utf8");
    expect(names).toContain("encrypted");
    const { readdirSync } = require("node:fs") as typeof import("node:fs");
    const entries = readdirSync(join(s.root, "accounts", a.id));
    expect(entries.filter((n) => n.includes(".tmp"))).toEqual([]);
  });

  it("survives a simulated crash between temp write and rename (no partial target)", () => {
    const root = tempRoot();
    const target = join(root, "f.json");
    atomicWriteFile(target, JSON.stringify({ v: 1 }));
    // Simulate a crashed writer that left a half-written temp file.
    writeFileSync(`${target}.tmp-999-deadbeef`, "{ half", { mode: 0o600 });
    // The target is still the last complete version.
    expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ v: 1 });
    // A new atomic write still succeeds and replaces the target.
    atomicWriteFile(target, JSON.stringify({ v: 2 }));
    expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ v: 2 });
  });

  it("acquires and releases an advisory lock; a stale lock is broken", () => {
    const root = tempRoot();
    const lock = join(root, "x.lock");
    const release = acquireLock(lock);
    expect(existsSync(lock)).toBe(true);
    release();
    expect(existsSync(lock)).toBe(false);

    writeFileSync(lock, "99999");
    // Make it look stale.
    const old = new Date(Date.now() - 60_000);
    require("node:fs").utimesSync(lock, old, old);
    const release2 = acquireLock(lock, 1000);
    expect(existsSync(lock)).toBe(true);
    release2();
  });

  it("migrates the fork's legacy single-store blob non-destructively", async () => {
    const root = tempRoot();
    const s = store(root);
    const legacyPath = join(root, "legacy-credentials.json");
    const legacyCred = { accessToken: "legacy-token", provider: "zai" };
    const blob = await encryptJson(legacyCred, SEED);
    writeFileSync(legacyPath, JSON.stringify({ encrypted: blob }), { mode: 0o600 });

    const imported = await s.importLegacy("imported", legacyPath, "11111111-1111-4111-8111-111111111111");
    expect(await s.loadCredential(imported.id)).toEqual(legacyCred);
    expect(s.deviceId(imported.id)).toBe("11111111-1111-4111-8111-111111111111");
    // The original file is untouched.
    expect(existsSync(legacyPath)).toBe(true);
  });

  it("refuses to migrate an undecryptable blob", async () => {
    const root = tempRoot();
    const s = store(root);
    const legacyPath = join(root, "legacy.json");
    writeFileSync(legacyPath, JSON.stringify({ encrypted: await encryptJson({ x: 1 }, "other-seed") }));
    await expect(s.importLegacy("bad", legacyPath)).rejects.toThrow();
    expect(s.list()).toEqual([]);
  });

  it("enables, disables, renames, solos and removes accounts", () => {
    const s = store();
    const a = s.create("a");
    const b = s.create("b");
    s.setEnabled(a.id, false);
    expect(s.get(a.id)!.enabled).toBe(false);
    s.rename(a.id, "renamed");
    expect(s.get(a.id)!.label).toBe("renamed");
    s.setSolo(b.id);
    expect(s.list().filter((x) => x.solo).map((x) => x.id)).toEqual([b.id]);
    s.setSolo(null);
    expect(s.list().some((x) => x.solo)).toBe(false);
    s.remove(b.id);
    expect(s.list().map((x) => x.id)).toEqual([a.id]);
    expect(existsSync(join(s.root, "accounts", b.id))).toBe(false);
  });

  it("rejects path traversal in an account id", () => {
    const s = store();
    expect(() => s.deviceId("../etc")).toThrow(/invalid id/);
  });

  it("tracks per-account state with no secrets", () => {
    const s = store();
    const a = s.create("a");
    const st = s.state(a.id);
    expect(st.state).toBe("active");
    s.saveState(a.id, { ...st, state: "cooling", reason: "429", retryAt: 999 });
    expect(s.state(a.id)).toMatchObject({ state: "cooling", reason: "429" });
    expect(readFileSync(join(s.root, "accounts", a.id, "state.json"), "utf8")).not.toMatch(/token|secret/i);
  });

  it("keeps file modes when rewriting an existing file", async () => {
    const s = store();
    const a = s.create("a");
    await s.saveCredential(a.id, { accessToken: "1" });
    const f = join(s.root, "accounts", a.id, "credentials.json");
    chmodSync(f, 0o644);
    await s.saveCredential(a.id, { accessToken: "2" });
    // A rewrite goes through temp (0600) + rename, so the target is 0600 again.
    expect(mode(f)).toBe(0o600);
  });
});
