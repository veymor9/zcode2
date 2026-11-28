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
