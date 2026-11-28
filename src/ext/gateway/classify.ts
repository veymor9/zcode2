/**
 * Request classification (RQ-04, §6.8).
 *
 * Determines (a) the request class (main / subagent / background / other) and
 * (b) a chain key for cache affinity, from headers AND body. Table-driven and
 * tested against sanitized fixtures; unknown shapes degrade to `main` with no
 * chain (balanced pick).
 *
 * CCD-specific header names are UNVERIFIED (no live capture, Q-5); the table
 * therefore keys on the SDK-observable signals documented by Anthropic plus the
 * body, which are stable across client versions:
 *   - `metadata.user_id` (a string or object) often carries device/session ids;
 *   - the system prompt prefix and the tool set distinguish main vs sub-agent;
 *   - a small `max_tokens` with a short body and a "title"/utility system prompt
 *     marks background utility calls;
 *   - `x-stainless-*` headers identify the SDK (informational only).
 *
 * When a real capture arrives (G9), add rows here and re-record fixtures — the
 * tests already replay fixture files.
 */

import { createHash } from "node:crypto";

export type AgentKind = "main" | "subagent" | "background" | "other";

export interface ClassificationInput {
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

export interface Classification {
  agentKind: AgentKind;
  /** Absent when no stable session signal exists (=> balanced pick, no affinity). */
  sessionId?: string;
  /** Agent component of the chain key (hash of system prefix + tools). */
  agentKey: string;
  /** Full chain key = sessionId:agentKey, when a session id is known. */
  chainKey?: string;
  /** Cache TTL derived from cache_control markers (ms). */
  cacheTtlMs?: number;
  /** Whether classification matched a specific rule (for logs/TUI). */
  rule: string;
}

const H = {
  session: ["x-session-id", "x-conversation-id", "x-request-id"],
  agent: ["x-agent-id", "x-zcode-agent"],
};

function firstHeader(headers: Record<string, string>, names: string[]): string | undefined {
  for (const n of names) {
    const v = headers[n];
    if (typeof v === "string" && v.trim().length > 0) return v.trim();
  }
  return undefined;
}

function systemText(body: Record<string, unknown>): string {
  const sys = body["system"];
  if (typeof sys === "string") return sys;
  if (Array.isArray(sys)) {
    return sys
      .map((b) => (typeof b === "object" && b !== null && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : ""))
      .join("\n");
  }
  return "";
}

function toolNames(body: Record<string, unknown>): string[] {
  const tools = body["tools"];
  if (!Array.isArray(tools)) return [];
  return tools
    .map((t) => (typeof t === "object" && t !== null && typeof (t as { name?: unknown }).name === "string" ? (t as { name: string }).name : ""))
    .filter(Boolean)
    .sort();
}

/** The largest cache_control TTL found in the body (default 5 min, 1 h when requested). */
export function deriveCacheTtlMs(body: Record<string, unknown>): number {
  let ttl = 5 * 60_000;
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) { for (const n of node) visit(n); return; }
    if (typeof node !== "object" || node === null) return;
    const obj = node as Record<string, unknown>;
    const cc = obj["cache_control"];
    if (typeof cc === "object" && cc !== null) {
      const t = (cc as Record<string, unknown>)["ttl"];
      if (t === "1h" || t === 3600) ttl = Math.max(ttl, 60 * 60_000);
    }
    for (const v of Object.values(obj)) visit(v);
  };
  visit(body);
  return ttl;
}

function metadataSession(body: Record<string, unknown>): string | undefined {
  const meta = body["metadata"];
  if (typeof meta !== "object" || meta === null) return undefined;
  const uid = (meta as Record<string, unknown>)["user_id"];
  if (typeof uid === "string") {
    // The SDK convention embeds JSON; try to read session_id, else use the raw value.
    try {
      const parsed = JSON.parse(uid) as Record<string, unknown>;
      const s = parsed["session_id"] ?? parsed["sessionId"] ?? parsed["gw_session"];
      if (typeof s === "string" && s.length > 0) return s;
    } catch { /* not JSON */ }
    return uid.length >= 8 ? uid : undefined;
  }
  if (typeof uid === "object" && uid !== null) {
    const u = uid as Record<string, unknown>;
    const s = u["session_id"] ?? u["sessionId"] ?? u["gw_session"];
    if (typeof s === "string" && s.length > 0) return s;
  }
  return undefined;
}

/**
 * Small-model / utility calls: a short body with a low max_tokens and no tools,
 * or a system prompt that reads like a title/summary generator.
 */
function looksBackground(body: Record<string, unknown>): boolean {
  const maxTokens = typeof body["max_tokens"] === "number" ? body["max_tokens"] : undefined;
  const tools = toolNames(body);
  const sys = systemText(body).toLowerCase();
  const utility = /title|summar|generate a short|name this conversation/.test(sys);
  if (utility) return true;
  if (tools.length === 0 && maxTokens !== undefined && maxTokens <= 256) {
    const msgs = body["messages"];
    const short = !Array.isArray(msgs) || msgs.length <= 2;
    return short;
  }
  return false;
}

export function classify(input: ClassificationInput): Classification {
  const { headers, body } = input;
  const sys = systemText(body);
  const tools = toolNames(body);
  const agentKey = createHash("sha256").update(`${sys}\u0000${tools.join(",")}`).digest("hex").slice(0, 16);
  const cacheTtlMs = deriveCacheTtlMs(body);

  const agentHeader = firstHeader(headers, H.agent);
  const session = metadataSession(body) ?? firstHeader(headers, H.session);

  let agentKind: AgentKind = "main";
  let rule = "default_main";
  if (looksBackground(body)) {
    agentKind = "background";
    rule = "background_utility";
  } else if (agentHeader) {
    agentKind = "subagent";
    rule = "agent_header";
  } else if (/\bsub-?agent\b|you are a subagent|task tool/i.test(sys)) {
    agentKind = "subagent";
    rule = "system_prompt_subagent";
  }

  const chainBase = session ?? agentHeader;
  return {
    agentKind,
    ...(chainBase ? { sessionId: chainBase } : {}),
    agentKey,
    ...(chainBase ? { chainKey: `${chainBase}:${agentKey}` } : {}),
    cacheTtlMs,
    rule,
  };
}
