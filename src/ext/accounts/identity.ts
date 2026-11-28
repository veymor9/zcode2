/**
 * Per-account identity: headers for the upstream request (ADR-004, F-16).
 *
 * The client's own credential and identity fields never reach the upstream;
 * every header here is rebuilt from the chosen account.
 */

import type { StoredCredential } from "./types.js";

export interface AccountIdentity {
  accountId: string;
  deviceId: string;
}

const ANTHROPIC_VERSION = "2023-06-01";

/** Headers the fork's upstream builder would send, rebuilt for an account. */
export function buildAccountHeaders(
  credential: StoredCredential,
  identity: AccountIdentity,
  resolvedModel: string,
): Record<string, string> {
  const token = credential.jwt ?? credential.accessToken;
  if (!token) throw new Error(`account ${identity.accountId}: credential has no token`);
  return {
    "x-api-key": token,
    authorization: `Bearer ${token}`,
    "anthropic-version": ANTHROPIC_VERSION,
    "content-type": "application/json",
    "accept-encoding": "gzip",
    "user-agent": "ZCode/4.9.1 ai-sdk/anthropic/3.0.81",
    "x-device-mid": identity.deviceId,
    "x-target-model": resolvedModel,
  };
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
