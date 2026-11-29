import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startFromConfig } from "./gateway-cli.js";
import { startMockAnthropic, startMockSocks5 } from "../testing/harness.js";

const dirs: string[] = [];
const live: Array<{ close(): unknown }> = [];
afterEach(async () => {
  while (live.length) await live.pop()!.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function writeConfig(dir: string, proxyPort: number): string {
  const path = join(dir, "config.yaml");
  const lines = [
    "server: { port: 9001, host: \"127.0.0.1\" }",
    "provider: zai",
    "identity: { deviceMid: \"\" }",
    "gateway:",
    `  server: { port: 0, bind: ["127.0.0.1"] }`,
    `  access: { allowCidrs: ["127.0.0.1/32"] }`,
    `  egress: { socks5: "socks5://127.0.0.1:${proxyPort}" }`,
    `  accounts: { root: "${join(dir, "accounts")}" }`,
    `  models: { default: glm-5.3-flash, aliases: { "claude-opus-5-5": glm-5.3-flash } }`,
  ];
  writeFileSync(path, lines.join("\n") + "\n");
  return path;
}

describe("gateway-cli startFromConfig (G11 headless)", () => {
  it("loads config, creates the store, binds the listener and reports readiness", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gw-cli-"));
    dirs.push(dir);
    const upstream = await startMockAnthropic();
    const proxy = await startMockSocks5();
    live.push(upstream, proxy);
    // Pre-seed the account store so the app has a usable account.
    const { AccountStore } = await import("../accounts/store.js");
    const store = new AccountStore({ root: join(dir, "accounts"), seed: "s" });
    const a = store.create("acc");
    await store.saveCredential(a.id, { accessToken: "tok" });

    const cfgPath = writeConfig(dir, proxy.port);
    const readyFile = join(dir, "ready.txt");
    const app = await startFromConfig(cfgPath, { readyFile });
    live.push(app);
    const { readFileSync } = await import("node:fs");
    const addrs = readFileSync(readyFile, "utf8").trim();
    expect(addrs).toMatch(/127\.0\.0\.1:\d+/);
    await app.close();
  });

  it("refuses to start without a gateway section", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gw-cli-none-"));
    dirs.push(dir);
    const path = join(dir, "config.yaml");
    writeFileSync(path, "server: { port: 9001, host: \"127.0.0.1\" }\nprovider: zai\n");
    await expect(startFromConfig(path)).rejects.toThrow(/gateway/);
  });
});

describe("gateway accounts CLI", () => {
  async function capture(fn: () => Promise<void>): Promise<string> {
    const chunks: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => { chunks.push(a.join(" ")); };
    try {
      await fn();
    } finally {
      console.log = orig;
    }
    return chunks.join("\n");
  }

  it("adds an account, attaches a plain credential, toggles and removes it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gw-acct-"));
    dirs.push(dir);
    const cfgPath = writeConfig(dir, 1);
    const { runGatewayCli } = await import("./gateway-cli.js");

    const added = await capture(() => runGatewayCli(["accounts", "add", "second", "--no-login", cfgPath]));
    expect(added).toContain('created account "second"');
    const id = /id ([a-f0-9]{8,32})/.exec(added)?.[1];
    expect(id).toBeTruthy();

    // A plain credential file (what an operator copies after the fork's login).
    const cred = join(dir, "cred.json");
    writeFileSync(cred, JSON.stringify({ accessToken: "tok-second", provider: "zai" }));
    const imported = await capture(() => runGatewayCli(["accounts", "import", id!, cred, cfgPath]));
    expect(imported).toContain("credential attached");

    // It decrypts back with the same seed the store uses (no seed override here).
    const { AccountStore } = await import("../accounts/store.js");
    const store = new AccountStore({ root: join(dir, "accounts") });
    expect((await store.loadCredential(id!))?.accessToken).toBe("tok-second");

    const listed = await capture(() => runGatewayCli(["accounts", "list", cfgPath]));
    expect(listed).toContain(id!);
    expect(listed).toContain("enabled");

    await capture(() => runGatewayCli(["accounts", "disable", id!, cfgPath]));
    expect(new AccountStore({ root: join(dir, "accounts") }).get(id!)?.enabled).toBe(false);

    await capture(() => runGatewayCli(["accounts", "enable", id!, cfgPath]));
    expect(new AccountStore({ root: join(dir, "accounts") }).get(id!)?.enabled).toBe(true);

    await capture(() => runGatewayCli(["accounts", "remove", id!, cfgPath]));
    expect(new AccountStore({ root: join(dir, "accounts") }).get(id!)).toBeUndefined();
  });

  it("prints usage when no subcommand is given", async () => {
    const out = await capture(async () => {
      const { runGatewayCli } = await import("./gateway-cli.js");
      await runGatewayCli(["accounts"]);
    });
    expect(out).toContain("gateway accounts list");
  });
});

describe("command aliases and per-account egress", () => {
  it("`gateway login|auth|add <name>` reach the accounts CLI (--no-login)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gw-alias-"));
    dirs.push(dir);
    const cfgPath = writeConfig(dir, 1);
    const { runGatewayCli } = await import("./gateway-cli.js");
    const chunks: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => { chunks.push(a.join(" ")); };
    try {
      await runGatewayCli(["login", "alice", "--no-login", cfgPath]);
      await runGatewayCli(["add", "bob", "--no-login", cfgPath]);
      await runGatewayCli(["auth", "carol", "--no-login", cfgPath]);
    } finally {
      console.log = orig;
    }
    const out = chunks.join("\n");
    for (const n of ["alice", "bob", "carol"]) expect(out).toContain(`created account "${n}"`);
    const { AccountStore } = await import("../accounts/store.js");
    expect(new AccountStore({ root: join(dir, "accounts") }).list().map((a) => a.label).sort()).toEqual(["alice", "bob", "carol"]);
  });

  it("rejects an invalid --socks5 and stores a valid one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gw-socks-"));
    dirs.push(dir);
    const cfgPath = writeConfig(dir, 1);
    const { runGatewayCli } = await import("./gateway-cli.js");
    const orig = console.log;
    console.log = () => {};
    try {
      await runGatewayCli(["add", "dave", "--no-login", "--socks5", "socks5h://192.168.7.7:905", cfgPath]);
    } finally {
      console.log = orig;
    }
    const { AccountStore } = await import("../accounts/store.js");
    const store = new AccountStore({ root: join(dir, "accounts") });
    const dave = store.list().find((a) => a.label === "dave")!;
    expect(dave.socks5).toBe("socks5h://192.168.7.7:905");
    // The CLI is a process entry: an invalid egress exits non-zero. Assert it
    // in a subprocess so the runner is not killed by the CLI's process.exit.
    const { spawnSync } = await import("node:child_process");
    const res = spawnSync(
      process.execPath,
      ["run", join(import.meta.dir, "../../index.ts"), "gateway", "accounts", "add", "eve", "--no-login", "--socks5", "http://x:1", cfgPath],
      { encoding: "utf8", env: { ...process.env, ZCODE_PROXY_CREDENTIAL_SECRET: "s" }, timeout: 30_000 },
    );
    expect(res.status).not.toBe(0);
    expect(res.stderr + res.stdout).toMatch(/socks5/);
  });
});
