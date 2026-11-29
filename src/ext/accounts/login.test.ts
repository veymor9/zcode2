import { describe, expect, it } from "bun:test";
import { oauthLogin } from "./login.js";
import type { OAuthFlowClient, OAuthFlowStart } from "../../auth/oauth.js";

/** Minimal stand-in for the fork's poll client: authorize() never hits the network. */
function fakeClient(tokens: { accessToken: string; userId?: string; jwt?: string }): OAuthFlowClient {
  const client = {
    provider: "zai",
    async start(): Promise<OAuthFlowStart> {
      return { authorizeUrl: "https://example.invalid/auth", callbackUrl: "", state: "s" };
    },
    async complete() {
      return tokens;
    },
    async authorize(onUrl: (u: string) => void) {
      onUrl("https://example.invalid/auth");
      return tokens;
    },
  };
  return client as unknown as OAuthFlowClient;
}

function fakeResolver(cred: Record<string, unknown>) {
  return {
    async resolveCodingPlanCredential() {
      return cred;
    },
  } as never;
}

describe("gateway account login", () => {
  it("returns the resolved credential and keeps the plan jwt", async () => {
    const seen: string[] = [];
    const cred = await oauthLogin("zai", {
      client: fakeClient({ accessToken: "at-1", jwt: "jwt-1" }),
      resolver: fakeResolver({ accessToken: "key.secret", apiKey: "key", secret: "secret", provider: "zai" }),
      onAuthorize: (u) => seen.push(u),
    });
    expect(seen[0]).toContain("example.invalid");
    expect(cred).toMatchObject({ apiKey: "key", secret: "secret", jwt: "jwt-1" });
  });

  it("omits the jwt when the flow issued none", async () => {
    const cred = await oauthLogin("zai_cn", {
      client: fakeClient({ accessToken: "at-2" }),
      resolver: fakeResolver({ apiKey: "k", provider: "zai_cn" }),
      onAuthorize: () => {},
    });
    expect(cred.jwt).toBeUndefined();
  });
});
