# ADR-013 — SOCKS5 egress dialer (no direct fallback)

Date: 2026-11-28. Status: accepted. Contract: §6.11, F-01, F-11, R-06.

## Context

MASTER_PROMPT §6.11 requires a single outbound dialer: every gateway-originated connection
goes through a no-auth SOCKS5 proxy with remote DNS; no direct fallback; no leak. RQ-10
measured that Bun 1.4.0's `fetch` supports HTTP proxies only — `socks5://`, `socks5h://`,
`socks://`, `socks4://` all raise `UnsupportedProxyProtocol`, and `HTTPS_PROXY=socks5://`
is ignored (fetch dials directly). So `fetch` cannot be the dialer.

## Decision

A hand-rolled dialer on built-ins only:

- `src/ext/egress/socks5.ts`: RFC 1928, greeting with exactly method `0x00`; CONNECT with
  ATYP `0x03` and the **hostname** (the proxy resolves DNS — no local lookup); reply-code
  mapping; connect timeout; AbortSignal; then TLS with SNI and certificate verification
  through the tunnel. Transport failures raise `EgressError`; protocol rejections raise
  `Socks5Error` with the reply code. Both are distinct from programming errors so the
  listener maps them to `502 api_error` (§6.9).
- `src/ext/egress/dialer.ts`: a fetch-shaped HTTP/1.1 client over that socket, with a
  keep-alive pool, chunked and content-length decoding, a streaming body, abort, and a
  request-header deadline (default 600 s — no premature LLM timeouts).
- **Single owner.** Only `src/ext/egress/` may create sockets. A static test
  (`src/ext/security/egress-guard.test.ts`) fails `src/ext/**` code that calls `fetch(`,
  `net.connect`, `tls.connect`, `Bun.connect`, `dns.` or `http(s).request` elsewhere.
- **Fail closed.** `gateway.egress.socks5` is required to start the gateway; config
  validation rejects any scheme but `socks5`/`socks5h`, any credentials, and
  `failClosed: false`. There is no code path that falls back to a direct connection.
- **No new dependency.** `undici` stays as the fork's Node-side helper; the gateway does not
  use it for egress.

## Consequences

- The compiled binary carries the dialer (proven by the spike in both modes).
- HTTP/2 is not supported; the Anthropic surface is HTTP/1.1.
- The fork's legacy call sites (login, update check, `ordered-transport.ts`, CAPTCHA assets)
  still dial directly **outside the gateway's own traffic**; routing those through the
  dialer is a separate decision (G-13 in `docs/GAPS.md`) and is not part of the gateway
  path. Recorded so it is not mistaken for a leak in gateway traffic.

## References

- `docs/research/RQ-10-bun-socks5.md`, `docs/research/leak-check.md`, §6.11, R-06.
