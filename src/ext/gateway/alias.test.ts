import { describe, expect, it } from "bun:test";
import {
  advertisedModelIds,
  compileAliasTable,
  echoModelInBody,
  normalizeModelId,
  resolveModel,
} from "./alias.js";
import { parseGatewayConfig } from "../config/gateway-config.js";

const table = (aliases: Record<string, string>, def = "glm-5.3-flash") =>
  compileAliasTable(parseGatewayConfig({ models: { aliases, default: def } }).models);

describe("normalizeModelId (RQ-03)", () => {
  it("strips context suffixes and date stamps, trims and lowercases", () => {
    expect(normalizeModelId("  Claude-Opus-5-5 ")).toBe("claude-opus-5-5");
    expect(normalizeModelId("claude-opus-5-5[1m]")).toBe("claude-opus-5-5");
    expect(normalizeModelId("claude-sonnet-4-5-20250929")).toBe("claude-sonnet-4-5");
    expect(normalizeModelId("claude-haiku-4-5-20251001[1m]")).toBe("claude-haiku-4-5");
  });

  it("leaves other ids alone", () => {
    expect(normalizeModelId("glm-5.3-flash")).toBe("glm-5.3-flash");
  });
});

describe("resolveModel — decision table rows 1..4 (T-01)", () => {
  const t = table({ "claude-opus-5-5": "glm-5.3-flash", "claude-*": "glm-5.3" });

  it("row 1: exact alias key", () => {
    expect(resolveModel("claude-opus-5-5", t)).toEqual({
      resolved: "glm-5.3-flash", requested: "claude-opus-5-5", outcome: "alias_hit", rewritten: true,
    });
  });

  it("row 1: case-insensitive and decoration-tolerant", () => {
    expect(resolveModel("CLAUDE-OPUS-5-5[1m]", t).outcome).toBe("alias_hit");
    expect(resolveModel("claude-opus-5-5-20250101", t).outcome).toBe("alias_hit");
  });

  it("row 2: first glob match in declaration order", () => {
    const d = resolveModel("claude-sonnet-9", t);
    expect(d.outcome).toBe("alias_pattern_hit");
    expect(d.resolved).toBe("glm-5.3");
  });

  it("row 3: a target passes through unchanged", () => {
    expect(resolveModel("glm-5.3-flash", t)).toMatchObject({ outcome: "passthrough", resolved: "glm-5.3-flash" });
    expect(resolveModel("glm-5.3", t)).toMatchObject({ outcome: "passthrough", resolved: "glm-5.3" });
  });

  it("row 4: missing, empty, non-string and unknown go to default", () => {
    for (const bad of [undefined, null, 42, "", "   ", "gpt-5"]) {
      const d = resolveModel(bad, t);
      expect(d.outcome).toBe("default_fallback");
      expect(d.resolved).toBe("glm-5.3-flash");
    }
  });

  it("glob declaration order wins", () => {
    const ordered = table({ "claude-haiku-*": "first", "claude-*": "second" });
    expect(resolveModel("claude-haiku-9", ordered).resolved).toBe("first");
    expect(resolveModel("claude-opus-9", ordered).resolved).toBe("second");
  });

  it("glob special characters are escaped", () => {
    const dotted = table({ "glm-5.3-*": "target" });
    expect(resolveModel("glm-5x3-flash", dotted).outcome).toBe("default_fallback");
    expect(resolveModel("glm-5.3-flash", dotted).outcome).toBe("alias_pattern_hit");
  });

  it("globs never match a decorated-suffix remnant", () => {
    const g = table({ "claude-*": "glm-5.3" });
    expect(resolveModel("claude-opus-5-5[1m]", g).outcome).toBe("alias_pattern_hit");
  });
});

describe("advertisedModelIds (§6.2 / ADR-002)", () => {
  it("is default first, then alias keys, then targets, deduplicated", () => {
    const cfg = parseGatewayConfig({
      models: {
        default: "glm-5.3-flash",
        aliases: {
          "claude-opus-5-5": "glm-5.3-flash",
          "claude-sonnet-5-5": "glm-5.3",
          "claude-*": "glm-5.3",
        },
      },
    }).models;
    expect(advertisedModelIds(cfg)).toEqual([
      "glm-5.3-flash",
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "glm-5.3",
    ]);
  });

  it("every advertised id round-trips through resolveModel", () => {
    const cfg = parseGatewayConfig({
      models: { default: "glm-5.3-flash", aliases: { "claude-opus-5-5": "glm-5.3-flash", "claude-*": "glm-5.3" } },
    }).models;
    const t = compileAliasTable(cfg);
    for (const id of advertisedModelIds(cfg)) {
      const d = resolveModel(id, t);
      expect(d.outcome).not.toBe("default_fallback");
    }
  });
});

describe("echoModelInBody (ADR-003)", () => {
  const msg = { id: "m", type: "message", model: "glm-5.3-flash", content: [] };
  const start = { type: "message_start", message: { ...msg } };

  it("returns the same object when echo is off or requested is undefined", () => {
    expect(echoModelInBody(msg, "claude-opus-5-5", false)).toBe(msg);
    expect(echoModelInBody(msg, undefined, true)).toBe(msg);
  });

  it("rewrites a non-streaming message body", () => {
    const out = echoModelInBody(msg, "claude-opus-5-5", true);
    expect(out.model).toBe("claude-opus-5-5");
    expect(out).not.toBe(msg);
  });

  it("rewrites the message inside message_start", () => {
    const out = echoModelInBody(start, "claude-opus-5-5", true) as typeof start;
    expect(out.message.model).toBe("claude-opus-5-5");
    expect(start.message.model).toBe("glm-5.3-flash");
  });

  it("leaves unrelated bodies untouched", () => {
    const ping = { type: "ping" };
    expect(echoModelInBody(ping, "claude-opus-5-5", true)).toBe(ping);
    expect(echoModelInBody("text" as unknown, "x", true)).toBe("text" as unknown);
  });
});
