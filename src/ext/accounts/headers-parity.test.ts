import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AccountStore } from "./store.js";
import { AccountPool } from "./pool.js";

/**
 * The coding-plan gate rejects a request that carries only the auth pair. This
 * test pins the full required header set on the pool's real output, so a
 * future simplification back to "x-api-key + authorization" fails here rather
 * than as blanket 401 `auth_failed` in production.
 */
const REQUIRED = [
  "HTTP-Referer",
  "User-Agent",
  "X-Title",
  "X-Release-Channel",
  "X-Client-Language",
  "X-Client-Timezone",
  "X-ZCode-Agent",
  "X-Os-Category",
  "x-request-id",
  "x-zcode-trace-id",
  "x-query-id",
  "x-session-id",
  "x-zcode-session-type",
  "anthropic-version",
  "authorization",
] as const;

describe("upstream header parity (auth_failed regression)", () => {
  it("pool headers carry every header the coding-plan gate needs", async () => {
    const root = mkdtempSync(join(tmpdir(), "gw-hdr-"));
    try {
      const store = new AccountStore({ root, seed: "s" });
      const a = store.create("acc");
      await store.saveCredential(a.id, { apiKey: "key", secret: "sec", provider: "zai" });
      const pool = new AccountPool({
        store,
        proxyIdentity: { appVersion: "4.0.0", sourceTitle: "zcode-proxy", refererOrigin: "https://zcode.z.ai" },
      });
      const acc = pool.get(a.id)!;
      const h = await pool.headersFor(acc, "glm-5.3-flash");
      const lower = new Map(Object.keys(h).map((k) => [k.toLowerCase(), h[k]]));
      for (const name of REQUIRED) {
        expect(lower.has(name.toLowerCase())).toBe(true);
      }
      // The auth pair uses the two-part credential string.
      expect(h["x-api-key"]).toBe("key.sec");
      expect(h["authorization"]).toBe("Bearer key.sec");
      // The per-account device id rides along for the billing plane.
      expect(h["X-Device-Mid"]).toBe(a.deviceId);
      // User-Agent keeps the ai-sdk suffix the bundle merges in.
      expect(h["User-Agent"]).toMatch(/ai-sdk\/anthropic/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("two accounts get distinct trace and device ids", async () => {
    const root = mkdtempSync(join(tmpdir(), "gw-hdr2-"));
    try {
      const store = new AccountStore({ root, seed: "s" });
      const a = store.create("a");
      const b = store.create("b");
      await store.saveCredential(a.id, { accessToken: "ta" });
      await store.saveCredential(b.id, { accessToken: "tb" });
      const pool = new AccountPool({ store });
      const ha = await pool.headersFor(pool.get(a.id)!, "m");
      const hb = await pool.headersFor(pool.get(b.id)!, "m");
      expect(ha["X-Device-Mid"]).not.toBe(hb["X-Device-Mid"]);
      expect(ha["x-session-id"]).not.toBe(hb["x-session-id"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
