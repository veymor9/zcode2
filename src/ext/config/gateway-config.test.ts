import { describe, expect, it } from "bun:test";
import {
  DEFAULT_MODEL,
  GatewayConfigError,
  parseGatewayConfig,
  validateCidr,
  validateSocks5Url,
} from "./gateway-config.js";

describe("parseGatewayConfig — absence and defaults (ADR-006)", () => {
  it("returns a disabled config when the section is absent", () => {
    for (const raw of [undefined, null]) {
      const cfg = parseGatewayConfig(raw);
      expect(cfg.enabled).toBe(false);
      expect(cfg.server.port).toBe(601);
      expect(cfg.scheduler.perAccountCap).toBe(3);
      expect(cfg.models.default).toBe(DEFAULT_MODEL);
      expect(cfg.egress).toBeUndefined();
    }
  });

  it("defaults every tunable when given an empty mapping", () => {
    const cfg = parseGatewayConfig({});
    expect(cfg).toMatchObject({
      enabled: true,
      server: { bind: ["0.0.0.0"], port: 601, maxBodyBytes: 33_554_432 },
      models: { aliases: {}, default: "glm-5.3-flash", echoRequestedModel: false },
      scheduler: { perAccountCap: 3, affinityMaxWaitMs: 3000, queue: { maxLength: 200, timeoutMs: 300_000, keepaliveMs: 5000, mode: "k1", priority: "fifo" } },
      accounts: { root: "./data" },
      stats: { windows: [50, 100], ringSize: 1000 },
    });
    expect(cfg.access.allowCidrs).toContain("192.168.0.0/16");
  });
});

describe("server", () => {
  it("accepts a bind list and a custom port", () => {
    const cfg = parseGatewayConfig({ server: { bind: ["0.0.0.0", "::"], port: 8443 } });
    expect(cfg.server.bind).toEqual(["0.0.0.0", "::"]);
    expect(cfg.server.port).toBe(8443);
  });

  it("rejects an out-of-range port", () => {
    expect(() => parseGatewayConfig({ server: { port: -1 } })).toThrow(GatewayConfigError);
    expect(() => parseGatewayConfig({ server: { port: 70000 } })).toThrow(/server\.port/);
    expect(() => parseGatewayConfig({ server: { port: 1.5 } })).toThrow(/server\.port/);
  });

  it("accepts port 0 as an ephemeral pick", () => {
    expect(parseGatewayConfig({ server: { port: 0 } }).server.port).toBe(0);
  });

  it("rejects a non-string bind entry", () => {
    expect(() => parseGatewayConfig({ server: { bind: [8080] } })).toThrow(/server\.bind/);
  });
});

describe("tls", () => {
  it("parses cert/key and defaults to TLS 1.2 with reload", () => {
    const cfg = parseGatewayConfig({ tls: { certFile: "/c.pem", keyFile: "/k.pem" } });
    expect(cfg.tls).toEqual({ certFile: "/c.pem", keyFile: "/k.pem", minVersion: "1.2", reloadOnChange: true });
  });

  it("requires both files", () => {
    expect(() => parseGatewayConfig({ tls: { certFile: "/c.pem" } })).toThrow(/tls\.keyFile/);
    expect(() => parseGatewayConfig({ tls: { keyFile: "/k.pem" } })).toThrow(/tls\.certFile/);
  });

  it("rejects an unknown minVersion", () => {
    expect(() => parseGatewayConfig({ tls: { certFile: "/c", keyFile: "/k", minVersion: "1.1" } })).toThrow(/minVersion/);
  });
});

describe("access", () => {
  it("validates CIDRs", () => {
    expect(() => validateCidr("192.168.0.0/16")).not.toThrow();
    expect(() => validateCidr("::1/128")).not.toThrow();
    expect(() => validateCidr("192.168.0.0/33")).toThrow();
    expect(() => validateCidr("not-a-cidr")).toThrow();
    expect(() => validateCidr("::1/129")).toThrow();
  });

  it("rejects short tokens", () => {
    expect(() => parseGatewayConfig({ access: { tokens: ["short"] } })).toThrow(/at least 16/);
    expect(() => parseGatewayConfig({ access: { tokens: ["0123456789abcdef"] } })).not.toThrow();
  });
});

describe("egress", () => {
  it("accepts socks5 and socks5h URLs", () => {
    expect(validateSocks5Url("socks5://127.0.0.1:1080").port).toBe("1080");
    expect(validateSocks5Url("socks5h://proxy.example:9050").hostname).toBe("proxy.example");
  });

  it("rejects http, https, socks4 and credentials (A-01)", () => {
    for (const bad of [
      "http://127.0.0.1:1080",
      "https://127.0.0.1:1080",
      "socks4://127.0.0.1:1080",
      "socks5://user:pass@127.0.0.1:1080",
      "socks5://127.0.0.1",
      "not-a-url",
    ]) {
      expect(() => validateSocks5Url(bad)).toThrow(GatewayConfigError);
    }
  });

  it("rejects failClosed: false outright (R-06)", () => {
    expect(() =>
      parseGatewayConfig({ egress: { socks5: "socks5://127.0.0.1:1080", failClosed: false } }),
    ).toThrow(/failClosed/);
  });

  it("parses pool defaults", () => {
    const cfg = parseGatewayConfig({ egress: { socks5: "socks5://127.0.0.1:1080" } });
    expect(cfg.egress).toEqual({
      socks5: "socks5://127.0.0.1:1080",
      failClosed: true,
      pool: { maxIdle: 32, idleMs: 60_000 },
    });
  });
});

describe("models / alias table (ADR-003)", () => {
  it("normalizes alias keys to lowercase and trims", () => {
    const cfg = parseGatewayConfig({ models: { aliases: { " Claude-Opus-5-5 ": " glm-5.3-flash " } } });
    expect(cfg.models.aliases).toEqual({ "claude-opus-5-5": "glm-5.3-flash" });
  });

  it("rejects self-mapping and empty targets", () => {
    expect(() => parseGatewayConfig({ models: { aliases: { "glm-5.3-flash": "GLM-5.3-FLASH" } } })).toThrow(/itself/);
    expect(() => parseGatewayConfig({ models: { aliases: { x: "  " } } })).toThrow(/target/);
  });

  it("validates stats windows", () => {
    expect(() => parseGatewayConfig({ stats: { windows: [50, 100] } })).not.toThrow();
    expect(() => parseGatewayConfig({ stats: { windows: [] } })).toThrow(/stats\.windows/);
    expect(() => parseGatewayConfig({ stats: { windows: [0] } })).toThrow(/stats\.windows/);
  });
});

describe("egress.caFile", () => {
  it("accepts an optional CA file path", () => {
    const cfg = parseGatewayConfig({ egress: { socks5: "socks5://127.0.0.1:1080", caFile: "/etc/ca.pem" } });
    expect(cfg.egress?.caFile).toBe("/etc/ca.pem");
  });
  it("rejects an empty CA path", () => {
    expect(() => parseGatewayConfig({ egress: { socks5: "socks5://127.0.0.1:1080", caFile: "  " } })).toThrow(/caFile/);
  });
});
