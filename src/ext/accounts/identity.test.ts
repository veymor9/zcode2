import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { buildAccountHeaders, rewriteMetadataUserId } from "./identity.js";

const hash = (s: string): string => createHash("sha256").update(s).digest("hex");
const identity = { accountId: "acc1", deviceId: "dev-1111" };

describe("buildAccountHeaders (ADR-004)", () => {
  it("uses the credential token for both auth headers and the account device id", () => {
    const h = buildAccountHeaders({ accessToken: "tok" }, identity, "glm-5.3-flash");
    expect(h["x-api-key"]).toBe("tok");
    expect(h["authorization"]).toBe("Bearer tok");
    expect(h["x-device-mid"]).toBe("dev-1111");
    expect(h["anthropic-version"]).toBe("2023-06-01");
    expect(h["x-target-model"]).toBe("glm-5.3-flash");
  });

  it("prefers the start-plan JWT when present", () => {
    const h = buildAccountHeaders({ accessToken: "api", jwt: "jwt-token" }, identity, "glm-5.3-flash");
    expect(h["x-api-key"]).toBe("jwt-token");
    expect(h["authorization"]).toBe("Bearer jwt-token");
  });

  it("throws when the credential has no token", () => {
    expect(() => buildAccountHeaders({}, identity, "m")).toThrow(/no token/);
  });
});

describe("rewriteMetadataUserId (cache determinism)", () => {
  it("is deterministic for the same account and session", () => {
    const body = { metadata: { user_id: { device_id: "client", session: "s" } } };
    const a = rewriteMetadataUserId(structuredClone(body), identity, "sess-1", hash);
    const b = rewriteMetadataUserId(structuredClone(body), identity, "sess-1", hash);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect((a.metadata as Record<string, unknown>).user_id).toMatchObject({ device_id: "dev-1111" });
  });

  it("differs across accounts for the same session (no cross-account correlation)", () => {
    const body = () => ({ metadata: { user_id: { device_id: "c" } } });
    const a = rewriteMetadataUserId(body(), identity, "sess-1", hash);
    const b = rewriteMetadataUserId(body(), { accountId: "acc2", deviceId: "dev-2222" }, "sess-1", hash);
    const sa = ((a.metadata as Record<string, unknown>).user_id as Record<string, unknown>).gw_session;
    const sb = ((b.metadata as Record<string, unknown>).user_id as Record<string, unknown>).gw_session;
    expect(sa).not.toBe(sb);
  });

  it("preserves a string user_id shape and replaces the device id inside it", () => {
    const body = { metadata: { user_id: '{"device_id":"client-dev","account":"x"}' } };
    const out = rewriteMetadataUserId(body, identity, "s", hash);
    expect((out.metadata as Record<string, unknown>).user_id).toContain('device_id:"dev-1111"');
  });

  it("creates user_id when metadata exists but user_id does not", () => {
    const out = rewriteMetadataUserId({ metadata: {} }, identity, "s", hash);
    expect((out.metadata as Record<string, unknown>).user_id).toMatchObject({ device_id: "dev-1111" });
  });

  it("leaves a body without metadata untouched", () => {
    const body = { model: "m" };
    expect(rewriteMetadataUserId(body, identity, "s", hash)).toBe(body);
  });
});
