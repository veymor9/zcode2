/**
 * Per-account identity: headers for the upstream request (ADR-004, F-16).
 *
 * The client's own credential and identity fields never reach the upstream;
 * every header here is rebuilt from the chosen account.
 *
 * IMPORTANT (2026-11-29): a bare `x-api-key` + `authorization` pair is NOT
 * enough for the coding-plan gate. The upstream expects the fork's full LLM
 * header set — identity headers (`HTTP-Referer`, `User-Agent`, `X-Title`,
 * `X-ZCode-Agent`, …), zcode trace headers (`x-request-id`, `x-session-id`,
 * `x-zcode-trace-id`, `x-query-id`) and, on coding-plan, a V4 client
 * signature. Sending only the auth pair is what produced blanket 401
 * `auth_failed` on every account. This module therefore mirrors
 * `src/proxy/upstream.ts` (`buildAuthHeaders` + `buildTraceHeaders`).
 */

import { randomUUID } from "node:crypto";
import type { StoredCredential } from "./types.js";
import { buildLlmIdentityHeaders } from "../../proxy/identity.js";
import { credentialString, type Credential } from "../../auth/types.js";
import type { ProxyIdentity } from "../../config/types.js";

export interface AccountIdentity {
  accountId: string;
  deviceId: string;
}

const ANTHROPIC_VERSION = "2023-06-01";

/**
 * Map the gateway's stored credential onto the fork's `Credential`, so the
 * header builder and the signer use exactly the same values the fork would.
 * `apiKey`/`secret` (two-part) sign normally; a single `accessToken`/`jwt`
 * yields a credential without a separator, which the signer skips (fail-open,
 * same as the fork's rule).
 */
export function toForkCredential(credential: StoredCredential): Credential {
  const token = credential.jwt ?? credential.accessToken;
  const apiKeyRaw = typeof credential["apiKey"] === "string" ? credential["apiKey"] : undefined;
  const secret = typeof credential["secret"] === "string" ? credential["secret"] : undefined;
  const apiKey = apiKeyRaw ?? token;
  if (!apiKey) throw new Error("credential has no token");
  return {
    apiKey,
    ...(secret !== undefined ? { secret } : {}),
    provider: credential.provider === "zai_cn" ? "zai_cn" : "zai",
    ...(credential.jwt !== undefined ? { jwt: credential.jwt } : {}),
    ...(typeof credential.oauthAccessToken === "string" ? { oauthAccessToken: credential.oauthAccessToken } : {}),
  };
}

export interface AccountHeaderInput {
  credential: StoredCredential;
  identity: AccountIdentity;
  resolvedModel: string;
  /** Fork identity (app version, referer, title, device mid). Passed through. */
  proxyIdentity: ProxyIdentity;
}

/**
 * The exact header set the fork sends for an Anthropic-format coding-plan
 * request, rebuilt from the account. `extra` lets the caller add the V4
 * signature headers after signing.
 */
export function buildAccountHeaders(input: AccountHeaderInput, extra?: Record<string, string>): Record<string, string> {
  const { credential, resolvedModel, proxyIdentity } = input;
  const forkCred = toForkCredential(credential);
  const credStr = credentialString(forkCred);

  const headers: Record<string, string> = {
    ...buildLlmIdentityHeaders(proxyIdentity),
    // Trace headers the upstream (and the signer) require.
    "x-request-id": randomUUID(),
    "x-zcode-session-type": "main",
    "x-zcode-trace-id": randomUUID(),
    "x-query-id": randomUUID(),
    "x-session-id": randomUUID(),
    // Bundle `Cm`/`k0o`: the anthropic SDK merges its identity into the UA.
    "content-type": "application/json",
    "accept-encoding": "gzip",
    "anthropic-version": ANTHROPIC_VERSION,
    "x-target-model": resolvedModel,
  };
  headers["User-Agent"] = `${headers["User-Agent"]} ai-sdk/anthropic/3.0.81`;
  // The fork's LLM builder deliberately omits X-Device-Mid; the gateway keeps
  // it per account because Z.AI's billing/identity planes tie usage to it.
  if (proxyIdentity.deviceMid) headers["X-Device-Mid"] = proxyIdentity.deviceMid;

  if (credential.jwt) {
    headers["authorization"] = `Bearer ${credential.jwt}`;
  } else {
    headers["x-api-key"] = credStr;
    headers["authorization"] = `Bearer ${credStr}`;
  }
  return { ...headers, ...(extra ?? {}) };
}

/**
 * Rewrite `metadata.user_id` so the per-account session id is stable for a
 * given (account, session) pair and does not correlate across accounts
 * (ADR-004). The original payload shape is preserved; only the ids change.
 */
export function rewriteMetadataUserId(
  body: Record<string, unknown>,
  identity: AccountIdentity,
  sessionId: string,
  hash: (s: string) => string,
): Record<string, unknown> {
  const meta = body["metadata"];
  if (typeof meta !== "object" || meta === null) return body;
  const m = meta as Record<string, unknown>;
  const userId = m["user_id"];
  const accountSession = hash(`${identity.accountId}:${sessionId}`).slice(0, 32);
  if (typeof userId === "string") {
    // The SDK convention is a JSON blob inside user_id; keep the shape, replace ids.
    m["user_id"] = userId.replace(/device_id["']?\s*:\s*["'][^"']*["']/i, `device_id:"${identity.deviceId}"`);
    m["gw_session"] = accountSession;
    return body;
  }
  if (typeof userId === "object" && userId !== null) {
    const u = userId as Record<string, unknown>;
    u["device_id"] = identity.deviceId;
    u["gw_session"] = accountSession;
    return body;
  }
  m["user_id"] = { device_id: identity.deviceId, gw_session: accountSession };
  return body;
}
