/** Account store and gateway types (ADR-009, ADR-010). */

/**
 * Credential shape compatible with the fork's `src/auth/types.ts` Credential:
 * the gateway stores the same fields so the fork's OAuth flow can fill it.
 */
export interface StoredCredential {
  /** Provider API key / access token the upstream expects. */
  accessToken?: string;
  /** Start-plan JWT (zcode.z.ai). */
  jwt?: string;
  /** Refresh token, when the flow issues one. */
  refreshToken?: string;
  /** Expiry epoch ms, when known. */
  expiresAt?: number;
  /** Which provider chain this credential belongs to. */
  provider?: string;
  /** Free-form extras the fork's flow may add. */
  [key: string]: unknown;
}

export interface AccountIndexEntry {
  id: string;
  label: string;
  enabled: boolean;
  solo: boolean;
  createdAt: number;
  deviceId: string;
  /** Dispatch preference when quota is unknown: higher wins (default 0). */
  priority?: number;
  /**
   * Per-account SOCKS5 egress URL (`socks5h://host:port`). When absent the
   * account uses `gateway.egress.socks5`. Different upstream rate-limit
   * buckets often key on the exit IP, so one proxy per account is the normal
   * way to spread load.
   */
  socks5?: string;
}

export interface AccountIndex {
  version: 1;
  accounts: AccountIndexEntry[];
}

export type AccountStateName = "active" | "cooling" | "exhausted" | "auth_failed" | "unhealthy" | "disabled";

export interface AccountState {
  state: AccountStateName;
  /** Reason code (never a secret). */
  reason: string;
  changedAt: number;
  /** Consecutive network/5xx failures for the circuit breaker. */
  failures: number;
  totalRequests: number;
  /** Earliest known recovery time (epoch ms), when cooling/exhausted. */
  retryAt?: number;
}
