import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * T-17: every gateway config key and every named feature appears in
 * README.fork.md, so a new operator can deploy from the README alone.
 */
const ROOT = join(import.meta.dir, "../../..");
const readme = readFileSync(join(ROOT, "README.fork.md"), "utf8");

const CONFIG_KEYS = [
  "gateway", "enabled", "server", "bind", "port", "domain", "maxBodyBytes",
  "tls", "certFile", "keyFile", "minVersion", "reloadOnChange",
  "access", "allowCidrs", "tokens",
  "egress", "socks5", "failClosed", "pool", "maxIdle", "idleMs",
  "models", "aliases", "default", "echoRequestedModel",
  "scheduler", "perAccountCap", "affinityMaxWaitMs",
  "queue", "maxLength", "timeoutMs", "keepaliveMs", "mode", "priority",
  "accounts", "root", "stats", "windows", "ringSize", "logging", "level",
  "sessionsDir", "quota", "refreshMs", "refreshAfterTokens", "file",
];

const FEATURES = [
  "/v1/messages", "/v1/messages/count_tokens", "/v1/models",
  "SOCKS5", "per-account", "queue", "affinity", "failover",
  "TLS", "CIDR", "status", "alias",
  "credit", "priority", "waitlist", "first run", "sessions/",
];

describe("README.fork.md completeness (T-17)", () => {
  it("mentions every gateway config key", () => {
    const missing = CONFIG_KEYS.filter((k) => !readme.includes(k));
    expect(missing).toEqual([]);
  });

  it("mentions every named feature", () => {
    const missing = FEATURES.filter((f) => !readme.toLowerCase().includes(f.toLowerCase()));
    expect(missing).toEqual([]);
  });

  it("has a Persian quick-start section", () => {
    expect(readme).toContain("شروع سریع (فارسی)");
  });

  it("warns about the terms-of-service risk", () => {
    expect(readme.toLowerCase()).toContain("risk");
    expect(readme).toContain("R-13");
  });
});
