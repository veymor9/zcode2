import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { buildAccountHeaders, rewriteMetadataUserId, toForkCredential } from "./identity.js";

const hash = (s: string): string => createHash("sha256").update(s).digest("hex");
const identity = { accountId: "acc1", deviceId: "dev-1111" };
const proxyIdentity = { appVersion: "4.0.0", sourceTitle: "zcode-proxy", refererOrigin: "https://zcode.z.ai" };

describe("buildAccountHeaders (ADR-004)", () => {
  const build = (cred: Record<string, unknown>, model = "glm-5.3-flash") =>
    buildAccountHeaders({ credential: cred, identity, resolvedModel: model, proxyIdentity });

  it("sends the fork's full LLM header set, not just the auth pair", () => {
    const h = build({ accessToken: "tok" });
    expect(h["x-api-key"]).toBe("tok");
    expect(h["authorization"]).toBe("Bearer tok");
    expect(h["anthropic-version"]).toBe("2023-06-01");
    expect(h["x-target-model"]).toBe("glm-5.3-flash");
    // Identity headers the coding-plan gate looks for.
    expect(h["HTTP-Referer"]).toBe("https://zcode.z.ai");
    expect(h["X-Title"]).toContain("zcode-proxy");
    expect(h["X-ZCode-Agent"]).toBe("glm");
    expect(h["User-Agent"]).toStartWith("ZCode/4.0.0 ai-sdk/anthropic/");
    // Trace headers the signer and the gate require.
    expect(h["x-request-id"]).toBeTruthy();
    expect(h["x-session-id"]).toBeTruthy();
    expect(h["x-zcode-trace-id"]).toBeTruthy();
    expect(h["x-query-id"]).toBeTruthy();
    // The account device mid rides on the identity object.
    expect(h["X-Device-Mid"]).toBeUndefined(); // LLM plane never sends it unless deviceMid set
  });

  it("uses the account device id as X-Device-Mid when identity supplies one", () => {
    const h = buildAccountHeaders({
      credential: { accessToken: "t" },
      identity,
      resolvedModel: "m",
      proxyIdentity: { ...proxyIdentity, deviceMid: "dev-1111" },
    });
    expect(h["X-Device-Mid"]).toBe("dev-1111");
  });

  it("prefers the start-plan JWT when present", () => {
    const h = build({ accessToken: "api", jwt: "jwt-token" });
    expect(h["authorization"]).toBe("Bearer jwt-token");
    expect(h["x-api-key"]).toBeUndefined();
  });

  it("uses the two-part apiKey.secret for coding-plan credentials", () => {
    const h = build({ apiKey: "key", secret: "s3cr3t", provider: "zai" });
    expect(h["x-api-key"]).toBe("key.s3cr3t");
    expect(h["authorization"]).toBe("Bearer key.s3cr3t");
  });

  it("throws when the credential has no token", () => {
    expect(() => build({})).toThrow(/no token/);
  });

  it("lets the caller add signature headers", () => {
    const h = buildAccountHeaders(
      { credential: { apiKey: "k", secret: "s" }, identity, resolvedModel: "m", proxyIdentity },
      { "x-client-sig": "sig", "x-client-ts": "1" },
    );
    expect(h["x-client-sig"]).toBe("sig");
    expect(h["x-client-ts"]).toBe("1");
  });
});

describe("toForkCredential", () => {
  it("keeps a two-part key and the provider", () => {
    expect(toForkCredential({ apiKey: "id", secret: "sec", provider: "zai_cn" })).toMatchObject({
      apiKey: "id",
      secret: "sec",
      provider: "zai_cn",
    });
  });

  it("folds a bare accessToken into apiKey", () => {
    expect(toForkCredential({ accessToken: "tok" })).toMatchObject({ apiKey: "tok", provider: "zai" });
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
