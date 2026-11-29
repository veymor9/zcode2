# Leak check (F-11, §6.11) — G4

**Scope.** Prove that gateway-originated traffic cannot leak: no direct connection, no
local DNS for target names, no client-IP forwarding, no proxy address in errors.

**Host limits (recorded, `docs/RECON.md` §3).** This sandbox has only `lo`; `unshare -Urn`
is denied; `tcpdump` is absent. Therefore the netns/tcpdump items are **UNVERIFIED here**
and are listed as the PO-host procedure at the end.

## What was proven by execution

### 1. SOCKS5 is the only transport (mock proxy observation)

Every dialer test asserts what the proxy received:

| Assertion | Result |
|---|---|
| Greeting offers exactly one method, 0x00 | `050100`, `methods=[0]` — asserted in `dialer.test.ts` and `socks5.test.ts` |
| CONNECT uses ATYP 0x03 (hostname) | `atyp=0x03 host=...` — the tunnel sends the name, so the proxy resolves DNS |
| Proxy down ⇒ zero upstream requests | `app.test.ts` "fails closed": the mock upstream's request count stayed 0 |

### 2. No direct egress in gateway code (static)

`src/ext/security/egress-guard.test.ts` fails any `fetch(`, `net.connect`, `tls.connect`,
`Bun.connect`, `dns.` or `http(s).request` under `src/ext/` outside `src/ext/egress/`. The
gateway app refuses to start when `gateway.egress.socks5` is absent (`app.test.ts`
"refuses to start without an egress config"), so there is no silent direct mode.

### 3. Client identity is not forwarded

`server.test.ts` asserts the upstream received the gateway's credential (`x-api-key: up`),
never the client's (`client-secret` / `test`). `forward.ts` rebuilds every header from the
account builder; the client's `authorization`/`x-api-key` are never copied.

### 4. Errors never reveal the proxy

A transport failure returns `502` with `{"error":{"type":"api_error","message":"upstream
unreachable"}}` (`app.test.ts`), not the proxy host/port or the tunnel error text.

### 5. Compiled binary behaves identically

The spike compiled with `bun build --compile` (82 MB) produced, on this host:

```
request   { status: 200, tls: "verified" }
stream    { status: 200, sse: true }
abort     "socks5: aborted"
failClosed "connect ECONNREFUSED 127.0.0.1:1"
greeting  "050100"   methods "[0]"   connect "atyp=0x03 host=localhost port=..."
```

Same as `bun run`. Notes: inside a compiled binary `import.meta.url` points into `$bunfs`,
so fixture paths (TLS cert/key) must come from the filesystem — the spike now honours
`SPIKE_FIXTURES_DIR`.

## Still UNVERIFIED (needs the PO host)

Run on a machine with a NIC and the ability to capture:

```bash
# 1. No DNS for the upstream name: with the gateway running through SOCKS5,
sudo tcpdump -ni any 'port 53'      # expect no queries for the upstream host
# 2. Only the proxy address is contacted:
sudo tcpdump -ni any host <upstream-ip>   # expect no packets while requests run
# 3. Kernel-level view of the process:
strace -f -e trace=connect,sendto -o net.txt ./gateway --headless
grep -E 'connect\(' net.txt | grep -v '<proxy-ip>'   # expect nothing outside the proxy
# 4. Proxy down: every request 502s and tcpdump stays silent.
```

`strace` itself works in this sandbox (`strace -f -e trace=network true` succeeds); it was
not run against a live gateway here because there is no reachable upstream to talk to.

## Residual risks

- `src/proxy/ordered-transport.ts` and the CAPTCHA solver are direct socket creators in the
  **upstream** code; the gateway does not call them (the gateway's forwarder uses the dialer
  only), but the fork's legacy `serve` mode still dials directly. That is out of the
  gateway's scope (R-05) and stays as upstream behavior; documented so it is not a surprise.
- The dialer implements HTTP/1.1 framing; an upstream that requires 100-continue or sends
  trailers is untested (low risk for the Anthropic surface).
