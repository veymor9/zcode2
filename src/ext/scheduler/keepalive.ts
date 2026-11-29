/**
 * Queue keepalive (K1, ADR-005, §6.6).
 *
 * While a streaming request waits in the scheduler queue the connection stays
 * open with only protocol-legal bytes: SSE comment lines and `ping` events.
 * No content blocks, no text deltas — ever.
 */

export const SSE_HEADERS: Record<string, string> = {
  "content-type": "text/event-stream",
  "cache-control": "no-cache",
  connection: "keep-alive",
  "x-accel-buffering": "no",
};

export function queuedHeaders(position: number): Record<string, string> {
  return { ...SSE_HEADERS, "x-gw-queued": "1", "x-gw-queue-position": String(position) };
}

/** One keepalive tick: an SSE comment (ignored by parsers) plus a ping event. */
export function keepaliveFrame(position: number, waitedMs: number): string {
  const seconds = Math.floor(waitedMs / 1000);
  return `: queue position=${position} waited=${seconds}s\n\nevent: ping\ndata: {"type":"ping"}\n\n`;
}

/** A protocol-correct mid-stream error event (the status is already committed). */
export function streamErrorFrame(type: string, message: string): string {
  return `event: error\ndata: ${JSON.stringify({ type: "error", error: { type, message } })}\n\n`;
}

export interface KeepaliveTimerOptions {
  intervalMs: number;
  write(chunk: string): void;
  /** Position and waited-ms provider, called on each tick. */
  snapshot(): { position: number; waitedMs: number };
  setInterval?: typeof setInterval;
  clearInterval?: typeof clearInterval;
}

/** Start a keepalive interval; returns a stop function (idempotent). */
export function startKeepalive(opts: KeepaliveTimerOptions): () => void {
  const set = opts.setInterval ?? setInterval;
  const clear = opts.clearInterval ?? clearInterval;
  let stopped = false;
  const handle = set(() => {
    if (stopped) return;
    try {
      const { position, waitedMs } = opts.snapshot();
      opts.write(keepaliveFrame(position, waitedMs));
    } catch {
      stopped = true;
      clear(handle);
    }
  }, opts.intervalMs);
  handle.unref?.();
  return () => {
    if (stopped) return;
    stopped = true;
    clear(handle);
  };
}

/**
 * A ReadableStream that emits keepalives until `ready` resolves, then pipes the
 * upstream stream. Used by the adapter for queued streaming requests.
 */
export function queuedStream(opts: {
  keepaliveMs: number;
  snapshot(): { position: number; waitedMs: number };
  ready: Promise<ReadableStream<Uint8Array>>;
  /** Called when the queued request is aborted by the client. */
  onCancel?(): void;
}): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  let stop: (() => void) | null = null;
  let cancelled = false;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      stop = startKeepalive({
        intervalMs: opts.keepaliveMs,
        write: (chunk) => controller.enqueue(enc.encode(chunk)),
        snapshot: opts.snapshot,
      });
      void opts.ready.then(async (upstream) => {
        if (cancelled) return;
        stop?.();
        const reader = upstream.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (cancelled) break;
            controller.enqueue(value);
          }
          controller.close();
        } catch (e) {
          try { controller.error(e); } catch { /* already closed */ }
        }
      }).catch((e: unknown) => {
        stop?.();
        if (cancelled) return;
        // Status already committed: emit an SSE error event, then close cleanly.
        controller.enqueue(enc.encode(streamErrorFrame("api_error", (e as Error).message)));
        controller.close();
      });
    },
    cancel() {
      cancelled = true;
      stop?.();
      opts.onCancel?.();
    },
  });
}
