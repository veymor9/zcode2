/**
 * `zcode-proxy gateway [config.yaml]` — headless gateway entry (§4 "headless").
 *
 * Reads the same config file as `serve`, requires the `gateway:` section, loads
 * the account store, starts the gateway listener and prints the bound
 * addresses. No TUI, no stdin. This is what the systemd unit runs.
 */

import { loadConfig } from "../../config/loader.js";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseGatewayConfig } from "../config/gateway-config.js";
import { AccountStore } from "../accounts/store.js";
import { AccountPool } from "../accounts/pool.js";
import { startGatewayApp } from "../gateway/app.js";
import { getProvider } from "../../provider/providers.js";

export interface GatewayCliResult {
  close(): Promise<void>;
}

/**
 * Boot the gateway from a config path. Exposed for tests; `runGatewayCli` is
 * the process-level wrapper.
 */
export async function startFromConfig(configPath: string, opts: { readyFile?: string } = {}): Promise<GatewayCliResult> {
  const cfg = loadConfig(configPath);
  // The gateway section lives beside the fork's config; load the raw YAML node.
  const raw = await readGatewaySection(configPath);
  const gw = parseGatewayConfig(raw);
  if (!gw.enabled) {
    throw new Error(`no enabled gateway: section in ${configPath} (see config.example.gateway.yaml)`);
  }
  const root = gw.accounts.root.startsWith("~")
    ? join(homedir(), gw.accounts.root.slice(1))
    : gw.accounts.root;
  const store = new AccountStore({ root });
  if (store.list().length === 0) {
    // Import the fork's single-account store non-destructively if present.
    const legacy = join(homedir(), ".zcode-proxy", "credentials.json");
    if (existsSync(legacy)) {
      await store.importLegacy("imported", legacy, cfg.identity.deviceMid || undefined);
      console.log(`[gateway] imported the existing single-account store as account 1`);
    }
  }
  const pool = new AccountPool({ store });
  const provider = getProvider(cfg.provider);
  const app = await startGatewayApp({
    config: gw,
    pool,
    upstreamBaseUrl: provider.anthropicBaseURL,
    statusToken: gw.access.tokens[0] ?? process.env.ZCODE_GATEWAY_TOKEN,
    ready: () => {
      const eligible = pool.refresh().filter((a) => a.enabled && a.runtime.eligible().eligible).length;
      return { ready: eligible > 0, detail: `${eligible} eligible account(s)` };
    },
  });
  console.log(`[gateway] listening on ${app.listener.addresses.join(", ")} (tls ${gw.tls ? "on" : "off"})`);
  if (opts.readyFile) {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(opts.readyFile, app.listener.addresses.join("\n"), "utf8");
  }
  if (!opts.readyFile) {
    // Only the real process wires signals; tests use the direct closer (below).
    const shutdown = async (): Promise<void> => {
      await app.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  }
  return { close: () => app.close() };
}

async function readGatewaySection(configPath: string): Promise<unknown> {
  const { readFileSync } = await import("node:fs");
  const { parse } = await import("yaml");
  const doc = parse(readFileSync(configPath, "utf8")) as Record<string, unknown> | null;
  return doc?.["gateway"];
}

export async function runGatewayCli(args: string[]): Promise<void> {
  const configPath = args.find((a) => !a.startsWith("--")) ?? process.env.ZCODE_PROXY_CONFIG ?? "config.yaml";
  try {
    await startFromConfig(configPath);
  } catch (err) {
    process.stderr.write(`zcode-proxy gateway: ${(err as Error).message}\n`);
    process.exit(1);
  }
}
