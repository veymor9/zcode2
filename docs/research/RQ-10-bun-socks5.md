# RQ-10 — Bun facts for the pinned version (SOCKS5, TLS, streaming, abort)

**Question.** Can the pinned Bun (1.4.0) do SOCKS5 egress cleanly, and if `fetch` cannot, does
a hand-rolled connector work in `bun run` and in a compiled binary?

**Method.** Executed spikes on this host, 2026-11-28, Bun 1.4.0 (CI pin), in `bun run`:

1. `fetch(url, { proxy: "socks5://..." })` and `socks5h://` and `socks://` for both HTTP and
   HTTPS targets; also the `HTTPS_PROXY=socks5://...` env form.
2. A hand-rolled SOCKS5 client (`scripts/ext/spike-socks5-connector.ts`): greeting with
   method 0x00 only, CONNECT with ATYP 0x03 hostname, then TLS (SNI + cert verification)
   through the tunnel, HTTP/1.1 request/response, SSE streaming, abort mid-connect, and dead
   proxy.

**Evidence — fetch proxy support (all failures recorded).**

| Form | Result |
|---|---|
| `proxy: "socks5://127.0.0.1:9"` (HTTP target) | `UnsupportedProxyProtocol` |
| `proxy: "socks5h://..."` / `socks://` / `socks4://` | `UnsupportedProxyProtocol` |
| `proxy: "http://..."` / `https://...` | accepted, connection attempted (HTTP proxies only) |
| `HTTPS_PROXY=socks5://127.0.0.1:9` env | **ignored** — fetch dialed the target directly |

Conclusion: **Bun 1.4.0 `fetch` does not support SOCKS5 at all**, neither by option nor by
environment. A direct-connection fallback would silently violate F-11, which is another
reason the gateway must own its dialer.

**Evidence — hand-rolled connector (spike output, verbatim).**

```json
{
  "request": { "status": 200, "body": "{\"ok\":true}", "tls": "verified" },
  "stream": { "status": 200, "sse": true },
  "abort": "socks5: aborted",
  "failClosed": "connect ECONNREFUSED 127.0.0.1:1",
  "recs": [
    { "stage": "greeting", "data": "050100" },
    { "stage": "methods", "data": "[0]" },
    { "stage": "connect", "data": "atyp=0x03 host=localhost port=43119" }
  ]
}
```

Reading: the mock proxy received exactly `05 01 00` (one method, 0x00), offered no other
method, and the CONNECT carried **ATYP 0x03 with the hostname** — no local DNS. TLS with a
self-signed CA verified through the tunnel, an SSE stream came through incrementally, the
abort fired on the AbortSignal, and a dead proxy failed closed (no direct connection). The
`recs` list shows the rehearsal plus the abort attempt; the fail-closed attempts made no
greeting, as they never reached a proxy.

**Conclusion.** The dialog design is fixed: a custom `node:net` + `node:tls` SOCKS5 dialer
(no third-party dependency) implemented in `src/ext/egress/`, with a keep-alive pool. This
mirrors the fork's existing raw-socket transport (`src/proxy/ordered-transport.ts`), so it is
proven technology in this codebase. Still to verify in the G4 spike: **the compiled binary**
(no `node_modules`; `node:net`/`node:tls` are built-in so this should hold — prove it, don't
assume). HTTP/1.1 keep-alive reuse and `Bun.serve` are not involved.

**Confidence:** high for `bun run` (executed); medium for the compiled binary until G4 runs it
(Bun's `--compile` embeds the runtime, so built-ins are present, but the spike must record
it).

**Contract impact.** §6.11 is adopted with a concrete mechanism. The "if Bun's fetch cannot
use SOCKS5, prove an alternative in the G4 spike" branch is taken; the spike file lives at
`scripts/ext/spike-socks5-connector.ts` and becomes the seed of `src/ext/egress/socks5.ts`.
No new dependency is added for egress.
