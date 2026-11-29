/**
 * Gateway configuration — parsing and validation.
 *
 * Lives entirely in `src/ext/` and reads the `gateway:` section of the same
 * YAML file the upstream loader reads (ADR-006). Keeping this out of
 * `src/config/loader.ts` costs zero upstream hooks; the section is optional,
 * and when absent the gateway is disabled and upstream behavior is untouched.
 *
 * Validation is strict (R-11): every rejection names the offending key.
 */

export type TlsMinVersion = "1.2" | "1.3";

export interface GatewayTlsConfig {
  certFile: string;
  keyFile: string;
  minVersion: TlsMinVersion;
  reloadOnChange: boolean;
}

export interface GatewayQueueConfig {
  maxLength: number;
  timeoutMs: number;
  keepaliveMs: number;
  mode: "k1" | "k3";
  priority: "fifo" | "main-first";
}

export interface GatewaySchedulerConfig {
  perAccountCap: number;
  affinityMaxWaitMs: number;
  queue: GatewayQueueConfig;
}

export interface GatewayModelsConfig {
  aliases: Record<string, string>;
  default: string;
  echoRequestedModel: boolean;
}

export interface GatewayEgressConfig {
  /** `socks5://host:port` or `socks5h://host:port` — no credentials, no other scheme (A-01). */
  socks5: string;
  failClosed: boolean;
  /** Optional PEM CA bundle for TLS verification of the upstream (private CA / pinning). */
  caFile?: string;
  pool: { maxIdle: number; idleMs: number };
}

export interface GatewayAccountsConfig {
  /** Account store root (credentials, device ids, state). */
  root: string;
  /**
   * Directory scanned for session files (`*.json`). Files found here are
   * imported as accounts named after the file (minus `.json`) when no account
   * with that name exists. Optional; defaults to `<root>/sessions`.
   */
  sessionsDir?: string;
}

export interface GatewayQuotaConfig {
  /** Scrape interval for per-account credit refresh (ms). Default 180000 (3 min). */
  refreshMs: number;
  /** Also refresh when this many tokens were consumed since the last scrape. */
  refreshAfterTokens: number;
}

export interface GatewayConfig {
  enabled: boolean;
  server: { bind: string[]; port: number; domain?: string; maxBodyBytes: number };
  tls?: GatewayTlsConfig;
  access: { allowCidrs: string[]; tokens: string[] };
  egress?: GatewayEgressConfig;
  models: GatewayModelsConfig;
  scheduler: GatewaySchedulerConfig;
  accounts: GatewayAccountsConfig;
  quota?: GatewayQuotaConfig;
  logging?: GatewayLoggingConfig;
  stats: { windows: number[]; ringSize: number };
}

export interface GatewayLoggingConfig {
  level: "error" | "warn" | "info" | "debug";
  /** Error/warning log file (appended). Default `<cwd>/gateway-errors.log`. */
  file?: string;
}

export const DEFAULT_MODEL = "glm-5.3-flash";

export class GatewayConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GatewayConfigError";
  }
}

function fail(key: string, why: string): never {
  throw new GatewayConfigError(`gateway.${key}: ${why}`);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function stringArray(v: unknown, key: string): string[] {
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || x.length === 0)) {
    fail(key, "must be an array of non-empty strings");
  }
  return v as string[];
}

function positiveInt(v: unknown, key: string, def: number, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  if (v === undefined) return def;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    fail(key, `must be an integer in [${min}, ${max}]`);
  }
  return v;
}

function bool(v: unknown, key: string, def: boolean): boolean {
  if (v === undefined) return def;
  if (typeof v !== "boolean") fail(key, "must be true or false");
  return v;
}

function nonEmptyString(v: unknown, key: string): string {
  if (typeof v !== "string" || v.trim().length === 0) fail(key, "must be a non-empty string");
  return v.trim();
}

/** `a.b.c/24` — validated loosely (family + prefix range); matching is done at runtime. */
export function validateCidr(cidr: string): void {
  const m = /^([0-9.]+|[0-9a-fA-F:]+)\/(\d{1,3})$/.exec(cidr);
  if (!m) throw new GatewayConfigError(`gateway.access.allowCidrs: "${cidr}" is not a CIDR`);
  const prefix = Number(m[2]);
  const isV6 = m[1]!.includes(":");
  if (isV6 ? prefix > 128 : prefix > 32) {
    throw new GatewayConfigError(`gateway.access.allowCidrs: "${cidr}" prefix out of range`);
  }
}

/** SOCKS5 URL: scheme socks5|socks5h, host:port, no credentials (A-01, R-06). */
export function validateSocks5Url(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new GatewayConfigError(`gateway.egress.socks5: "${raw}" is not a URL`);
  }
  if (url.protocol !== "socks5:" && url.protocol !== "socks5h:") {
    throw new GatewayConfigError(
      `gateway.egress.socks5: scheme must be socks5 or socks5h (got "${url.protocol.replace(":", "")}"); http/https/socks4 and credentials are rejected`,
    );
  }
  if (url.username || url.password) {
    throw new GatewayConfigError("gateway.egress.socks5: credentials are not supported (no-auth only)");
  }
  if (!url.hostname) throw new GatewayConfigError("gateway.egress.socks5: host is required");
  if (!url.port) throw new GatewayConfigError("gateway.egress.socks5: port is required");
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new GatewayConfigError("gateway.egress.socks5: port must be 1..65535");
  }
  return url;
}

/**
 * Parse the `gateway` YAML node. `undefined`/`null` → disabled with defaults so
 * an untouched upstream config keeps behaving exactly like upstream.
 */
export function parseGatewayConfig(raw: unknown): GatewayConfig {
  if (raw === undefined || raw === null) return disabledDefaults();
  if (!isObject(raw)) fail("", "must be a mapping");

  const enabled = bool(raw.enabled, "enabled", true);

  const server = isObject(raw.server) ? raw.server : {};
  const bind = server.bind === undefined ? ["0.0.0.0"] : stringArray(server.bind, "server.bind");
  // Port 0 means "pick a free port" — used by tests and by a deliberate ephemeral
  // deployment; the default is the privileged 601 (A-07).
  const port = positiveInt(server.port, "server.port", 601, 0, 65535);
  const domain = server.domain === undefined ? undefined : nonEmptyString(server.domain, "server.domain");
  const maxBodyBytes = positiveInt(server.maxBodyBytes, "server.maxBodyBytes", 33_554_432, 1024);

  let tls: GatewayTlsConfig | undefined;
  if (raw.tls !== undefined && raw.tls !== null) {
    if (!isObject(raw.tls)) fail("tls", "must be a mapping");
    const minVersion = raw.tls.minVersion ?? "1.2";
    if (minVersion !== "1.2" && minVersion !== "1.3") fail("tls.minVersion", 'must be "1.2" or "1.3"');
    tls = {
      certFile: nonEmptyString(raw.tls.certFile, "tls.certFile"),
      keyFile: nonEmptyString(raw.tls.keyFile, "tls.keyFile"),
      minVersion,
      reloadOnChange: bool(raw.tls.reloadOnChange, "tls.reloadOnChange", true),
    };
  }

  const accessRaw = isObject(raw.access) ? raw.access : {};
  const allowCidrs = accessRaw.allowCidrs === undefined
    ? ["127.0.0.1/32", "::1/128", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"]
    : stringArray(accessRaw.allowCidrs, "access.allowCidrs");
  allowCidrs.forEach(validateCidr);
  const tokens = accessRaw.tokens === undefined ? [] : stringArray(accessRaw.tokens, "access.tokens");
  for (const t of tokens) {
    if (t.length < 16) fail("access.tokens", "each token must be at least 16 characters");
  }

  let egress: GatewayEgressConfig | undefined;
  if (raw.egress !== undefined && raw.egress !== null) {
    if (!isObject(raw.egress)) fail("egress", "must be a mapping");
    const socks5 = nonEmptyString(raw.egress.socks5, "egress.socks5");
    validateSocks5Url(socks5);
    const poolRaw = isObject(raw.egress.pool) ? raw.egress.pool : {};
    const caFile = raw.egress.caFile === undefined ? undefined : nonEmptyString(raw.egress.caFile, "egress.caFile");
    egress = {
      socks5,
      failClosed: bool(raw.egress.failClosed, "egress.failClosed", true),
      ...(caFile ? { caFile } : {}),
      pool: {
        maxIdle: positiveInt(poolRaw.maxIdle, "egress.pool.maxIdle", 32, 1, 1024),
        idleMs: positiveInt(poolRaw.idleMs, "egress.pool.idleMs", 60_000, 1000),
      },
    };
    if (egress.failClosed !== true) {
      // R-06 has no opt-out: a config that asks for a fallback is rejected outright.
      fail("egress.failClosed", "must be true — direct-connection fallback is not supported (R-06)");
    }
  }

  const modelsRaw = isObject(raw.models) ? raw.models : {};
  const aliases: Record<string, string> = {};
  if (modelsRaw.aliases !== undefined) {
    if (!isObject(modelsRaw.aliases)) fail("models.aliases", "must be a mapping of id -> id");
    for (const [k, v] of Object.entries(modelsRaw.aliases)) {
      if (typeof v !== "string" || v.trim().length === 0) fail(`models.aliases.${k}`, "target must be a non-empty string");
      const key = k.trim().toLowerCase();
      if (key === v.trim().toLowerCase()) fail(`models.aliases.${k}`, "alias maps to itself");
      aliases[key] = v.trim();
    }
  }
  const defaultModel = modelsRaw.default === undefined ? DEFAULT_MODEL : nonEmptyString(modelsRaw.default, "models.default");

  const schedRaw = isObject(raw.scheduler) ? raw.scheduler : {};
  const queueRaw = isObject(schedRaw.queue) ? schedRaw.queue : {};
  const mode = queueRaw.mode ?? "k1";
  if (mode !== "k1" && mode !== "k3") fail("scheduler.queue.mode", 'must be "k1" or "k3"');
  const priority = queueRaw.priority ?? "fifo";
  if (priority !== "fifo" && priority !== "main-first") fail("scheduler.queue.priority", 'must be "fifo" or "main-first"');

  const accountsRaw = isObject(raw.accounts) ? raw.accounts : {};
  const accountsRoot = accountsRaw.root === undefined ? "./data" : nonEmptyString(accountsRaw.root, "accounts.root");
  const sessionsDir = accountsRaw.sessionsDir === undefined
    ? undefined
    : nonEmptyString(accountsRaw.sessionsDir, "accounts.sessionsDir");

  let quota: GatewayQuotaConfig | undefined;
  if (raw.quota !== undefined && raw.quota !== null) {
    if (!isObject(raw.quota)) fail("quota", "must be a mapping");
    quota = {
      refreshMs: positiveInt(raw.quota.refreshMs, "quota.refreshMs", 180_000, 10_000),
      refreshAfterTokens: positiveInt(raw.quota.refreshAfterTokens, "quota.refreshAfterTokens", 2_000_000, 1),
    };
  }

  let logging: GatewayLoggingConfig | undefined;
  if (raw.logging !== undefined && raw.logging !== null) {
    if (!isObject(raw.logging)) fail("logging", "must be a mapping");
    const level = raw.logging.level ?? "info";
    if (level !== "error" && level !== "warn" && level !== "info" && level !== "debug") {
      fail("logging.level", 'must be "error", "warn", "info" or "debug"');
    }
    const file = raw.logging.file === undefined ? undefined : nonEmptyString(raw.logging.file, "logging.file");
    logging = { level, ...(file ? { file } : {}) };
  }

  const statsRaw = isObject(raw.stats) ? raw.stats : {};
  const windows = statsRaw.windows === undefined ? [50, 100] : statsRaw.windows;
  if (!Array.isArray(windows) || windows.length === 0 || windows.some((w) => typeof w !== "number" || !Number.isInteger(w) || w < 1)) {
    fail("stats.windows", "must be a non-empty array of positive integers");
  }

  return {
    enabled,
    server: { bind, port, ...(domain ? { domain } : {}), maxBodyBytes },
    ...(tls ? { tls } : {}),
    access: { allowCidrs, tokens },
    ...(egress ? { egress } : {}),
    models: { aliases, default: defaultModel, echoRequestedModel: bool(modelsRaw.echoRequestedModel, "models.echoRequestedModel", false) },
    scheduler: {
      perAccountCap: positiveInt(schedRaw.perAccountCap, "scheduler.perAccountCap", 3, 1, 64),
      affinityMaxWaitMs: positiveInt(schedRaw.affinityMaxWaitMs, "scheduler.affinityMaxWaitMs", 3000, 0),
      queue: {
        maxLength: positiveInt(queueRaw.maxLength, "scheduler.queue.maxLength", 200, 1),
        timeoutMs: positiveInt(queueRaw.timeoutMs, "scheduler.queue.timeoutMs", 300_000, 1000),
        keepaliveMs: positiveInt(queueRaw.keepaliveMs, "scheduler.queue.keepaliveMs", 5000, 500),
        mode,
        priority,
      },
    },
    accounts: { root: accountsRoot, ...(sessionsDir ? { sessionsDir } : {}) },
    ...(quota ? { quota } : {}),
    ...(logging ? { logging } : {}),
    stats: { windows: windows as number[], ringSize: positiveInt(statsRaw.ringSize, "stats.ringSize", 1000, 1) },
  };
}

function disabledDefaults(): GatewayConfig {
  return {
    enabled: false,
    server: { bind: ["0.0.0.0"], port: 601, maxBodyBytes: 33_554_432 },
    access: { allowCidrs: ["127.0.0.1/32", "::1/128", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"], tokens: [] },
    models: { aliases: {}, default: DEFAULT_MODEL, echoRequestedModel: false },
    scheduler: {
      perAccountCap: 3,
      affinityMaxWaitMs: 3000,
      queue: { maxLength: 200, timeoutMs: 300_000, keepaliveMs: 5000, mode: "k1", priority: "fifo" },
    },
    accounts: { root: "./data" },
    stats: { windows: [50, 100], ringSize: 1000 },
  };
}
