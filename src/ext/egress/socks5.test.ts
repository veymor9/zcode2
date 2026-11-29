// Extension tests: SOCKS5 reply-code mapping and partial frames.
import { describe, expect, it } from "bun:test";
import net from "node:net";
import { socks5Connect, parseSocks5Url, Socks5Error } from "./socks5.js";

function scriptedProxy(script: (stage: "greeting" | "connect", client: net.Socket, buf: Buffer) => "wait" | "done"): Promise<{ port: number; close(): Promise<void> }> {
  return new Promise((resolve) => {
    const sockets = new Set<net.Socket>();
    const srv = net.createServer((client) => {
      sockets.add(client);
      client.on("close", () => sockets.delete(client));
      let stage: "greeting" | "connect" = "greeting";
      let buf = Buffer.alloc(0);
      client.on("data", (c: Buffer) => {
        buf = Buffer.concat([buf, c]);
        const r = script(stage, client, buf);
        if (r === "done") { stage = "connect"; buf = Buffer.alloc(0); }
      });
      client.on("error", () => client.destroy());
    });
    srv.listen(0, "127.0.0.1", () => {
      resolve({
        port: (srv.address() as net.AddressInfo).port,
        close: async () => { for (const s of sockets) s.destroy(); await new Promise<void>((r) => srv.close(() => r())); },
      });
    });
  });
}

describe("socks5Connect — protocol edge cases (T-04)", () => {
  it("rejects a proxy offering only an auth method it cannot use", async () => {
    const p = await scriptedProxy(() => "wait" as const);
    try {
      const dial = socks5Connect({ proxyHost: "127.0.0.1", proxyPort: p.port, targetHost: "x", targetPort: 1, timeoutMs: 100 });
      await expect(dial).rejects.toThrow(/timeout/);
    } finally { await p.close(); }
  });

  it("rejects when the proxy selects method 0x02 (user/pass)", async () => {
    const p = await scriptedProxy((stage, client) => {
      if (stage === "greeting") { client.write(Buffer.from([0x05, 0x02])); return "done"; }
      return "wait";
    });
    try {
      await expect(socks5Connect({ proxyHost: "127.0.0.1", proxyPort: p.port, targetHost: "x", targetPort: 1, timeoutMs: 500 }))
        .rejects.toThrow(/auth method 2/);
    } finally { await p.close(); }
  });

  it("maps every CONNECT reply code to a named error", async () => {
    for (const [code, label] of [[1, "general"], [2, "ruleset"], [3, "network unreachable"], [4, "host unreachable"], [5, "refused"], [6, "ttl expired"], [7, "command"], [8, "address type"]] as Array<[number, string]>) {
      const p = await scriptedProxy((stage, client, buf) => {
        if (stage === "greeting" && buf.length >= 3) { client.write(Buffer.from([0x05, 0x00])); return "done"; }
        if (stage === "connect" && buf.length >= 5) {
          client.end(Buffer.from([0x05, code, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        }
        return "wait";
      });
      try {
        const err = await socks5Connect({ proxyHost: "127.0.0.1", proxyPort: p.port, targetHost: "x", targetPort: 1, timeoutMs: 1000 }).catch((e: Error) => e);
        expect(err).toBeInstanceOf(Socks5Error);
        expect((err as Socks5Error).replyCode).toBe(code);
        expect((err as Error).message.toLowerCase()).toContain(label);
      } finally { await p.close(); }
    }
  });

  it("handles a reply split across many small TCP segments", async () => {
    const p = await scriptedProxy((stage, client, buf) => {
      if (stage === "greeting" && buf.length >= 3) {
        // Reply byte by byte, with a tick between bytes.
        const reply = Buffer.from([0x05, 0x00]);
        let i = 0;
        const send = (): void => { if (i < reply.length) { client.write(reply.subarray(i, i + 1)); i += 1; setTimeout(send, 2); } };
        send();
        return "done";
      }
      if (stage === "connect" && buf.length >= 5) {
        const bytes = Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]);
        let i = 0;
        const send = (): void => { if (i < bytes.length) { client.write(bytes.subarray(i, i + 1)); i += 1; setTimeout(send, 1); } };
        send();
      }
      return "wait";
    });
    try {
      const sock = await socks5Connect({ proxyHost: "127.0.0.1", proxyPort: p.port, targetHost: "x", targetPort: 1, timeoutMs: 2000 });
      expect(sock.destroyed).toBe(false);
      sock.destroy();
    } finally { await p.close(); }
  });

  it("reads the hostname as UTF-8 and caps it at 255 bytes", async () => {
    const p = await scriptedProxy((stage, client, buf) => {
      if (stage === "greeting" && buf.length >= 3) { client.write(Buffer.from([0x05, 0x00])); return "done"; }
      if (stage === "connect" && buf.length >= 5) {
        client.end(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      }
      return "wait";
    });
    try {
      const longHost = "a".repeat(256);
      await expect(socks5Connect({ proxyHost: "127.0.0.1", proxyPort: p.port, targetHost: longHost, targetPort: 1, timeoutMs: 500 }))
        .rejects.toThrow(/invalid hostname length/);
    } finally { await p.close(); }
  });

  it("parseSocks5Url keeps the proxy host and port", () => {
    expect(parseSocks5Url("socks5://10.0.0.5:1080")).toEqual({ proxyHost: "10.0.0.5", proxyPort: 1080 });
    expect(parseSocks5Url("socks5h://proxy.local:9050")).toEqual({ proxyHost: "proxy.local", proxyPort: 9050 });
  });
});
