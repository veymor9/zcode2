/**
 * Alias resolution and model discovery data (ADR-003, §6.1/§6.2).
 *
 * Pure functions only: the resolver is called at admission, before scheduling,
 * so queue, affinity and cache decisions all see the resolved model.
 */

import type { GatewayModelsConfig } from "../config/gateway-config.js";

export type AliasOutcome = "alias_hit" | "alias_pattern_hit" | "passthrough" | "default_fallback";

export interface AliasDecision {
  /** The model string after resolution (what goes upstream). */
  resolved: string;
  /** The model string the client sent, verbatim (may be undefined). */
  requested: string | undefined;
  outcome: AliasOutcome;
  /** True when `resolved !== requested` after normalization. */
  rewritten: boolean;
}

/**
 * Normalize a model id for lookup (RQ-03):
 *  - trim,
 *  - strip a trailing `[<n>m]` context-window suffix (e.g. `claude-opus-5-5[1m]`),
 *  - strip a trailing `-YYYYMMDD` date stamp,
 *  - lowercase.
 */
export function normalizeModelId(raw: string): string {
  let s = raw.trim().toLowerCase();
  s = s.replace(/\[[0-9]+m\]$/, "");
  s = s.replace(/-\d{8}$/, "");
  return s;
}

interface CompiledAlias {
  key: string;
  target: string;
  glob: boolean;
}

export interface AliasTable {
  /** Non-glob keys, exact-match map (normalized key -> target). */
  exact: Map<string, string>;
  /** Glob keys in declaration order. `*` matches any run of characters. */
  globs: CompiledAlias[];
  /** Normalized targets + default, for pass-through recognition. */
  knownTargets: Set<string>;
  defaultModel: string;
}

export function compileAliasTable(cfg: GatewayModelsConfig): AliasTable {
  const exact = new Map<string, string>();
  const globs: CompiledAlias[] = [];
  const knownTargets = new Set<string>([normalizeModelId(cfg.default)]);
  for (const [key, target] of Object.entries(cfg.aliases)) {
    const nk = normalizeModelId(key);
    const nt = normalizeModelId(target);
    knownTargets.add(nt);
    if (nk.includes("*")) {
      globs.push({ key: nk, target, glob: true });
    } else {
      exact.set(nk, target);
    }
  }
  return { exact, globs, knownTargets, defaultModel: cfg.default };
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

const globCache = new Map<string, RegExp>();

function matchesGlob(glob: string, value: string): boolean {
  let re = globCache.get(glob);
  if (!re) {
    re = globToRegExp(glob);
    globCache.set(glob, re);
  }
  return re.test(value);
}

/**
 * Resolution decision table (§6.1 / ADR-003), evaluated top to bottom:
 *  1. exact alias key                      -> alias_hit
 *  2. first glob key in declaration order  -> alias_pattern_hit
 *  3. equals an alias target or default     -> passthrough
 *  4. missing/empty/non-string/anything else -> default_fallback
 */
export function resolveModel(raw: unknown, table: AliasTable): AliasDecision {
  const requested = typeof raw === "string" ? raw : undefined;
  const normalized = requested !== undefined && requested.trim().length > 0 ? normalizeModelId(requested) : "";
  if (normalized.length > 0) {
    const exact = table.exact.get(normalized);
    if (exact !== undefined) {
      return { resolved: exact, requested, outcome: "alias_hit", rewritten: exact !== requested };
    }
    for (const g of table.globs) {
      if (matchesGlob(g.key, normalized)) {
        return { resolved: g.target, requested, outcome: "alias_pattern_hit", rewritten: g.target !== requested };
      }
    }
    if (table.knownTargets.has(normalized)) {
      return { resolved: normalized, requested, outcome: "passthrough", rewritten: normalized !== requested };
    }
  }
  return { resolved: table.defaultModel, requested, outcome: "default_fallback", rewritten: table.defaultModel !== requested };
}

/** Discovery list for GET /v1/models (ADR-002): default first, then alias keys, then targets. */
export function advertisedModelIds(cfg: GatewayModelsConfig): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (id: string): void => {
    const key = id.trim().toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(id);
  };
  push(cfg.default);
  for (const [key, target] of Object.entries(cfg.aliases)) {
    if (!key.includes("*")) push(key);
    push(target);
  }
  return out;
}

/**
 * If `echoRequestedModel` is on, rewrite the model in a non-streaming response
 * body and in streaming `message_start` events (ADR-003). Returns the same
 * object when nothing changed; callers use that identity to skip re-serializing.
 */
export function echoModelInBody<T>(body: T, requested: string | undefined, echo: boolean): T {
  if (!echo || requested === undefined || typeof body !== "object" || body === null) return body;
  const obj = body as Record<string, unknown>;
  if (obj["type"] === "message_start" && typeof obj["message"] === "object" && obj["message"] !== null) {
    const message = obj["message"] as Record<string, unknown>;
    if (message["model"] !== requested) {
      return { ...obj, message: { ...message, model: requested } } as unknown as T;
    }
    return body;
  }
  if (obj["type"] === "message" && "model" in obj && obj["model"] !== requested) {
    return { ...obj, model: requested } as unknown as T;
  }
  return body;
}
