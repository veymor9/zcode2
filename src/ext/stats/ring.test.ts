import { describe, expect, it } from "bun:test";
import { StatsRing, formatWindows, type RequestRecord } from "./ring.js";

function rec(i: number, over: Partial<RequestRecord> = {}): RequestRecord {
  return {
    requestId: `r${i}`,
    resolvedModel: "glm-5.3-flash",
    agentKind: "main",
    status: 200,
    queueWaitMs: 0,
    ttfbMs: 100,
    totalMs: 200,
    inputTokens: 10,
    outputTokens: 5,
    errored: false,
    ...over,
  };
}

describe("stats ring (F-06, T-12)", () => {
  it("the window is shorter than N until N requests exist", () => {
    const ring = new StatsRing({ windows: [50, 100] });
    for (let i = 0; i < 3; i++) ring.push(rec(i));
    const w = ring.globalWindows();
    expect(w[0]).toMatchObject({ window: 50, count: 3 });
    expect(w[1]).toMatchObject({ window: 100, count: 3 });
  });

  it("keeps the newest N records per window", () => {
    const ring = new StatsRing({ windows: [50, 100] });
    for (let i = 0; i < 120; i++) ring.push(rec(i, { totalMs: i }));
    const w = ring.globalWindows();
    expect(w[0]!.count).toBe(50);
    expect(w[1]!.count).toBe(100);
    // The last-50 window averages 70..119.
    expect(w[0]!.avgTotalMs).toBeCloseTo((70 + 119) / 2, 5);
    // The last-100 window averages 20..119.
    expect(w[1]!.avgTotalMs).toBeCloseTo((20 + 119) / 2, 5);
  });

  it("computes averages, error rate and cache hit ratio", () => {
    const ring = new StatsRing({ windows: [10] });
    ring.push(rec(1, { queueWaitMs: 1000, ttfbMs: 50, totalMs: 500, errored: true, status: 529, inputTokens: 100, cacheReadTokens: 0 }));
    ring.push(rec(2, { queueWaitMs: 0, ttfbMs: 150, totalMs: 300, errored: false, inputTokens: 0, cacheReadTokens: 100 }));
    const w = ring.globalWindows()[0]!;
    expect(w.avgQueueWaitMs).toBe(500);
    expect(w.avgTotalMs).toBe(400);
    expect(w.avgTtfbMs).toBe(100);
    expect(w.errorRate).toBe(0.5);
    expect(w.cacheHitRatio).toBe(0.5);
  });

  it("excludes null TTFB from the average", () => {
    const ring = new StatsRing({ windows: [10] });
    ring.push(rec(1, { ttfbMs: null, errored: true }));
    ring.push(rec(2, { ttfbMs: 40 }));
    expect(ring.globalWindows()[0]!.avgTtfbMs).toBe(40);
  });

  it("groups per account and ignores unattributed records there", () => {
    const ring = new StatsRing({ windows: [50] });
    ring.push(rec(1, { accountId: "a" }));
    ring.push(rec(2, { accountId: "b" }));
    ring.push(rec(3));
    ring.push(rec(4, { accountId: "a" }));
    const per = ring.perAccount();
    expect(per.map((p) => p.accountId).sort()).toEqual(["a", "b"]);
    expect(per.find((p) => p.accountId === "a")!.requests).toBe(2);
    expect(per.find((p) => p.accountId === "a")!.windows[0]!.count).toBe(2);
  });

  it("caps memory at ringSize, keeping the newest", () => {
    const ring = new StatsRing({ windows: [2], ringSize: 5 });
    for (let i = 0; i < 10; i++) ring.push(rec(i));
    const recent = ring.recent(100);
    expect(recent.length).toBe(5);
    expect(recent[0]!.requestId).toBe("r9");
    expect(recent.at(-1)!.requestId).toBe("r5");
  });

  it("formats a human line per window", () => {
    const ring = new StatsRing({ windows: [50, 100] });
    expect(formatWindows("global", ring.globalWindows())).toEqual(["global: no requests yet"]);
    for (let i = 0; i < 2; i++) ring.push(rec(i));
    const lines = formatWindows("global", ring.globalWindows());
    expect(lines[0]).toContain("last 50 (n=2)");
    expect(lines[0]).toContain("total 200ms");
    expect(lines[1]).toContain("last 100 (n=2)");
  });
});
