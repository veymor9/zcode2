import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AccountStore, saveSessionFile, validAccountName } from "./store.js";
import { AccountPool } from "./pool.js";
import {
  parseQuotaBody,
  rankByCredit,
  isExhausted,
  scrapeCredits,
  QuotaRefresher,
  type CreditSnapshot,
  type TimerHandle,
} from "./credit.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function store(): AccountStore {
  const root = mkdtempSync(join(tmpdir(), "gw-credit-"));
  dirs.push(root);
  return new AccountStore({ root, seed: "s" });
}

describe("account names", () => {
  it("accepts lowercase/digits/underscore only and rejects the rest", () => {
    for (const ok of ["a", "acc1", "my_account", "x".repeat(64)]) expect(validAccountName(ok)).toBe(true);
    for (const bad of ["", "Acc", "acc-1", "acc.1", "acc 1", "acc/1", "x".repeat(65), "اکانت"]) {
      expect(validAccountName(bad)).toBe(false);
    }
  });

  it("create() rejects an invalid or duplicate name and stores the priority", () => {
    const s = store();
    expect(() => s.create("Bad-Name")).toThrow(/invalid name/);
    const a = s.create("first", { priority: 5 });
    expect(s.get(a.id)?.priority).toBe(5);
    expect(() => s.create("first")).toThrow(/already exists/);
  });
});

describe("sessions directory scan", () => {
  it("imports <name>.json files, skips existing names and bad files", async () => {
    const s = store();
    s.create("taken");
    const dir = mkdtempSync(join(tmpdir(), "gw-sessions-"));
    dirs.push(dir);
    writeFileSync(join(dir, "alpha.json"), JSON.stringify({ accessToken: "tok-alpha" }));
    await saveSessionFile(join(dir, "beta.json"), { accessToken: "tok-beta" }, "s");
    writeFileSync(join(dir, "taken.json"), JSON.stringify({ accessToken: "x" }));
    writeFileSync(join(dir, "Bad Name.json"), JSON.stringify({ accessToken: "x" }));
    writeFileSync(join(dir, "garbage.json"), "{not json");
    writeFileSync(join(dir, "notes.txt"), "ignored");

    const res = await s.importSessionsDir(dir);
    expect(res.imported.sort()).toEqual(["alpha", "beta"]);
    const reasons = Object.fromEntries(res.skipped.map((k) => [k.file, k.reason]));
    expect(reasons["taken.json"]).toMatch(/already exists/);
    expect(reasons["Bad Name.json"]).toMatch(/a-z, 0-9 and _/);
    expect(reasons["garbage.json"]).toMatch(/not valid JSON/);

    const alpha = s.list().find((a) => a.label === "alpha")!;
    expect((await s.loadCredential(alpha.id))?.accessToken).toBe("tok-alpha");
    const beta = s.list().find((a) => a.label === "beta")!;
    expect((await s.loadCredential(beta.id))?.accessToken).toBe("tok-beta");
  });

  it("saveCredential mirrors a non-secret session descriptor", async () => {
    const s = store();
    const a = s.create("one");
    await s.saveCredential(a.id, { accessToken: "secret-token" });
    const dir = join(s.root, "accounts", a.id);
    expect(readdirSync(dir)).toContain("session.json");
    const { readFileSync } = await import("node:fs");
    const text = readFileSync(join(dir, "session.json"), "utf8");
    expect(text).toContain('"name": "one"');
    expect(text).not.toContain("secret-token");
  });
});

describe("quota parsing", () => {
  it("parses TOKENS_LIMIT windows, remaining and usage ratio", () => {
    const snap = parseQuotaBody(
      {
        code: 0,
        data: {
          level: "max",
          limits: [
            { type: "TOKENS_LIMIT", number: 1_000_000, usage: 250_000, unit: "tokens", next_reset_time: 1_700_000_000 },
            { type: "TIME_LIMIT", number: 100, usage: 10 },
            { type: "EMPTY" },
          ],
        },
      },
      1_700_000_000_000,
    );
    expect(snap.level).toBe("max");
    expect(snap.windows.length).toBe(2);
    expect(snap.usedRatio).toBeCloseTo(0.25, 5);
    expect(snap.exhausted).toBe(false);
    expect(snap.windows[0]!.resetAt).toBe(1_700_000_000_000);
  });

  it("marks an account exhausted when a window is fully used", () => {
    const snap = parseQuotaBody({ data: { limits: [{ type: "TOKENS_LIMIT", number: 100, usage: 100 }] } }, 0);
    expect(snap.exhausted).toBe(true);
    expect(isExhausted(snap)).toBe(true);
  });

  it("flags a successful envelope with no quota windows as an error", () => {
    const snap = parseQuotaBody({ data: { limits: [] } }, 0);
    expect(snap.error).toMatch(/no quota windows/);
    expect(snap.exhausted).toBe(false);
  });

  it("treats a failed envelope as an error and never as exhausted", () => {
    const snap = parseQuotaBody({ code: 500, msg: "boom" }, 0);
    expect(snap.error).toBeDefined();
    expect(isExhausted(snap)).toBe(false);
  });
});

describe("credit ranking (§ priority)", () => {
  const c = (remaining?: number, usedRatio?: number): CreditSnapshot => ({
    at: 0,
    windows: [],
    exhausted: false,
    ...(remaining !== undefined ? { remaining } : {}),
    ...(usedRatio !== undefined ? { usedRatio } : {}),
  });

  it("prefers the account with the most remaining credit", () => {
    const items = [
      { id: "a", c: c(100), p: 9 },
      { id: "b", c: c(500), p: 0 },
    ];
    const ranked = rankByCredit(items, (i) => i.c, (i) => i.p);
    expect(ranked.map((i) => i.id)).toEqual(["b", "a"]);
  });

  it("falls back to priority when credit is unknown, and credit beats priority", () => {
    const items = [
      { id: "a", c: undefined, p: 1 },
      { id: "b", c: undefined, p: 7 },
      { id: "c", c: c(undefined, 0.1), p: 0 },
    ];
    const ranked = rankByCredit(items, (i) => i.c, (i) => i.p);
    expect(ranked.map((i) => i.id)).toEqual(["c", "b", "a"]);
  });
});

describe("exhaustion waitlist", () => {
  it("parks an exhausted account, keeps it out of rotation, and releases it", async () => {
    const s = store();
    const a = s.create("one");
    const b = s.create("two");
    await s.saveCredential(a.id, { accessToken: "t1" });
    await s.saveCredential(b.id, { accessToken: "t2" });
    const pool = new AccountPool({ store: s });

    pool.parkExhausted(a.id);
    expect(pool.isWaiting(a.id)).toBe(true);
    expect(pool.pickable().map((p) => p.identity.accountId)).toEqual([b.id]);
    expect(s.state(a.id).state).toBe("exhausted");

    // Credit recovering on a later scrape releases it automatically.
    pool.setCredit(a.id, { at: 0, windows: [], exhausted: false, remaining: 1000 });
    expect(pool.isWaiting(a.id)).toBe(false);
    expect(pool.pickable().length).toBe(2);

    // A human release works too.
    pool.parkExhausted(b.id);
    pool.releaseWaitlist(b.id);
    expect(pool.isWaiting(b.id)).toBe(false);
    expect(s.state(b.id).state).toBe("active");
  });
});

describe("quota refresher", () => {
  it("refreshes on the token threshold and serializes concurrent calls", async () => {
    let calls = 0;
    let resolveFirst: (() => void) | null = null;
    const r = new QuotaRefresher({
      refreshMs: 60_000,
      refreshAfterTokens: 1000,
      refreshAll: () => new Promise<void>((res) => { calls += 1; resolveFirst = res; }),
    });
    r.noteTokens(400);
    expect(calls).toBe(0);
    r.noteTokens(700);
    expect(calls).toBe(1);
    // Concurrent calls share the in-flight promise.
    void r.refresh();
    expect(calls).toBe(1);
    resolveFirst!();
    await new Promise((res) => setTimeout(res, 0));
  });

  it("runs on its timer and stops cleanly", async () => {
    let fired: (() => void) | null = null;
    let cleared = false;
    const handle: TimerHandle = { unref: () => {} };
    const r = new QuotaRefresher({
      refreshMs: 1000,
      refreshAfterTokens: 1e9,
      refreshAll: async () => {},
      setInterval: (fn) => { fired = fn; return handle; },
      clearInterval: (t) => { if (t === handle) cleared = true; },
    });
    r.start();
    expect(fired).not.toBeNull();
    r.stop();
    expect(cleared).toBe(true);
  });
});

describe("scrapeCredits auth (fork parity)", () => {
  it("sends the raw two-part credential, not a Bearer token", async () => {
    let sent: Record<string, string> = {};
    const snap = await scrapeCredits(
      { apiKey: "key-id", secret: "key-secret", provider: "zai" },
      {
        originFor: () => "https://api.z.ai",
        fetchJson: async (_url, headers) => {
          sent = headers;
          return { status: 200, body: { code: 0, data: { limits: [{ type: "TOKENS_LIMIT", number: 10, usage: 1 }] } } };
        },
      },
    );
    expect(sent["authorization"]).toBe("key-id.key-secret");
    expect(snap.error).toBeUndefined();
  });

  it("reports an http error instead of throwing", async () => {
    const snap = await scrapeCredits(
      { accessToken: "t" },
      { originFor: () => "https://api.z.ai", fetchJson: async () => ({ status: 401, body: null }) },
    );
    expect(snap.error).toBe("http 401");
  });
});

describe("per-account egress storage (G-07)", () => {
  it("stores, exposes and clears an account's own SOCKS5 URL", async () => {
    const s = store();
    const a = s.create("one");
    await s.saveCredential(a.id, { accessToken: "t" });
    const pool = new AccountPool({ store: s });
    expect(pool.get(a.id)!.socks5).toBeUndefined();
    s.setSocks5(a.id, "socks5h://192.168.7.7:905");
    expect(pool.get(a.id)!.socks5).toBe("socks5h://192.168.7.7:905");
    s.setSocks5(a.id, undefined);
    expect(pool.get(a.id)!.socks5).toBeUndefined();
  });

  it("persists priority changes", () => {
    const s = store();
    const a = s.create("two");
    s.setPriority(a.id, 9);
    expect(s.get(a.id)!.priority).toBe(9);
  });
});
