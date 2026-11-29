import { describe, expect, it } from "bun:test";
import { buildAccountsPanel, buildAliasPanel, buildGatewayFrame, buildGatewayHeader, buildRecentPanel, buildStatsPanel, type GatewayView } from "./panels.js";

const view: GatewayView = {
  addresses: ["0.0.0.0:601"],
  tls: true,
  domain: "gw.example",
  queueLength: 2,
  oldestWaitMs: 12_000,
  perAccountCap: 3,
  accounts: [
    { id: "a", label: "work", state: "active", eligible: true, requests: 10, inFlight: 1, deviceIdShort: "deadbeef" },
    { id: "b", label: "home", state: "cooling", eligible: false, requests: 4, inFlight: 0, deviceIdShort: "cafebabe" },
  ],
  windows: [
    { window: 50, count: 12, avgTotalMs: 1500, avgQueueWaitMs: 200, avgTtfbMs: 300, errorRate: 0.08, cacheHitRatio: 0.6 },
    { window: 100, count: 20, avgTotalMs: 1700, avgQueueWaitMs: 250, avgTtfbMs: 320, errorRate: 0.1, cacheHitRatio: 0.55 },
  ],
  aliases: { "claude-opus-5-5": "glm-5.3-flash" },
  defaultModel: "glm-5.3-flash",
  recent: [{ time: "12:00:01", model: "glm-5.3-flash", account: "work", status: 200, queueWaitMs: 0, totalMs: 1500 }],
  selectedAccountId: "a",
};

// Strip SGR codes for text assertions.
const plain = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");

describe("gateway TUI panels (F-10, T-12)", () => {
  it("header shows addresses, TLS, domain, queue and default model", () => {
    const p = buildGatewayHeader(view);
    const text = plain(p.lines.map((l) => l.text).join("\n"));
    expect(text).toContain("0.0.0.0:601");
    expect(text).toContain("TLS gw.example");
    expect(text).toContain("model glm-5.3-flash");
    expect(text).toContain("queue 2 waiting");
    expect(text).toContain("oldest 12s");
  });

  it("marks plain transport when TLS is off", () => {
    const text = plain(buildGatewayHeader({ ...view, tls: false }).lines.map((l) => l.text).join("\n"));
    expect(text).toContain("plain");
  });

  it("accounts panel exposes selectable rows with in-flight/cap and request counts", () => {
    const p = buildAccountsPanel(view);
    expect(p.selectedRow).toBe(1); // "Accounts" title is row 0, first account row 1
    const text = plain(p.lines.map((l) => l.text).join("\n"));
    expect(text).toContain("work (deadbeef) active · 1/3 live · 10 req");
    expect(text).toContain("home (cafebabe) cooling · 0/3 live · 4 req");
    expect(p.lines[1]!.accountId).toBe("a");
  });

  it("shows an add-account hint when there are no accounts", () => {
    const p = buildAccountsPanel({ ...view, accounts: [] });
    expect(plain(p.lines.map((l) => l.text).join("\n"))).toContain("no accounts");
    expect(p.selectedRow).toBeNull();
  });

  it("stats panel renders both windows with all metrics", () => {
    const text = plain(buildStatsPanel(view).lines.map((l) => l.text).join("\n"));
    expect(text).toContain("last 50 (n=12): total 1500ms");
    expect(text).toContain("queue 200ms");
    expect(text).toContain("ttfb 300ms");
    expect(text).toContain("err 8%");
    expect(text).toContain("cache 60%");
    expect(text).toContain("last 100 (n=20)");
  });

  it("renders em-dashes for empty windows", () => {
    const empty = { window: 50, count: 0, avgTotalMs: null, avgQueueWaitMs: null, avgTtfbMs: null, errorRate: null, cacheHitRatio: null };
    const text = plain(buildStatsPanel({ ...view, windows: [empty] }).lines.map((l) => l.text).join("\n"));
    expect(text).toContain("—");
  });

  it("alias panel lists the table and default", () => {
    const text = plain(buildAliasPanel(view).lines.map((l) => l.text).join("\n"));
    expect(text).toContain("claude-opus-5-5 → glm-5.3-flash");
    expect(text).toContain("default glm-5.3-flash");
  });

  it("recent panel shows a request row", () => {
    const text = plain(buildRecentPanel(view).lines.map((l) => l.text).join("\n"));
    expect(text).toContain("12:00:01 glm-5.3-flash work 200");
  });

  it("buildGatewayFrame assembles all panels plus a key-help line", () => {
    const f = buildGatewayFrame(view);
    const text = plain(f.lines.map((l) => l.text).join("\n"));
    for (const t of ["Gateway", "Accounts", "Stats", "Aliases", "Recent"]) expect(text).toContain(t);
    expect(text).toContain("[enter] select");
    expect(f.titles).toEqual(["Gateway", "Accounts", "Stats", "Aliases", "Recent"]);
  });
});

describe("frame hook (FORK-HOOK gateway-tui)", () => {
  it("appends the gateway block after the log card when FrameState.gateway is set", async () => {
    const { buildFrame } = await import("../../tui/frame.js");
    const base = {
      version: "4.9.1",
      configPath: "config.yaml",
      provider: "zai",
      plan: "coding-plan",
      loggedIn: true,
      apiKeyPreview: "sk-…",
      loginInFlight: false,
      loginHint: "",
      serverStatus: "running" as const,
      serverUrl: "http://127.0.0.1:8080",
      serverError: "",
      modelCount: 2,
      responsesEnabled: true,
      claimAuto: false,
      quota: null,
      logTotal: 0,
      logView: [],
      logFollowing: true,
      logFromBottom: 0,
      toast: null,
      width: 120,
      height: 40,
    };
    const without = buildFrame(base);
    const withGw = buildFrame({ ...base, gateway: { lines: [{ text: "GW-PANEL-MARKER" }] } });
    expect(without.text).not.toContain("GW-PANEL-MARKER");
    expect(withGw.text).toContain("GW-PANEL-MARKER");
  });
});
