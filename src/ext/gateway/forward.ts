/**
 * Passthrough forwarder (G3). Sends an admitted `/v1/messages` request to an
 * Anthropic-format upstream through a caller-supplied transport and returns
 * the upstream response unchanged (headers filtered to the safe set).
 *
 * The transport is injected so this module never creates sockets itself (the
 * static egress guard enforces that); G4 wires the SOCKS5 dialer, G6 wraps
 * this forwarder in the scheduler.
 */

import { resolveModel, type AliasTable } from "./alias.js";

export interface UpstreamReply {
  status: number;
  headers: Record<string, string>;
  body: ReadableStream<Uint8Array>;
}

export type UpstreamTransport = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<UpstreamReply>;

export interface ForwarderOptions {
  /** e.g. `https://api.z.ai/api/anthropic` */
  baseUrl: string;
  aliases: AliasTable;
  transport: UpstreamTransport;
  /** Headers built from the chosen account credential + fork identity (G4/G5). */
  buildHeaders(requestedModel: string): Record<string, string>;
  /** Optional body transform after alias rewrite (fork's body-transformer hook). */
  transformBody?(body: string, resolvedModel: string, requested: string | undefined): string;
}

export interface ForwardInput {
  headers: Record<string, string>;
  body: Buffer;
  signal?: AbortSignal;
}

export interface ForwardOutput {
  status: number;
  headers: Record<string, string>;
  body: Buffer | ReadableStream<Uint8Array>;
  requestedModel?: string;
  resolvedModel: string;
}

/** Headers safe to return to the client (ADR-002: faithful, minus hop-by-hop). */
const RESPONSE_ALLOWLIST = new Set([
  "content-type",
  "cache-control",
  "request-id",
  "retry-after",
  "anthropic-ratelimit-requests-limit",
  "anthropic-ratelimit-requests-remaining",
  "anthropic-ratelimit-tokens-limit",
  "anthropic-ratelimit-tokens-remaining",
  "anthropic-ratelimit-input-tokens-limit",
  "anthropic-ratelimit-input-tokens-remaining",
  "anthropic-ratelimit-output-tokens-limit",
  "anthropic-ratelimit-output-tokens-remaining",
  "x-should-retry",
  "anthropic-organization-id",
]);

export function filterResponseHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (RESPONSE_ALLOWLIST.has(lower)) out[lower] = v;
  }
  return out;
}

/**
 * Create the forward function. Unlike a raw proxy, this reads the JSON body to
 * resolve the model; a non-JSON body (malformed) is forwarded unchanged so the
 * upstream's own 400 reaches the client.
 */
export function createForwarder(opts: ForwarderOptions): (input: ForwardInput) => Promise<ForwardOutput> {
  const base = opts.baseUrl.replace(/\/+$/, "");
  return async (input) => {
    const text = input.body.toString("utf8");
    let resolvedModel = opts.aliases.defaultModel;
    let requestedModel: string | undefined;
    let outBody = text;
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const decision = resolveModel(parsed["model"], opts.aliases);
      requestedModel = decision.requested;
      resolvedModel = decision.resolved;
      if (decision.requested !== undefined && decision.resolved !== decision.requested) {
        parsed["model"] = decision.resolved;
        outBody = JSON.stringify(parsed);
      }
      if (opts.transformBody) outBody = opts.transformBody(outBody, resolvedModel, requestedModel ?? undefined);
    } catch {
      // Not JSON — let the upstream reject it, but count it as the default model.
    }

    const reply = await opts.transport(`${base}/v1/messages`, {
      method: "POST",
      headers: { ...opts.buildHeaders(resolvedModel), "content-type": "application/json" },
      body: outBody,
      ...(input.signal ? { signal: input.signal } : {}),
    });

    return {
      status: reply.status,
      headers: filterResponseHeaders(reply.headers),
      body: reply.body,
      ...(requestedModel !== undefined ? { requestedModel } : {}),
      resolvedModel,
    };
  };
}
