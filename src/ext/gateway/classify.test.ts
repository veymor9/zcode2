import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { classify, deriveCacheTtlMs, type ClassificationInput } from "./classify.js";

const FIX = join(import.meta.dir, "../../../tests/fixtures/ccd");

function fixture(name: string): ClassificationInput {
  return JSON.parse(readFileSync(join(FIX, name), "utf8")) as ClassificationInput;
}

describe("classify() over sanitized fixtures (RQ-04, T-08)", () => {
  it("main turn: class main, session from metadata.user_id JSON, chain key present", () => {
    const c = classify(fixture("main-turn.json"));
    expect(c.agentKind).toBe("main");
    expect(c.sessionId).toBe("sess-001");
    expect(c.chainKey).toBe(`sess-001:${c.agentKey}`);
    expect(c.rule).toBe("default_main");
  });

  it("sub-agent turn: class subagent, explicit agent header, own chain key", () => {
    const c = classify(fixture("subagent-turn.json"));
    expect(c.agentKind).toBe("subagent");
    expect(c.rule).toBe("agent_header");
    // Different system/tools -> different agentKey than the main turn.
    const main = classify(fixture("main-turn.json"));
    expect(c.agentKey).not.toBe(main.agentKey);
  });

  it("background title call: class background", () => {
    const c = classify(fixture("background-title.json"));
    expect(c.agentKind).toBe("background");
    expect(c.rule).toBe("background_utility");
  });

  it("long-cache turn: 1h TTL derived, session from x-session-id header", () => {
    const c = classify(fixture("long-cache-turn.json"));
    expect(c.cacheTtlMs).toBe(60 * 60_000);
    expect(c.sessionId).toBe("sess-002");
  });

  it("default TTL is 5 minutes without a 1h marker", () => {
    expect(classify(fixture("main-turn.json")).cacheTtlMs).toBe(5 * 60_000);
  });
});

describe("classify() degradation", () => {
  it("an empty/unknown body degrades to main with no chain", () => {
    const c = classify({ headers: {}, body: {} });
    expect(c.agentKind).toBe("main");
    expect(c.sessionId).toBeUndefined();
    expect(c.chainKey).toBeUndefined();
    expect(c.agentKey).toMatch(/^[0-9a-f]{16}$/);
  });

  it("a subagent system prompt without a header is still detected", () => {
    const c = classify({ headers: {}, body: { system: "You are a subagent. Report back.", messages: [] } });
    expect(c.agentKind).toBe("subagent");
    expect(c.rule).toBe("system_prompt_subagent");
  });

  it("a background signal wins over an agent header", () => {
    const c = classify({ headers: { "x-agent-id": "a" }, body: { max_tokens: 32, system: "Generate a title.", messages: [] } });
    expect(c.agentKind).toBe("background");
  });

  it("deriveCacheTtlMs finds the largest breakpoint TTL", () => {
    const body = {
      system: [{ type: "text", text: "x", cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: [{ type: "text", text: "y", cache_control: { type: "ephemeral", ttl: "1h" } }] }],
    };
    expect(deriveCacheTtlMs(body)).toBe(3_600_000);
  });

  it("is deterministic for identical requests (cache identity)", () => {
    const a = classify(fixture("main-turn.json"));
    const b = classify(fixture("main-turn.json"));
    expect(a).toEqual(b);
  });
});
