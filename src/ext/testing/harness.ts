/**
 * Shared test harness for the gateway (G2).
 *
 * Three pieces:
 *  - `FakeClock` — deterministic time for scheduler/TTL tests.
 *  - `startMockAnthropic()` — an HTTP server that answers the Anthropic surface
 *    (messages, streaming SSE, models, count_tokens) from scripted responses,
 *    optionally behind a mock SOCKS5 proxy reached through an ATYP-0x03 check.
 *  - `startMockSocks5()` — RFC 1928 no-auth server that records the greeting and
 *    CONNECT frame and tunnels to a target port; used by egress tests (T-04).
 */

import net from "node:net";
import { createServer, type Server } from "node:http";

// ---------------------------------------------------------------------------
// Fake clock
// ---------------------------------------------------------------------------

export class FakeClock {
  private nowMs: number;
  private timers: Array<{ at: number; fn: () => void; id: number }> = [];
  private nextId = 1;

  constructor(startMs = 1_700_000_000_000) {
    this.nowMs = startMs;
  }

  now(): number {
    return this.nowMs;
  }

  setTimeout(fn: () => void, ms: number): number {
    const id = this.nextId++;
    this.timers.push({ at: this.nowMs + ms, fn, id });
    return id;
  }

  clearTimeout(id: number): void {
    this.timers = this.timers.filter((t) => t.id !== id);
  }

  /** Advance time, firing due timers in order. */
  advance(ms: number): void {
    const target = this.nowMs + ms;
    for (;;) {
      const due = this.timers
        .filter((t) => t.at <= target)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.timers = this.timers.filter((t) => t.id !== due.id);
      this.nowMs = Math.max(this.nowMs, due.at);
      due.fn();
    }
    this.nowMs = target;
  }

  pendingCount(): number {
    return this.timers.length;
  }
}

/** Await a real microtask/macrotask turn; useful after sync scheduler actions. */
export function tick(ms = 0): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// Mock SOCKS5 (RFC 1928, no-auth, CONNECT only)
// ---------------------------------------------------------------------------

export interface SocksRecord {
  stage: "greeting" | "connect";
  bytes: string;
  methods?: number[];
  atyp?: number;
  host?: string;
  port?: number;
}

export interface MockSocks5 {
  port: number;
  records: SocksRecord[];
  /** When set, the next CONNECT is answered with this reply code and closed. */
  failNextConnectWith: number | null;
  /** When true, accept the greeting then stall (timeout tests). */
  stallAfterGreeting: boolean;
  close(): Promise<void>;
}

export async function startMockSocks5(): Promise<MockSocks5> {
  const records: SocksRecord[] = [];
  const socksClients = new Set<net.Socket>();
  const state: MockSocks5 = {
    port: 0,
    records,
    failNextConnectWith: null,
    stallAfterGreeting: false,
    close: async () => {
      for (const c of socksClients) c.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };

  const server = net.createServer((client) => {
    socksClients.add(client);
    client.on("close", () => socksClients.delete(client));
    let stage: "greeting" | "connect" = "greeting";
    let buf = Buffer.alloc(0);
    client.on("error", () => client.destroy());
    client.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === "greeting") {
        if (buf.length < 2) return;
        const n = buf[1]!;
        if (buf.length < 2 + n) return;
        records.push({ stage: "greeting", bytes: buf.subarray(0, 2 + n).toString("hex"), methods: [...buf.subarray(2, 2 + n)] });
        if (state.stallAfterGreeting) return;
        client.write(Buffer.from([0x05, 0x00]));
        buf = buf.subarray(2 + n);
        stage = "connect";
      }
      if (stage === "connect") {
        if (buf.length < 5) return;
        const atyp = buf[3]!;
        const addrLen = atyp === 0x01 ? 4 : atyp === 0x04 ? 16 : 1 + buf[4]!;
        const need = 4 + addrLen + 2;
        if (buf.length < need) return;
        const host = atyp === 0x03 ? buf.subarray(5, 4 + addrLen).toString("utf8")
          : atyp === 0x01 ? [...buf.subarray(4, 8)].join(".") : "ipv6";
        const port = buf.readUInt16BE(4 + addrLen);
        records.push({ stage: "connect", bytes: buf.subarray(0, need).toString("hex"), atyp, host, port });
        if (state.failNextConnectWith !== null) {
          const code = state.failNextConnectWith;
          state.failNextConnectWith = null;
          client.end(Buffer.from([0x05, code, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          return;
        }
        const rest = buf.subarray(need);
        stage = "tunnel" as unknown as "connect";
        const up = net.connect(port, "127.0.0.1", () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          if (rest.length) up.write(rest);
          client.pipe(up);
          up.pipe(client);
        });
        up.on("error", () => client.destroy());
        client.on("close", () => up.destroy());
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  state.port = (server.address() as net.AddressInfo).port;
  return state;
}

// ---------------------------------------------------------------------------
// Mock Anthropic upstream
// ---------------------------------------------------------------------------

export interface ScriptedMessage {
  id?: string;
  text?: string;
  model?: string;
  stopReason?: string;
  inputTokens?: number;
  outputTokens?: number;
  /** Delay between SSE chunks, ms. */
  chunkDelayMs?: number;
  /** Emit an SSE error event mid-stream with this type. */
  streamError?: string;
  /** HTTP status for a non-streaming error (default 200). */
  status?: number;
  /** Raw JSON body override for error tests. */
  errorBody?: unknown;
}

export interface MockAnthropic {
  port: number;
  url: string;
  /** Requests seen, in order. */
  requests: Array<{ method: string; path: string; headers: Record<string, string>; body: string }>;
  /** Queue of answers; consumed per request. Falls back to the default message. */
  script: ScriptedMessage[];
  /** When true, hold every request until `release()` is called (queue tests). */
  hold: boolean;
  /** Release held requests. */
  release(): void;
  /** Messages sent by the server, for abort tests. */
  closedConnections: number;
  close(): Promise<void>;
}

function sseEvent(name: string, data: unknown): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

export async function startMockAnthropic(): Promise<MockAnthropic> {
  const requests: MockAnthropic["requests"] = [];
  const httpSockets = new Set<import("node:net").Socket>();
  const script: ScriptedMessage[] = [];
  const held: Array<() => void> = [];
  const state: MockAnthropic = {
    port: 0,
    url: "",
    requests,
    script,
    hold: false,
    release: () => {
      while (held.length) held.shift()!();
    },
    closedConnections: 0,
    close: async () => {
      for (const s of httpSockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };

  const server: Server = createServer((req, res) => {
    httpSockets.add(req.socket);
    req.socket.on("close", () => httpSockets.delete(req.socket));
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers[k.toLowerCase()] = v;
        else if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(", ");
      }
      requests.push({ method: req.method ?? "", path: req.url ?? "", headers, body });
      const go = (): void => handle(req.url ?? "", headers, body, res, state);
      if (state.hold) held.push(go);
      else go();
    });
    req.on("close", () => {
      if (!res.writableEnded) state.closedConnections += 1;
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  state.port = (server.address() as net.AddressInfo).port;
  state.url = `http://127.0.0.1:${state.port}`;
  return state;
}

function handle(
  path: string,
  headers: Record<string, string>,
  body: string,
  res: import("node:http").ServerResponse,
  state: MockAnthropic,
): void {
  const scripted: ScriptedMessage = state.script.shift() ?? {};

  if (path === "/v1/models" && headers["x-http-method"] === undefined) {
    // GET listing (the header trick only exists to keep the signature simple)
  }
  if (path.startsWith("/v1/models")) {
    res.writeHead(scripted.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(scripted.errorBody ?? {
      data: [{ type: "model", id: scripted.model ?? "glm-5.3-flash", display_name: "GLM 5.3 Flash", created_at: "2026-01-01T00:00:00Z", lifecycle: "active" }],
      first_id: scripted.model ?? "glm-5.3-flash", has_more: false, last_id: scripted.model ?? "glm-5.3-flash",
    }));
    return;
  }
  if (path.startsWith("/v1/messages/count_tokens")) {
    res.writeHead(scripted.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(scripted.errorBody ?? { input_tokens: 42 }));
    return;
  }
  if (path.startsWith("/v1/messages")) {
    if (scripted.status && scripted.status >= 400) {
      res.writeHead(scripted.status, { "content-type": "application/json", "request-id": "req_mock_error" });
      res.end(JSON.stringify(scripted.errorBody ?? { type: "error", error: { type: "api_error", message: "mock error" }, request_id: "req_mock_error" }));
      return;
    }
    let parsed: { stream?: boolean } = {};
    try { parsed = JSON.parse(body) as { stream?: boolean }; } catch { /* not json */ }
    const model = scripted.model ?? "glm-5.3-flash";
    if (parsed.stream) {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        "request-id": "req_mock_stream",
      });
      const delay = scripted.chunkDelayMs ?? 1;
      const delayFn = (ms: number, fn: () => void) => { setTimeout(fn, ms); };
      const id = scripted.id ?? "msg_mock";
      delayFn(delay, () => {
        res.write(sseEvent("message_start", {
          type: "message_start",
          message: { id, type: "message", role: "assistant", content: [], model, stop_reason: null, stop_sequence: null, usage: { input_tokens: scripted.inputTokens ?? 10, output_tokens: 0 } },
        }));
        res.write(sseEvent("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
        const text = scripted.text ?? "hello";
        const parts = text.length > 4 ? [text.slice(0, 4), text.slice(4)] : [text];
        let i = 0;
        const next = (): void => {
          if (i < parts.length) {
            res.write(sseEvent("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: parts[i] } }));
            i += 1;
            delayFn(delay, next);
            return;
          }
          if (scripted.streamError) {
            res.write(sseEvent("error", { type: "error", error: { type: scripted.streamError, message: "mock overloaded" } }));
            res.end();
            return;
          }
          res.write(sseEvent("content_block_stop", { type: "content_block_stop", index: 0 }));
          res.write(sseEvent("message_delta", { type: "message_delta", delta: { stop_reason: scripted.stopReason ?? "end_turn", stop_sequence: null }, usage: { output_tokens: scripted.outputTokens ?? 5 } }));
          res.write(sseEvent("message_stop", { type: "message_stop" }));
          res.end();
        };
        delayFn(delay, next);
      });
      return;
    }
    res.writeHead(200, { "content-type": "application/json", "request-id": "req_mock_plain" });
    res.end(JSON.stringify({
      id: scripted.id ?? "msg_mock_plain",
      type: "message",
      role: "assistant",
      model,
      content: [{ type: "text", text: scripted.text ?? "hello" }],
      stop_reason: scripted.stopReason ?? "end_turn",
      stop_sequence: null,
      usage: { input_tokens: scripted.inputTokens ?? 10, output_tokens: scripted.outputTokens ?? 5 },
    }));
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "mock 404" }, request_id: "req_mock_404" }));
}
