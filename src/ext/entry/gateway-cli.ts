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
import { dirname, join, resolve } from "node:path";
import { parseGatewayConfig, validateSocks5Url } from "../config/gateway-config.js";
import { AccountStore, decryptJson, validAccountName } from "../accounts/store.js";
import { oauthLogin } from "../accounts/login.js";
import { AccountPool } from "../accounts/pool.js";
import { startGatewayApp } from "../gateway/app.js";
import { getProvider } from "../../provider/providers.js";
import { appendGatewaySection, binaryDir, bootstrapFirstRun } from "../bootstrap/first-run.js";
import type { GatewayDashboard } from "../tui/dashboard.js";

export interface GatewayCliResult {
  close(): Promise<void>;
}

/**
 * Boot the gateway from a config path. Exposed for tests; `runGatewayCli` is
 * the process-level wrapper.
 */
export async function startFromConfig(configPath: string, opts: { readyFile?: string; tui?: boolean } = {}): Promise<GatewayCliResult> {
  const cfg = loadConfig(configPath);
  // The gateway section lives beside the fork's config; load the raw YAML node.
  const raw = await readGatewaySection(configPath);
  const gw = applyAutoTls(resolvePaths(parseGatewayConfig(raw), configPath), configPath);
  if (!gw.enabled) {
    throw new Error(`no enabled gateway: section in ${configPath} (see config.example.gateway.yaml)`);
  }
  const root = expandHome(gw.accounts.root);
  const store = new AccountStore({ root });
  // Sessions directory: every `<name>.json` becomes an account named `<name>`.
  if (gw.accounts.sessionsDir) {
    const res = await store.importSessionsDir(expandHome(gw.accounts.sessionsDir));
    for (const name of res.imported) console.log(`[gateway] imported session account "${name}"`);
    for (const sk of res.skipped) console.log(`[gateway] session file ${sk.file} skipped: ${sk.reason}`);
  }
  if (store.list().length === 0) {
    // Import the fork's single-account store non-destructively if present.
    const legacy = join(homedir(), ".zcode-proxy", "credentials.json");
    if (existsSync(legacy)) {
      await store.importLegacy("imported", legacy, cfg.identity.deviceMid || undefined);
      console.log(`[gateway] imported the existing single-account store as account 1`);
    }
  }
  // The fork identity the upstream gate expects (app version, referer, title,
  // per-account device mid). Built from the same config the fork's proxy uses.
  const pool = new AccountPool({ store, proxyIdentity: cfg.identity });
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
      dashboard?.stop();
      await app.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  }
  // Live dashboard over the same view-model (skip it in the ready-file mode
  // tests use, which has no terminal).
  let dashboard: GatewayDashboard | null = null;
  if (opts.tui && !opts.readyFile) {
    const { GatewayDashboard } = await import("../tui/dashboard.js");
    dashboard = new GatewayDashboard({
      status: () => app.status(),
      recent: (n) => app.stats.recent(n),
      refreshCredits: () => app.refreshCredits(),
      ...(opts.readyFile ? {} : { onQuit: () => { void app.close().then(() => process.exit(0)); } }),
    });
    dashboard.start();
  }
  return { close: async () => { dashboard?.stop(); await app.close(); } };
}

async function readGatewaySection(configPath: string): Promise<unknown> {
  const { readFileSync } = await import("node:fs");
  const { parse } = await import("yaml");
  const doc = parse(readFileSync(configPath, "utf8")) as Record<string, unknown> | null;
  return doc?.["gateway"];
}

async function configHasGatewaySection(configPath: string): Promise<boolean> {
  try {
    const raw = await readGatewaySection(configPath);
    return raw !== undefined && raw !== null;
  } catch {
    return false;
  }
}

function noLoginFlag(args: string[]): boolean {
  return args.includes("--no-login");
}

function expandHome(p: string): string {
  return p.startsWith("~") ? join(homedir(), p.slice(1)) : p;
}

/**
 * Resolve relative `accounts.root`, `accounts.sessionsDir` and `logging.file`
 * against the *config file's directory*, not the process cwd — a service must
 * find the same folders no matter where it was started from.
 */
function resolvePaths(gw: ReturnType<typeof parseGatewayConfig>, configPath: string): ReturnType<typeof parseGatewayConfig> {
  const base = dirname(resolve(configPath));
  const rel = (p: string): string => (p.startsWith("~") || p.startsWith("/") ? p : join(base, p));
  return {
    ...gw,
    accounts: {
      root: rel(gw.accounts.root),
      ...(gw.accounts.sessionsDir ? { sessionsDir: rel(gw.accounts.sessionsDir) } : {}),
    },
    ...(gw.logging ? { logging: { ...gw.logging, ...(gw.logging.file ? { file: rel(gw.logging.file) } : {}) } } : {}),
  };
}

/**
 * TLS auto-detect: when `ssl/fullchain.pem` and `ssl/privkey.pem` sit next to
 * the config and no explicit `tls:` block exists, turn TLS on for that domain.
 */
export function applyAutoTls(gw: ReturnType<typeof parseGatewayConfig>, configPath: string): ReturnType<typeof parseGatewayConfig> {
  if (gw.tls) return gw;
  const base = dirname(resolve(configPath));
  const cert = join(base, "ssl", "fullchain.pem");
  const key = join(base, "ssl", "privkey.pem");
  if (!existsSync(cert) || !existsSync(key)) return gw;
  return { ...gw, tls: { certFile: cert, keyFile: key, minVersion: "1.2", reloadOnChange: true } };
}

const ACCOUNTS_USAGE = `usage:
  zcode-proxy gateway accounts list [config.yaml]
  zcode-proxy gateway accounts add <name> [--priority N] [--socks5 URL] [--no-login] [config.yaml]
  zcode-proxy gateway accounts socks5 <name|id> [<socks5h://host:port>|--clear]
  zcode-proxy gateway accounts import <name|id> <credentials.json> [config.yaml]
  zcode-proxy gateway accounts release <name|id> [config.yaml]
  zcode-proxy gateway accounts enable|disable <name|id> [config.yaml]
  zcode-proxy gateway accounts remove <name|id> [config.yaml]

<name> is lowercase a-z, 0-9 and _ only (1-64 chars). \`add\` performs the
Z.AI login, writes sessions/<name>.json (the session file the gateway scans
at startup), and registers the account under that name.

The store root comes from gateway.accounts.root (default ./data); session
files live in gateway.accounts.sessionsDir (default ./sessions).
\`release\` returns an account parked on the exhaustion waitlist to rotation
(the same effect as a human confirming it in the TUI).`;

function sessionsDir(gw: ReturnType<typeof parseGatewayConfig>, configPath: string): string {
  const base = dirname(resolve(configPath));
  const p = gw.accounts.sessionsDir ?? join(gw.accounts.root, "..", "sessions");
  return p.startsWith("~") || p.startsWith("/") ? p : join(base, p);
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
  if (
    typeof raw["accessToken"] === "string" ||
    typeof raw["jwt"] === "string" ||
    // Two-part Z.AI keys (`apiKey` + `secret`) are what the OAuth resolver
    // returns and what the signer needs; accept them as-is.
    (typeof raw["apiKey"] === "string" && raw["apiKey"].length > 0)
  ) {
    return raw;
  }
  throw new Error(`${path}: not a credential (expected apiKey/accessToken/jwt or an encrypted blob)`);
}

async function runAccountsCli(args: string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
    console.log(ACCOUNTS_USAGE);
    return;
  }
  // Positional config path may follow the arguments; default as usual.
  // Positionals exclude flag VALUES too: `--socks5 socks5h://…` must not turn
  // the URL into a positional (or the account name).
  const VALUE_FLAGS = new Set(["--priority", "--socks5"]);
  const positional: string[] = [];
  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("--")) {
      if (!a.includes("=") && VALUE_FLAGS.has(a)) i++; // skip the value
      continue;
    }
    positional.push(a);
  }
  const configPath = positional.at(-1)?.endsWith(".yaml") || positional.at(-1)?.endsWith(".yml")
    ? positional.pop()!
    : process.env.ZCODE_PROXY_CONFIG ?? "config.yaml";
  const raw = await readGatewaySection(configPath);
  const gw = resolvePaths(parseGatewayConfig(raw), configPath);
  const store = new AccountStore({ root: gw.accounts.root });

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
      const name = positional[0];
      if (!name) throw new Error("add needs a name");
      if (!validAccountName(name)) throw new Error(`invalid name "${name}" — use lowercase a-z, 0-9 and _ only (1-64 chars)`);
      const existing = store.list().find((a) => a.label === name);
      if (existing && noLoginFlag(args)) throw new Error(`an account named "${name}" already exists`);
      const prioIdx = args.indexOf("--priority");
      const priority = prioIdx >= 0 ? Number(args[prioIdx + 1]) : undefined;
      if (prioIdx >= 0 && (!Number.isFinite(priority) || priority === undefined)) throw new Error("--priority needs a number");
      // Per-account egress (G-07). Different exit IPs often sit in different
      // upstream rate-limit buckets.
      const socksIdx = args.indexOf("--socks5");
      const socks5 = socksIdx >= 0 ? args[socksIdx + 1] : undefined;
      if (socksIdx >= 0) {
        if (!socks5) throw new Error("--socks5 needs a socks5h://host:port URL");
        validateSocks5Url(socks5);
      }
      if (noLoginFlag(args)) {
        // Register the name now and attach a credential later with `import`.
        const created = store.create(name, priority !== undefined ? { priority } : {});
        if (socks5) store.setSocks5(created.id, socks5);
        console.log(`created account "${name}" (id ${created.id}); no credential yet`);
        console.log(`attach one with: zcode-proxy gateway accounts import ${name} <credentials.json>`);
        return;
      }
      // Log in first so a failed login leaves no half-created account. When
      // the name exists this is a RE-LOGIN: the new credential replaces the
      // old one, the session file is rewritten, and the account is released
      // from auth_failed/exhausted so it can serve again (no restart).
      console.log(existing ? `Re-logging in account "${name}"…` : `Logging in for account "${name}"…`);
      const provider = (process.env.ZCODE_GATEWAY_PROVIDER === "zai_cn" ? "zai_cn" : "zai") as "zai" | "zai_cn";
      const credential = await oauthLogin(provider);
      const target = existing ?? store.create(name, priority !== undefined ? { priority } : {});
      if (existing && priority !== undefined) store.setPriority(existing.id, priority);
      if (socks5) store.setSocks5(target.id, socks5);
      await store.saveCredential(target.id, credential);
      // The session file the startup scanner reads (contains the encrypted blob only).
      const dir = sessionsDir(gw, configPath);
      const { mkdirSync } = await import("node:fs");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const { saveSessionFile } = await import("../accounts/store.js");
      await saveSessionFile(join(dir, `${name}.json`), credential);
      const st = store.state(target.id);
      if (st.state !== "active") {
        store.saveState(target.id, { ...st, state: "active", reason: existing ? "relogin" : "new", changedAt: Date.now(), failures: 0, retryAt: undefined });
      }
      console.log(`${existing ? "updated" : "created"} account "${name}" (id ${target.id})`);
      console.log(`session file: ${join(dir, `${name}.json`)}`);
      return;
    }
    case "socks5": {
      const idOrLabel = positional[0];
      if (!idOrLabel) throw new Error("socks5 needs a name or id");
      const target = store.list().find((a) => a.id === idOrLabel) ?? store.list().find((a) => a.label === idOrLabel);
      if (!target) throw new Error(`no account with id or name "${idOrLabel}"`);
      const url = args.includes("--clear") ? undefined : positional[1];
      if (url) validateSocks5Url(url);
      store.setSocks5(target.id, url);
      console.log(`${target.label}: egress ${url ?? "(gateway default)"}`);
      return;
    }
    case "release": {
      const idOrLabel = positional[0];
      if (!idOrLabel) throw new Error("release needs a name or id");
      const target = store.list().find((a) => a.id === idOrLabel) ?? store.list().find((a) => a.label === idOrLabel);
      if (!target) throw new Error(`no account with id or name "${idOrLabel}"`);
      store.saveState(target.id, { ...store.state(target.id), state: "active", reason: "human_released", changedAt: Date.now(), failures: 0, retryAt: undefined });
      console.log(`${target.label} released back into rotation`);
      return;
    }
    case "import": {
      const [idOrLabel, blob] = positional;
      if (!idOrLabel || !blob) throw new Error("import needs <name|id> <credentials.json>");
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

const GATEWAY_USAGE = `usage:
  zcode-proxy gateway [config.yaml]      start the gateway (headless)
  zcode-proxy gateway --tui [config.yaml]   same, with the live dashboard
  zcode-proxy gateway --no-tui              force the dashboard off (TTY default: on)

  With no config path the gateway uses config.yaml NEXT TO THE BINARY. On the
  first run it creates that file plus ssl/, sessions/, data/ and
  gateway-errors.log; if an existing fork config.yaml has no gateway: section,
  one is appended.`;

export async function runGatewayCli(args: string[]): Promise<void> {
  // Friendly aliases so `gateway login alice`, `gateway auth alice` and
  // `gateway add alice` all do what `gateway accounts add alice` does.
  // Without this they were swallowed as a config path ("config file not found").
  if (args[0] === "login" || args[0] === "auth" || args[0] === "add") {
    args = ["accounts", "add", ...args.slice(1)];
  }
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
  if (args.includes("-h") || args.includes("--help")) {
    console.log(GATEWAY_USAGE);
    return;
  }
  // Ignore flag values: `-h`/`--help` are handled above and every other flag
  // is a switch, so a leading dash never becomes a file path.
  const positionalPath = args.find((a) => !a.startsWith("-"));
  const explicit = positionalPath ?? process.env.ZCODE_PROXY_CONFIG;
  const besideBinary = join(binaryDir(), "config.yaml");

  // No explicit path: the deployment lives next to the binary, not in the cwd.
  // `cd /tmp && /opt/gw/zcode-proxy gateway` must find /opt/gw/config.yaml.
  let configPath = explicit ? resolve(explicit) : besideBinary;

  try {
    if (!existsSync(configPath)) {
      if (explicit) {
        throw new Error(`config file not found: ${configPath}\n(the path is used as given; omit it to use config.yaml next to the binary)`);
      }
      const boot = bootstrapFirstRun();
      configPath = boot.configPath;
      console.log(`[gateway] first run: created ${boot.configPath}`);
      console.log(`[gateway] folders: ssl/ sessions/ data/ next to ${boot.configPath}`);
      if (boot.token) {
        console.log(`[gateway] default bearer token (Authorization: Bearer):`);
        console.log(`  ${boot.token}`);
      }
      console.log(`[gateway] add ssl/fullchain.pem + ssl/privkey.pem and drop one sessions/<name>.json per account`);
    } else if (explicit === undefined && !(await configHasGatewaySection(configPath))) {
      // The fork's own config.yaml exists but predates the gateway: add the
      // gateway block instead of failing with a message about a missing section.
      const { token } = await appendGatewaySection(configPath);
      console.log(`[gateway] added the gateway: section to the existing ${configPath}`);
      console.log(`[gateway] default bearer token (Authorization: Bearer):`);
      console.log(`  ${token}`);
    }
  } catch (err) {
    process.stderr.write(`zcode-proxy gateway: ${(err as Error).message}\n`);
    process.exit(1);
  }
  // Error/warning log next to the binary (best effort, never fatal).
  installErrorLog(resolve(dirname(configPath), "gateway-errors.log"));
  const withTui = args.includes("--tui") || (!args.includes("--no-tui") && Boolean(process.stdout.isTTY));
  try {
    await startFromConfig(configPath, { tui: withTui });
  } catch (err) {
    const msg = (err as Error).message;
    process.stderr.write(`zcode-proxy gateway: ${msg}\n`);
    // Also record it in the operator log: a service that dies at startup must
    // leave evidence for a fix (the whole point of the file).
    try {
      const { appendFileSync } = await import("node:fs");
      appendFileSync(resolve(dirname(configPath), "gateway-errors.log"), `${new Date().toISOString()} ERROR startup: ${msg}\n`);
    } catch { /* read-only fs */ }
    process.exit(1);
  }
}

/**
 * Append warnings/errors to `file` so a crash after a restart leaves evidence.
 * Only console.warn/error are mirrored; secrets never reach them (R-07).
 */
export function installErrorLog(file: string): void {
  const { appendFileSync } = require("node:fs") as typeof import("node:fs");
  const line = (level: string, args: unknown[]): string =>
    `${new Date().toISOString()} ${level} ${args.map((a) => (a instanceof Error ? a.stack ?? a.message : typeof a === "string" ? a : String(a))).join(" ")}\n`;
  const warn = console.warn.bind(console);
  const error = console.error.bind(console);
  console.warn = (...a: unknown[]): void => {
    warn(...a);
    try { appendFileSync(file, line("WARN", a)); } catch { /* read-only fs */ }
  };
  console.error = (...a: unknown[]): void => {
    error(...a);
    try { appendFileSync(file, line("ERROR", a)); } catch { /* read-only fs */ }
  };
}
