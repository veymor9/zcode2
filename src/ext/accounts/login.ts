/**
 * Account login helper for `gateway accounts add <name>`.
 *
 * Reuses the fork's own poll login and key resolver (no new auth path, no
 * CAPTCHA involvement — R-13: the gateway never calls the fork's solver).
 * The OAuth client and resolver are injectable so the CLI can be tested
 * without a network or a browser.
 */

import { createPollLoginClient, type OAuthFlowClient, type FetchFn } from "../../auth/oauth.js";
import { KeyResolver } from "../../auth/resolver.js";
import type { StoredCredential } from "../accounts/types.js";

export interface LoginDeps {
  /** Defaults to the fork's Z.AI poll login. */
  client?: OAuthFlowClient;
  /** Defaults to the fork's KeyResolver. */
  resolver?: { resolveCodingPlanCredential(...args: never[]): Promise<unknown> };
  fetchImpl?: FetchFn;
  /** Shown the authorize URL (defaults to printing + opening the browser). */
  onAuthorize?(url: string): void;
}

/**
 * Complete one Z.AI login and return the credential to store. Throws with a
 * short message on any failure; the caller creates no account in that case.
 */
export async function oauthLogin(
  provider: "zai" | "zai_cn",
  deps: LoginDeps = {},
): Promise<StoredCredential> {
  const client = deps.client ?? createPollLoginClient(provider, deps.fetchImpl);
  const result = await client.authorize((url) => {
    if (deps.onAuthorize) {
      deps.onAuthorize(url);
      return;
    }
    console.log("Open this URL to authorize (any device/browser works):\n");
    console.log(`  ${url}\n`);
    console.log("Waiting for authorization... (expires in 300s)\n");
  });
  const resolver = (deps.resolver ?? new KeyResolver(deps.fetchImpl)) as {
    resolveCodingPlanCredential(
      accessToken: string,
      p: string,
      userId?: string,
      linkedBigModel?: { customerId: string; accessToken: string },
    ): Promise<StoredCredential>;
  };
  const cred = await resolver.resolveCodingPlanCredential(
    result.accessToken,
    provider,
    result.userId,
    result.linkedBigModel,
  );
  if (result.jwt) return { ...cred, jwt: result.jwt };
  return cred;
}
