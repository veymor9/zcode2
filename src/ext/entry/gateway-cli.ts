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
import { AccountStore, decryptJson } from "../accounts/store.js";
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

const ACCOUNTS_USAGE = `usage:
  zcode-proxy gateway accounts list [config.yaml]
  zcode-proxy gateway accounts add <label> [config.yaml]
  zcode-proxy gateway accounts import <id|label> <credentials.json> [config.yaml]
  zcode-proxy gateway accounts enable|disable <id> [config.yaml]
  zcode-proxy gateway accounts remove <id> [config.yaml]

The store root comes from gateway.accounts.root in the config (default ./data).
The fork's single-account store (~/.zcode-proxy/credentials.json) is imported
automatically on the first gateway start; use \`import\` to attach any other
blob (produced by the fork's own login flow) to an account created with \`add\`.`;

function accountsRoot(gw: ReturnType<typeof parseGatewayConfig>): string {
  const root = gw.accounts.root.startsWith("~") ? join(homedir(), gw.accounts.root.slice(1)) : gw.accounts.root;
  return root;
}

/**
 * Read a credential blob in either form the fork can write:
 *  - a raw `{ accessToken, jwt, … }` JSON object (plain), or
 *  - the fork's own `{ encrypted: "…" }` file, decrypted with the same seed.
 * Never prints the contents (R-07).
 */
async function readCredentialBlob(path: string): Promise<Record<string, unknown>> {
  const { readFileSync } = await import("node:fs");
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  if (typeof raw["encrypted"] === "string") {
    // Validate that it decrypts under this process's seed before storing it
    // under that same seed; a mismatch fails here with a clear message.
    return await decryptJson<Record<string, unknown>>(raw["encrypted"]);
  }
  if (typeof raw["accessToken"] === "string" || typeof raw["jwt"] === "string") {
    return raw;
  }
  throw new Error(`${path}: not a credential (expected accessToken/jwt or an encrypted blob)`);
}

async function runAccountsCli(args: string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
    console.log(ACCOUNTS_USAGE);
    return;
  }
  // Positional config path may follow the arguments; default as usual.
  const positional = args.slice(1).filter((a) => !a.startsWith("--"));
  const configPath = positional.at(-1)?.endsWith(".yaml") || positional.at(-1)?.endsWith(".yml")
    ? positional.pop()!
    : process.env.ZCODE_PROXY_CONFIG ?? "config.yaml";
  const raw = await readGatewaySection(configPath);
  const gw = parseGatewayConfig(raw);
  const store = new AccountStore({ root: accountsRoot(gw) });

  switch (sub) {
    case "list": {
      const rows = store.list();
      if (rows.length === 0) {
        console.log("no accounts");
        return;
      }
      for (const a of rows) {
        const st = store.state(a.id);
        console.log(`${a.id}  ${a.enabled ? "enabled " : "disabled"}  ${st.state.padEnd(11)}  ${a.label}`);
      }
      return;
    }
    case "add": {
      const label = positional[0];
      if (!label) throw new Error("add needs a label");
      const created = store.create(label);
      console.log(`created account ${created.id} (${created.label}); no credential yet`);
      console.log(`set one with: zcode-proxy gateway accounts import ${created.id} <credentials.json>`);
      return;
    }
    case "import": {
      const [idOrLabel, blob] = positional;
      if (!idOrLabel || !blob) throw new Error("import needs <id|label> <credentials.json>");
      const target = store.list().find((a) => a.id === idOrLabel) ?? store.list().find((a) => a.label === idOrLabel);
      if (!target) throw new Error(`no account with id or label "${idOrLabel}" (see list, or \`add\` first)`);
      const credential = await readCredentialBlob(blob);
      await store.saveCredential(target.id, credential);
      // A fresh credential clears an auth_failed/unhealthy latch so the account
      // can take work again without a restart (the TUI's re-enable, ADR-009).
      const st = store.state(target.id);
      if (st.state === "auth_failed" || st.state === "unhealthy") {
        store.saveState(target.id, { ...st, state: "active", reason: "reimported", changedAt: Date.now(), failures: 0, retryAt: undefined });
      }
      console.log(`credential attached to account ${target.id} (${target.label})`);
      return;
    }
    case "enable":
    case "disable": {
      const id = positional[0];
      if (!id) throw new Error(`${sub} needs an account id`);
      store.setEnabled(id, sub === "enable");
      console.log(`${id} ${sub === "enable" ? "enabled" : "disabled"}`);
      return;
    }
    case "remove": {
      const id = positional[0];
      if (!id) throw new Error("remove needs an account id");
      store.remove(id);
      console.log(`${id} removed`);
      return;
    }
    default:
      throw new Error(`unknown subcommand "${sub}"\n\n${ACCOUNTS_USAGE}`);
  }
}

export async function runGatewayCli(args: string[]): Promise<void> {
  // `gateway accounts …` manages the per-account store without starting a
  // listener, so an operator can onboard account 2..N after logging in.
  if (args[0] === "accounts") {
    try {
      await runAccountsCli(args.slice(1));
    } catch (err) {
      process.stderr.write(`zcode-proxy gateway accounts: ${(err as Error).message}\n`);
      process.exit(1);
    }
    return;
  }
  const configPath = args.find((a) => !a.startsWith("--")) ?? process.env.ZCODE_PROXY_CONFIG ?? "config.yaml";
  try {
    await startFromConfig(configPath);
  } catch (err) {
    process.stderr.write(`zcode-proxy gateway: ${(err as Error).message}\n`);
    process.exit(1);
  }
}
