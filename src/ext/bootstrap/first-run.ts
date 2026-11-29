/**
 * First-run bootstrap for the gateway binary.
 *
 * When `zcode-proxy gateway` starts and no config exists next to the binary,
 * it creates everything an operator needs to run immediately:
 *
 *   config.yaml            gateway defaults (port 601, LAN bind, quota, proxy)
 *   ssl/                   drop fullchain.pem + privkey.pem here (auto-enabled)
 *   sessions/              one <name>.json session file per account
 *   data/                  account store (credentials, device ids, state)
 *   gateway-errors.log     appended warnings/errors for post-mortems
 *
 * The default bearer token is generated with the platform CSPRNG; it is
 * printed once at creation so the operator can hand it to CCD.
 *
 * The created layout always sits next to the binary, no matter which folder
 * the process was started from — `cd /tmp && /opt/gw/zcode-proxy gateway` must
 * still find/create `/opt/gw/config.yaml`.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";

export interface BootstrapResult {
  configPath: string;
  created: boolean;
  token?: string;
  dirs: string[];
}

/** Directory holding the running binary (falls back to cwd for `bun run`). */
export function binaryDir(): string {
  const exe = process.execPath;
  // `bun run src/index.ts` reports the bun binary; treat that as cwd.
  if (!exe || /[\\/]bun$|[\\/]bun\.exe$/i.test(exe)) return process.cwd();
  return dirname(exe);
}

export function defaultToken(): string {
  // 24 random bytes -> 32 base64url chars; well above the 16-char minimum.
  return randomBytes(24).toString("base64url");
}

/** The generated config: every value is a working default. */
export function defaultGatewayConfigYaml(token: string, opts: { logFile: string } = { logFile: "gateway-errors.log" }): string {
  return `# ZCode gateway configuration — generated on first start.
# Edit and restart the service to apply (hot reload is not implemented).
#
# Layout next to this file:
#   ssl/       fullchain.pem + privkey.pem  (TLS turns on automatically)
#   sessions/  <account_name>.json session files, scanned at startup
#   data/      account store (credentials, device ids, state)
#   ${opts.logFile}  warnings/errors

server:
  port: 8080
  host: "127.0.0.1"

provider: zai
plan: coding-plan
identity: { deviceMid: "" }

auth:
  # The fork's own server surface (not the gateway). Disabled: null.
  proxyApiKey: null

gateway:
  enabled: true

  server:
    bind: ["0.0.0.0"]
    port: 601
    # domain: gw.example.com
    maxBodyBytes: 33554432

  # TLS turns on automatically when ssl/fullchain.pem and ssl/privkey.pem exist.
  # Uncomment to pin explicit paths or a different minimum version.
  # tls:
  #   certFile: ./ssl/fullchain.pem
  #   keyFile: ./ssl/privkey.pem
  #   minVersion: "1.2"

  access:
    allowCidrs: ["127.0.0.1/32", "::1/128", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"]
    tokens: ["${token}"]

  egress:
    # Default egress for this deployment (PO decision 2026-11-29). Change it to
    # your own no-auth SOCKS5 if you deploy elsewhere.
    socks5: "socks5h://192.168.7.7:904"
    failClosed: true

  models:
    aliases:
      claude-opus-5-5: glm-5.3-flash
      claude-sonnet-5-5: glm-5.3-flash
      claude-haiku-5-5: glm-5.3-flash
      "claude-*": glm-5.3-flash
    default: glm-5.3-flash

  scheduler:
    perAccountCap: 3
    affinityMaxWaitMs: 3000
    queue: { maxLength: 200, timeoutMs: 300000, keepaliveMs: 5000, mode: k1, priority: fifo }

  accounts:
    root: ./data
    sessionsDir: ./sessions

  quota:
    # Refresh each account's credit every 3 minutes, or sooner after this
    # many tokens were consumed since the last scrape.
    refreshMs: 180000
    refreshAfterTokens: 2000000

  logging:
    level: info
    file: ./${opts.logFile}

  stats: { windows: [50, 100], ringSize: 1000 }
`;
}

/**
 * Create the first-run layout when `config.yaml` is missing.
 * Never overwrites anything: an existing config is left untouched.
 */
export function bootstrapFirstRun(baseDir: string = binaryDir()): BootstrapResult {
  const root = resolve(baseDir);
  const configPath = join(root, "config.yaml");
  if (existsSync(configPath)) {
    return { configPath, created: false, dirs: [] };
  }
  const token = writeBootstrapLayout(root, configPath);
  return { configPath, created: true, token, dirs: layoutDirs(root) };
}

function layoutDirs(root: string): string[] {
  return ["ssl", "sessions", "data"].map((d) => join(root, d));
}

function writeBootstrapLayout(root: string, configPath: string): string {
  const dirs = layoutDirs(root);
  for (const d of dirs) mkdirSync(d, { recursive: true, mode: 0o700 });
  const token = defaultToken();
  writeFileSync(configPath, defaultGatewayConfigYaml(token), { mode: 0o600 });
  const logFile = join(root, "gateway-errors.log");
  if (!existsSync(logFile)) writeFileSync(logFile, "", { mode: 0o600 });
  return token;
}

/**
 * The gateway section is appended to a config that already exists (e.g. the
 * fork's own config.yaml): keep every existing key and add a working
 * `gateway:` block. Returns the generated token so the caller can print it.
 */
export async function appendGatewaySection(configPath: string): Promise<{ token: string }> {
  const root = dirname(resolve(configPath));
  for (const d of layoutDirs(root)) mkdirSync(d, { recursive: true, mode: 0o700 });
  const logFile = join(root, "gateway-errors.log");
  if (!existsSync(logFile)) writeFileSync(logFile, "", { mode: 0o600 });
  const token = defaultToken();
  const { readFileSync } = await import("node:fs");
  const existing = readFileSync(configPath, "utf8");
  const generated = defaultGatewayConfigYaml(token);
  const block = generated.slice(generated.indexOf("gateway:"));
  const sep = existing.endsWith("\n") ? "\n" : "\n\n";
  writeFileSync(
    configPath,
    `${existing}${sep}# ── Gateway (added automatically on first \`gateway\` start) ──\n${block}`,
    { mode: 0o600 },
  );
  return { token };
}
