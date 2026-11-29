/**
 * GET /v1/models and /v1/models/{id} — local, Anthropic schema (ADR-002, §6.2).
 *
 * Served without touching an account: discovery works when every account is
 * exhausted, which CCD needs at startup.
 */

import type { GatewayModelsConfig } from "../config/gateway-config.js";
import { advertisedModelIds } from "../gateway/alias.js";

const EPOCH = "2026-01-01T00:00:00Z";

export interface ModelInfo {
  type: "model";
  id: string;
  display_name: string;
  created_at: string;
  lifecycle: "active";
  capabilities: null;
  max_input_tokens: null;
  max_tokens: null;
}

function info(id: string): ModelInfo {
  return {
    type: "model",
    id,
    display_name: id,
    created_at: EPOCH,
    lifecycle: "active",
    capabilities: null,
    max_input_tokens: null,
    max_tokens: null,
  };
}

export interface ModelsListQuery {
  limit?: number;
  before_id?: string;
  after_id?: string;
  /** Comma-separated lifecycle filter; only "active" is ever served. */
  lifecycle?: string;
}

export function modelsListResponse(
  cfg: GatewayModelsConfig,
  query: ModelsListQuery,
): { status: number; body: unknown } {
  const all = advertisedModelIds(cfg);
  let items = all;

  if (query.lifecycle) {
    const stages = query.lifecycle.split(",").map((s) => s.trim()).filter(Boolean);
    if (!stages.includes("active")) {
      // We only serve active models; a filter excluding "active" yields an empty page.
      items = [];
    }
  }

  if (query.before_id) {
    const idx = items.indexOf(query.before_id);
    if (idx < 0) return { status: 404, body: notFound(query.before_id) };
    items = items.slice(0, idx);
  } else if (query.after_id) {
    const idx = items.indexOf(query.after_id);
    if (idx < 0) return { status: 404, body: notFound(query.after_id) };
    items = items.slice(idx + 1);
  }

  const limit = query.limit === undefined ? 20 : Math.min(Math.max(Math.floor(query.limit), 1), 1000);
  const page = items.slice(0, limit);
  const hasMore = items.length > page.length;
  return {
    status: 200,
    body: {
      data: page.map(info),
      first_id: page[0] ?? null,
      last_id: page.at(-1) ?? null,
      has_more: hasMore,
    },
  };
}

export function modelGetResponse(cfg: GatewayModelsConfig, id: string): { status: number; body: unknown } {
  const all = advertisedModelIds(cfg);
  if (!all.includes(id)) return { status: 404, body: notFound(id) };
  return { status: 200, body: info(id) };
}

function notFound(id: string): unknown {
  return {
    type: "error",
    error: { type: "not_found_error", message: `model: ${id}` },
    request_id: "req_gateway_models",
  };
}

/** Parse a query string into the typed query. Ignores unknown params. */
export function parseModelsQuery(search: string): { query: ModelsListQuery } | { error: string } {
  const params = new URLSearchParams(search);
  const query: ModelsListQuery = {};
  const limitRaw = params.get("limit");
  if (limitRaw !== null) {
    const n = Number(limitRaw);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) return { error: `limit: "${limitRaw}" is not a positive integer` };
    query.limit = n;
  }
  const before = params.get("before_id");
  if (before !== null) query.before_id = before;
  const after = params.get("after_id");
  if (after !== null) query.after_id = after;
  if (query.before_id && query.after_id) return { error: "before_id and after_id are mutually exclusive" };
  const lifecycle = params.get("lifecycle");
  if (lifecycle !== null) query.lifecycle = lifecycle;
  return { query };
}
