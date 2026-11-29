import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Static egress guard (F-11, §6.11). New gateway code must never create
 * Internet sockets directly: every outbound connection goes through
 * `src/ext/egress/`. This test fails on a `fetch(`, `net.connect`, `tls.connect`,
 * `Bun.connect`, `dns.` or `http(s).request` outside the egress package.
 */

const EXT_ROOT = join(import.meta.dir, "..");
const EGRESS_DIR = join(EXT_ROOT, "egress");
const TESTING_DIR = join(EXT_ROOT, "testing");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

const PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: "fetch()", re: /(?<![.\w])fetch\s*\(/ },
  { name: "net.connect", re: /\bnet\.connect\s*\(/ },
  { name: "tls.connect", re: /\btls\.connect\s*\(/ },
  { name: "Bun.connect", re: /\bBun\.connect\s*\(/ },
  { name: "dns.", re: /\bdns\.[a-zA-Z]+\s*\(/ },
  { name: "http(s).request", re: /\bhttps?\.request\s*\(/ },
];

describe("static egress guard (§6.11)", () => {
  it("no outbound socket creation outside src/ext/egress", () => {
    const offenders: string[] = [];
    for (const file of walk(EXT_ROOT)) {
      if (file.startsWith(EGRESS_DIR + "/") || file.startsWith(TESTING_DIR + "/")) continue;
      if (file.endsWith(".test.ts")) continue;
      const src = readFileSync(file, "utf8");
      // Strip comments and strings crudely: line comments and block comments.
      const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      for (const p of PATTERNS) {
        const m = p.re.exec(code);
        if (m) offenders.push(`${file.slice(EXT_ROOT.length + 1)}: ${p.name}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("harness and egress modules are exempt (sanity: the walker sees them)", () => {
    const files = walk(EXT_ROOT);
    expect(files.some((f) => f.startsWith(EGRESS_DIR))).toBe(true);
  });
});
