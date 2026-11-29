import { describe, expect, it } from "bun:test";
import { keepaliveFrame, queuedHeaders, queuedStream, startKeepalive, streamErrorFrame } from "./keepalive.js";

describe("keepalive frames (K1, ADR-005)", () => {
  it("uses only an SSE comment and a ping event — no content blocks", () => {
    const frame = keepaliveFrame(2, 12_500);
    expect(frame).toContain(": queue position=2 waited=12s");
    expect(frame).toContain('event: ping\ndata: {"type":"ping"}');
    expect(frame).not.toContain("content_block");
    expect(frame).not.toContain("text_delta");
  });

  it("commits the stream headers with queue metadata", () => {
    const h = queuedHeaders(3);
    expect(h["content-type"]).toBe("text/event-stream");
    expect(h["x-gw-queued"]).toBe("1");
    expect(h["x-gw-queue-position"]).toBe("3");
    expect(h["x-accel-buffering"]).toBe("no");
  });

  it("emits a protocol-correct error event after the status is committed", () => {
    const frame = streamErrorFrame("overloaded_error", "Overloaded");
    expect(frame).toContain("event: error");
    const data = JSON.parse(frame.split("data: ")[1]!) as { type: string; error: { type: string; message: string } };
    expect(data).toEqual({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } });
  });
});

describe("startKeepalive", () => {
  it("fires on the interval and stops when stopped", async () => {
    let ticks = 0;
    const stop = startKeepalive({
      intervalMs: 5,
      write: () => { ticks += 1; },
      snapshot: () => ({ position: 1, waitedMs: 0 }),
    });
    await new Promise((r) => setTimeout(r, 30));
    stop();
    const after = ticks;
    await new Promise((r) => setTimeout(r, 20));
    expect(after).toBeGreaterThan(0);
    expect(ticks).toBe(after);
  });
});

describe("queuedStream", () => {
  it("emits keepalives, then the upstream bytes, then closes", async () => {
    const enc = new TextEncoder();
    let resolveReady!: (s: ReadableStream<Uint8Array>) => void;
    const ready = new Promise<ReadableStream<Uint8Array>>((r) => { resolveReady = r; });
    const stream = queuedStream({
      keepaliveMs: 5,
      snapshot: () => ({ position: 1, waitedMs: 1000 }),
      ready,
    });
    const reader = stream.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain("ping");

    resolveReady(new ReadableStream({
      start(c) {
        c.enqueue(enc.encode('event: message_start\ndata: {"type":"message_start"}\n\n'));
        c.enqueue(enc.encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
        c.close();
      },
    }));
    let rest = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest += new TextDecoder().decode(value);
    }
    expect(rest).toContain("message_start");
    expect(rest).toContain("message_stop");
  });

  it("emits an error event when the queued request fails after commit", async () => {
    const stream = queuedStream({
      keepaliveMs: 10,
      snapshot: () => ({ position: 1, waitedMs: 0 }),
      ready: Promise.reject(new Error("all accounts exhausted")),
    });
    const reader = stream.getReader();
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    expect(text).toContain("event: error");
    expect(text).toContain("all accounts exhausted");
  });

  it("cancels the upstream when the client disconnects", async () => {
    let cancelled = false;
    const stream = queuedStream({
      keepaliveMs: 10,
      snapshot: () => ({ position: 1, waitedMs: 0 }),
      ready: new Promise<ReadableStream<Uint8Array>>(() => { /* never */ }),
      onCancel: () => { cancelled = true; },
    });
    const reader = stream.getReader();
    await reader.read(); // first keepalive
    await reader.cancel();
    expect(cancelled).toBe(true);
  });
});
