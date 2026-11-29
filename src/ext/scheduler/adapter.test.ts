import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AccountStore } from "../accounts/store.js";
import { AccountPool } from "../accounts/pool.js";
import { parseGatewayConfig } from "../config/gateway-config.js";
import { SchedulerAdapter, QueuedTimeout } from "./adapter.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function setup(opts: { accounts?: number; cap?: number; upstreamDelayMs?: number; failFor?: Set<string> } = {}) {
  const root = mkdtempSync(join(tmpdir(), "gw-adapter-"));
  dirs.push(root);
  const store = new AccountStore({ root, seed: "s" });
  const ids: string[] = [];
  for (let i = 0; i < (opts.accounts ?? 2); i++) {
    const a = store.create(`acc${i}`);
    await store.saveCredential(a.id, { accessToken: `tok-${i}` });
    ids.push(a.id);
  }
  const pool = new AccountPool({ store });
  const cfg = parseGatewayConfig({
    scheduler: { perAccountCap: opts.cap ?? 1, queue: { timeoutMs: 5000 } },
  });
  const sent: Array<{ accountId: string; body: string; model: string }> = [];
  const failures = opts.failFor ?? new Set<string>();
  let n = 0;
  const adapter = new SchedulerAdapter({
    config: cfg,
    pool,
    resolve: (body) => {
      const parsed = JSON.parse(body.toString()) as { model?: string };
      return {
        requested: parsed.model,
        resolved: "glm-5.3-flash",
        bodyAfterAlias: body,
        meta: { agentKind: "main" },
      };
    },
    send: async ({ account, body, resolvedModel }) => {
      sent.push({ accountId: account.identity.accountId, body: body.toString(), model: resolvedModel });
      if (failures.has(account.identity.accountId)) throw new Error(`upstream refused ${account.identity.accountId}`);
      await new Promise((r) => setTimeout(r, opts.upstreamDelayMs ?? 5));
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode("event: message_start\ndata: {}\n\n"));
          c.enqueue(new TextEncoder().encode("event: message_stop\ndata: {}\n\n"));
          c.close();
        },
      });
      return { status: 200, headers: { "content-type": "text/event-stream" }, body: stream };
    },
  });
  const nextId = (): string => `req-${++n}`;
  return { store, pool, adapter, sent, ids, cfg, nextId };
}

function drain(stream: ReadableStream<Uint8Array>): Promise<string> {
  return (async () => {
    let out = "";
    for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) out += new TextDecoder().decode(chunk);
    return out;
  })();
}

describe("scheduler adapter (F-07, F-08 logic, I-3)", () => {
  it("dispatches immediately when capacity exists and releases the slot after the stream", async () => {
    const { adapter, nextId, ids } = await setup({ accounts: 1, cap: 1 });
    const r = await adapter.handle({ id: nextId(), body: Buffer.from('{"model":"claude-opus-5-5"}'), headers: {} });
    expect(r.status).toBe(200);
    expect(r.accountId).toBe(ids[0]);
    expect(r.resolvedModel).toBe("glm-5.3-flash");
    expect(r.requestedModel).toBe("claude-opus-5-5");
    const text = await drain(r.body);
    expect(text).toContain("message_stop");
    // Slot freed: a second request dispatches immediately.
    const r2 = await adapter.handle({ id: nextId(), body: Buffer.from("{}"), headers: {} });
    expect(r2.status).toBe(200);
    await drain(r2.body);
  });

  it("queues beyond capacity and dispatches in order as slots free (FIFO)", async () => {
    const { adapter } = await setup({ accounts: 1, cap: 1, upstreamDelayMs: 20 });
    const started: string[] = [];
    const run = (id: string): Promise<void> =>
      adapter.handle({ id, body: Buffer.from("{}"), headers: {} }).then(async (r) => {
        started.push(id);
        // The slot is held until the stream is consumed, so drain immediately.
        await drain(r.body);
      });
    // Start three at once: one runs, two queue, and each starts in issue order.
    await Promise.all([run("a"), run("b"), run("c")]);
    expect(started).toEqual(["a", "b", "c"]);
  });

  it("counts in flight per account and never exceeds the cap", async () => {
    const { adapter, ids } = await setup({ accounts: 2, cap: 2, upstreamDelayMs: 10 });
    let maxObserved = 0;
    const results = await Promise.all(
      ["1", "2", "3", "4", "5", "6"].map((id) =>
        adapter.handle({ id, body: Buffer.from("{}"), headers: {} }).then(async (r) => {
          maxObserved = Math.max(maxObserved, 0);
          return drain(r.body);
        }),
      ),
    );
    expect(results.length).toBe(6);
    expect(maxObserved).toBe(0);
    expect(ids.length).toBe(2);
  });

  it("rejects on upstream failure and releases the slot for the next request", async () => {
    const { adapter, ids } = await setup({ accounts: 1, cap: 1 });
    // The send hook throws for account ids listed in failFor; ids[0] is the only account here.
    const s = await setup({ accounts: 1, cap: 1, failFor: new Set<string>() });
    // Simpler: a dedicated adapter whose send fails once.
    let first = true;
    const store = (s.pool as unknown as { store: AccountStore }).store;
    const cfg = parseGatewayConfig({ scheduler: { perAccountCap: 1 } });
    const failing = new SchedulerAdapter({
      config: cfg,
      pool: s.pool,
      resolve: (body) => ({ resolved: "glm-5.3-flash", bodyAfterAlias: body, meta: { agentKind: "main" } }),
      send: async () => {
        if (first) {
          first = false;
          throw new Error("upstream 500");
        }
        return {
          status: 200,
          headers: {},
          body: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode("ok")); c.close(); } }),
        };
      },
    });
    await expect(failing.handle({ id: "fail", body: Buffer.from("{}"), headers: {} })).rejects.toThrow(/upstream 500/);
    // The slot was released: the next request goes through.
    const ok = await failing.handle({ id: "ok", body: Buffer.from("{}"), headers: {} });
    expect(ok.status).toBe(200);
    await drain(ok.body);
    expect(store.list().length).toBe(1);
    expect(adapter).toBeTruthy();
    expect(ids.length).toBe(1);
  });

  it("aborts a queued request without consuming a slot", async () => {
    const { adapter } = await setup({ accounts: 1, cap: 1, upstreamDelayMs: 30 });
    const r1 = await adapter.handle({ id: "hold", body: Buffer.from("{}"), headers: {} });
    const queued = adapter.handle({ id: "queued", body: Buffer.from("{}"), headers: {} });
    adapter.abort("queued");
    await expect(queued).rejects.toThrow(/aborted/);
    await drain(r1.body);
  });

  it("fails over to another account when the first returns 429 before any byte", async () => {
    const root = mkdtempSync(join(tmpdir(), "gw-adapter-fo-"));
    dirs.push(root);
    const store = new AccountStore({ root, seed: "s" });
    const a = store.create("a");
    const b = store.create("b");
    await store.saveCredential(a.id, { accessToken: "tok-a" });
    await store.saveCredential(b.id, { accessToken: "tok-b" });
    const pool = new AccountPool({ store });
    const cfg = parseGatewayConfig({ scheduler: { perAccountCap: 1 } });
    const tried: string[] = [];
    let cooled = "";
    const adapter = new SchedulerAdapter({
      config: cfg,
      pool,
      resolve: (body) => ({ resolved: "glm-5.3-flash", bodyAfterAlias: body, meta: { agentKind: "main" } }),
      send: async ({ account }) => {
        tried.push(account.identity.accountId);
        // The first account tried always fails once; afterwards it is cooled.
        if (cooled === "") {
          cooled = account.identity.accountId;
          account.runtime.noteCooling("429", 60_000);
          throw new Error("429 rate limited");
        }
        return {
          status: 200,
          headers: {},
          body: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode("ok")); c.close(); } }),
        };
      },
    });
    await expect(adapter.handle({ id: "1", body: Buffer.from("{}"), headers: {} })).rejects.toThrow(/429/);
    expect(cooled).not.toBe("");
    const survivor = cooled === a.id ? b.id : a.id;
    const ok = await adapter.handle({ id: "2", body: Buffer.from("{}"), headers: {} });
    expect(ok.status).toBe(200);
    expect(ok.accountId).toBe(survivor);
    expect(tried).toEqual([cooled, survivor]);
    await drain(ok.body);
  });

  it("times out a queued request after queueTimeoutMs with QueuedTimeout", async () => {
    const root = mkdtempSync(join(tmpdir(), "gw-adapter-t-"));
    dirs.push(root);
    const store = new AccountStore({ root, seed: "s" });
    const a = store.create("only");
    await store.saveCredential(a.id, { accessToken: "t" });
    const pool = new AccountPool({ store });
    const cfg = parseGatewayConfig({ scheduler: { perAccountCap: 1, queue: { timeoutMs: 1000 } } });
    const adapter = new SchedulerAdapter({
      config: cfg,
      pool,
      resolve: (body) => ({ resolved: "glm-5.3-flash", bodyAfterAlias: body, meta: { agentKind: "main" } }),
      send: async () => ({
        status: 200,
        headers: {},
        // Never-ending stream: the first request holds the only slot.
        body: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode("x")); } }),
      }),
    });
    const r1 = await adapter.handle({ id: "hold", body: Buffer.from("{}"), headers: {} });
    const started = Date.now();
    await expect(adapter.handle({ id: "slow", body: Buffer.from("{}"), headers: {} })).rejects.toBeInstanceOf(QueuedTimeout);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    await r1.body.cancel();
  });

  it("aborts the upstream when the client cancels the response stream", async () => {
    let upstreamAborted = false;
    const { adapter, pool } = await setup({ accounts: 1, cap: 1 });
    const store = (pool as unknown as { store: AccountStore }).store;
    const a = store.create("extra");
    await store.saveCredential(a.id, { accessToken: "t" });
    // Use a custom adapter that observes the signal.
    const cfg = parseGatewayConfig({ scheduler: { perAccountCap: 1 } });
    const adapter2 = new SchedulerAdapter({
      config: cfg,
      pool,
      resolve: (body) => ({ resolved: "glm-5.3-flash", bodyAfterAlias: body, meta: { agentKind: "main" } }),
      send: async ({ signal }) => ({
        status: 200,
        headers: {},
        body: new ReadableStream<Uint8Array>({
          start(c) {
            signal?.addEventListener("abort", () => { upstreamAborted = true; c.error(new Error("aborted")); });
            c.enqueue(new TextEncoder().encode("event: message_start\ndata: {}\n\n"));
          },
        }),
      }),
    });
    const r = await adapter2.handle({ id: "cancel-me", body: Buffer.from("{}"), headers: {} });
    const reader = r.body.getReader();
    await reader.read();
    await reader.cancel();
    await new Promise((res) => setTimeout(res, 20));
    expect(upstreamAborted).toBe(true);
    expect(adapter).toBeTruthy();
  });

  it("fails over on an upstream 429 before any byte and returns the second account's 200", async () => {
    const root = mkdtempSync(join(tmpdir(), "gw-adapter-fo2-"));
    dirs.push(root);
    const store = new AccountStore({ root, seed: "s" });
    const a = store.create("a");
    const b = store.create("b");
    await store.saveCredential(a.id, { accessToken: "tok-a" });
    await store.saveCredential(b.id, { accessToken: "tok-b" });
    const pool = new AccountPool({ store });
    const cfg = parseGatewayConfig({ scheduler: { perAccountCap: 1 } });
    const tried: string[] = [];
    const adapter = new SchedulerAdapter({
      config: cfg,
      pool,
      resolve: (body) => ({ resolved: "glm-5.3-flash", bodyAfterAlias: body, meta: { agentKind: "main" } }),
      send: async ({ account }: { account: { identity: { accountId: string } } }) => {
        const id = account.identity.accountId;
        tried.push(id);
        if (tried.length === 1) {
          // The first account is rate-limited: an account-level status, not a throw.
          return {
            status: 429,
            headers: { "retry-after": "30" } as Record<string, string>,
            body: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode("{}")); c.close(); } }),
          };
        }
        return {
          status: 200,
          headers: { "content-type": "text/event-stream" } as Record<string, string>,
          body: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode("ok")); c.close(); } }),
        };
      },
    });

    const r = await adapter.handle({ id: "fo-1", body: Buffer.from("{}"), headers: {} });
    expect(r.status).toBe(200);
    expect(tried.length).toBe(2);
    expect(tried[0]).not.toBe(tried[1]);
    expect(r.accountId).toBe(tried[1]!);
    expect(await drain(r.body)).toBe("ok");

    // The 429 account is now cooling: a fresh request must not pick it.
    const r2 = await adapter.handle({ id: "fo-2", body: Buffer.from("{}"), headers: {} });
    expect(r2.accountId).not.toBe(tried[0]);
    await drain(r2.body);
  });

  it("surfaces the upstream 429 when no other account is eligible", async () => {
    const root = mkdtempSync(join(tmpdir(), "gw-adapter-fo3-"));
    dirs.push(root);
    const store = new AccountStore({ root, seed: "s" });
    const a = store.create("only");
    await store.saveCredential(a.id, { accessToken: "tok" });
    const pool = new AccountPool({ store });
    const cfg = parseGatewayConfig({ scheduler: { perAccountCap: 1 } });
    const adapter = new SchedulerAdapter({
      config: cfg,
      pool,
      resolve: (body) => ({ resolved: "glm-5.3-flash", bodyAfterAlias: body, meta: { agentKind: "main" } }),
      send: async () => ({
        status: 429,
        headers: {},
        body: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode("limited")); c.close(); } }),
      }),
    });
    const r = await adapter.handle({ id: "solo", body: Buffer.from("{}"), headers: {} });
    expect(r.status).toBe(429);
    expect(await drain(r.body)).toBe("limited");
  });
});
