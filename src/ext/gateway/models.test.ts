import { describe, expect, it } from "bun:test";
import { modelGetResponse, modelsListResponse, parseModelsQuery } from "./models.js";
import { parseGatewayConfig } from "../config/gateway-config.js";

const cfg = parseGatewayConfig({
  models: {
    default: "glm-5.3-flash",
    aliases: { "claude-opus-5-5": "glm-5.3-flash", "claude-sonnet-5-5": "glm-5.3", "claude-haiku-5-5": "glm-5.3" },
  },
}).models;

describe("GET /v1/models (§6.2, T-02)", () => {
  it("returns the Anthropic list schema with default first", () => {
    const { status, body } = modelsListResponse(cfg, {});
    expect(status).toBe(200);
    const b = body as { data: Array<{ id: string; type: string; created_at: string; capabilities: null }>; first_id: string; last_id: string; has_more: boolean };
    expect(b.data.map((m) => m.id)).toEqual(["glm-5.3-flash", "claude-opus-5-5", "claude-sonnet-5-5", "glm-5.3", "claude-haiku-5-5"]);
    expect(b.data[0]!.type).toBe("model");
    expect(b.data[0]!.created_at).toBe("2026-01-01T00:00:00Z");
    expect(b.data[0]!.capabilities).toBeNull();
    expect(b.first_id).toBe("glm-5.3-flash");
    expect(b.has_more).toBe(false);
  });

  it("paginates with limit", () => {
    const { body } = modelsListResponse(cfg, { limit: 2 });
    const b = body as { data: Array<{ id: string }>; has_more: boolean; last_id: string };
    expect(b.data.map((m) => m.id)).toEqual(["glm-5.3-flash", "claude-opus-5-5"]);
    expect(b.has_more).toBe(true);
    expect(b.last_id).toBe("claude-opus-5-5");
  });

  it("paginates with after_id and before_id", () => {
    const after = modelsListResponse(cfg, { after_id: "claude-opus-5-5" }).body as { data: Array<{ id: string }> };
    expect(after.data.map((m) => m.id)[0]).toBe("claude-sonnet-5-5");
    const before = modelsListResponse(cfg, { before_id: "claude-sonnet-5-5" }).body as { data: Array<{ id: string }> };
    expect(before.data.map((m) => m.id)).toEqual(["glm-5.3-flash", "claude-opus-5-5"]);
  });

  it("404s an unknown cursor", () => {
    expect(modelsListResponse(cfg, { after_id: "nope" }).status).toBe(404);
  });

  it("lifecycle filter excluding active yields an empty page", () => {
    const b = modelsListResponse(cfg, { lifecycle: "retired" }).body as { data: unknown[] };
    expect(b.data).toEqual([]);
    const active = modelsListResponse(cfg, { lifecycle: "active" }).body as { data: unknown[] };
    expect(active.data.length).toBeGreaterThan(0);
  });

  it("every advertised id is retrievable individually", () => {
    const list = modelsListResponse(cfg, {}).body as { data: Array<{ id: string }> };
    for (const m of list.data) {
      const { status, body } = modelGetResponse(cfg, m.id);
      expect(status).toBe(200);
      expect((body as { id: string }).id).toBe(m.id);
    }
  });

  it("404s an unknown model id in the Anthropic envelope", () => {
    const { status, body } = modelGetResponse(cfg, "gpt-4");
    expect(status).toBe(404);
    expect((body as { error: { type: string } }).error.type).toBe("not_found_error");
  });
});

describe("parseModelsQuery", () => {
  it("parses valid combinations", () => {
    expect(parseModelsQuery("?limit=5")).toEqual({ query: { limit: 5 } });
    expect(parseModelsQuery("?after_id=x")).toEqual({ query: { after_id: "x" } });
    expect(parseModelsQuery("")).toEqual({ query: {} });
  });

  it("rejects bad values", () => {
    expect(parseModelsQuery("?limit=0")).toHaveProperty("error");
    expect(parseModelsQuery("?limit=abc")).toHaveProperty("error");
    expect(parseModelsQuery("?before_id=a&after_id=b")).toHaveProperty("error");
  });
});
