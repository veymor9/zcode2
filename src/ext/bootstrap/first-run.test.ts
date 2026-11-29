import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { bootstrapFirstRun, defaultGatewayConfigYaml, defaultToken } from "./first-run.js";
import { parseGatewayConfig } from "../config/gateway-config.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function dir(): string {
  const d = mkdtempSync(join(tmpdir(), "gw-boot-"));
  dirs.push(d);
  return d;
}

describe("first-run bootstrap", () => {
  it("creates config.yaml, ssl/, sessions/, data/ and the error log", () => {
    const d = dir();
    const res = bootstrapFirstRun(d);
    expect(res.created).toBe(true);
    expect(res.token).toBeTruthy();
    for (const name of ["config.yaml", "ssl", "sessions", "data", "gateway-errors.log"]) {
      expect(existsSync(join(d, name))).toBe(true);
    }
    // The config is 0600 and the generated token is inside it.
    expect(statSync(join(d, "config.yaml")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(d, "config.yaml"), "utf8")).toContain(res.token!);
  });

  it("never overwrites an existing config", () => {
    const d = dir();
    writeFileSync(join(d, "config.yaml"), "# mine\n");
    const res = bootstrapFirstRun(d);
    expect(res.created).toBe(false);
    expect(readFileSync(join(d, "config.yaml"), "utf8")).toBe("# mine\n");
  });

  it("generated config parses with the expected defaults", () => {
    const cfg = parseGatewayConfig(parseYaml(defaultGatewayConfigYaml("tok-tok-tok-tok-tok")));
    expect(cfg.enabled).toBe(true);
    expect(cfg.server.port).toBe(601);
    expect(cfg.server.bind).toEqual(["0.0.0.0"]);
    expect(cfg.egress?.socks5).toBe("socks5h://192.168.7.7:904");
    expect(cfg.access.tokens.length).toBe(1);
    expect(cfg.accounts.root).toBe("./data");
    expect(cfg.accounts.sessionsDir).toBe("./sessions");
    expect(cfg.quota?.refreshMs).toBe(180_000);
    expect(cfg.quota?.refreshAfterTokens).toBe(2_000_000);
    expect(cfg.tls).toBeUndefined(); // TLS turns on only when ssl/ has certs
  });

  it("generates a token of at least 32 chars and unique per call", () => {
    const a = defaultToken();
    const b = defaultToken();
    expect(a.length).toBeGreaterThanOrEqual(32);
    expect(a).not.toBe(b);
  });
});

function parseYaml(text: string): unknown {
  const { parse } = require("yaml") as typeof import("yaml");
  return (parse(text) as Record<string, unknown>)["gateway"];
}

describe("appendGatewaySection (existing fork config)", () => {
  it("keeps every existing key and appends a working gateway block", async () => {
    const { appendGatewaySection } = await import("./first-run.js");
    const d = dir();
    const cfg = join(d, "config.yaml");
    writeFileSync(cfg, 'server:\n  port: 8080\nprovider: zai\n');
    const { token } = await appendGatewaySection(cfg);
    const text = readFileSync(cfg, "utf8");
    expect(text.startsWith('server:\n  port: 8080\nprovider: zai\n')).toBe(true);
    expect(text).toContain("gateway:");
    expect(text).toContain(token);
    // The appended document still parses and carries the gateway defaults.
    const parsed = parseGatewayConfig(parseYaml(text));
    expect(parsed.enabled).toBe(true);
    expect(parsed.server.port).toBe(601);
    // The adjacent folders exist.
    for (const name of ["ssl", "sessions", "data", "gateway-errors.log"]) {
      expect(existsSync(join(d, name))).toBe(true);
    }
  });
});
