# SECURITY — threat model and hardening

Written at G8 (Hat: Security and Privacy Reviewer). Scope: the gateway listener, the egress
dialer, account storage, the status/TUI surfaces. Each item states the threat, the control
that exists in code, the test that proves it, and what remains open (`docs/GAPS.md`).

## Assets

1. **Upstream account credentials** (per-account API key / JWT), stored encrypted.
2. **Per-account device identity** (a stable id the upstream uses to recognise a client).
3. **Client prompts and responses** passing through the gateway.
4. **The SOCKS5 egress path** (a leak would reveal the operator's real address).
5. **The LAN listener** (fronting real, spendable accounts).

## Threat 1 — LAN attacker reaches the accounts

- **Controls:** inbound CIDR allow-list evaluated against the **socket peer address only**
  (never a forwarded header) — `src/ext/gateway/server.ts` `ipInCidrs`; defaults are
  loopback + RFC 1918; the status endpoint is additionally **loopback-only**.
- **Proof:** `server.test.ts` "denies a peer outside the allow-list" (403 permission_error);
  `app-pool.test.ts` status 403 for non-loopback (asserted by the loopback rule).
- **Open:** optional gateway tokens (G-01) exist in config (`access.tokens`, min length 16)
  but are not yet enforced on `/v1/*` — only `/gateway/status` uses one. Tracked as G8-1.

## Threat 2 — malicious or buggy client

- **Controls:** body cap `server.maxBodyBytes` (413 before buffering past the cap); unknown
  paths 404 once and are logged; malformed JSON forwarded unchanged so the upstream's own
  400 reaches the client (no crash); route dispatch in `createFetchHandler` has no dynamic
  evaluation; the dialer targets only `upstreamBaseUrl` (host pinning by construction — the
  URL comes from config, not from the request).
- **Proof:** `server.test.ts` 413 and unknown-path tests; `egress-guard.test.ts`.
- **Open:** slow-client / FD exhaustion limits (G-04, G-11) are not implemented beyond
  Node's socket defaults; a public deployment needs `LimitNOFILE` and a reverse proxy. G8-2.

## Threat 3 — secret leakage through logs / TUI / errors

- **Controls:** the gateway never logs request bodies or headers; errors return the
  Anthropic envelope with a fixed message (`upstream unreachable`) that does not reveal the
  proxy host; the status view-model is asserted free of `accessToken`/`refreshToken`/
  `encrypted`/`tok-`; the TUI shows a shortened device id only.
- **Proof:** `status.test.ts` "no secret leaks into the JSON view-model".
- **Open:** the dialer's thrown messages can contain the target host (not the proxy); they
  are caught and replaced at the app boundary for 502s. Non-egress internal errors log the
  message to the console — reviewed and acceptable because they carry no credential. G8-3
  tracks a redaction pass for any future debug logging.

## Threat 4 — path traversal in account paths

- **Controls:** account ids are `^[a-z0-9]{8,32}$`; `accountDir` rejects anything else;
  credentials/device/state files are fixed names. Atomic writes use a temp file in the same
  directory with a random suffix.
- **Proof:** `store.test.ts` "rejects path traversal in an account id".

## Threat 5 — egress leak (DNS, direct connection, IPv6)

- **Controls:** every gateway socket comes from `src/ext/egress/`; the SOCKS5 CONNECT sends
  the **hostname** (ATYP 0x03) so DNS resolves at the proxy; there is no direct fallback
  (the app refuses to start without an egress config); client IP headers are never forwarded
  (headers are rebuilt from the account).
- **Proof:** `dialer.test.ts`/`socks5.test.ts` assert the proxy saw method 0x00 and ATYP
  0x03; `app.test.ts` "fails closed" shows the upstream sees zero requests when the proxy is
  down; `egress-guard.test.ts` forbids other socket creation in `src/ext/`.
- **Open:** kernel-level capture (`tcpdump`/`strace` with a live proxy) needs the PO host;
  the compiled-binary check was a spike, not the full gateway. G8-4.

## Threat 6 — storage compromise (same-user process, backup, crash)

- **Controls:** AES-GCM at rest with a machine-derived or env seed; 0600 files, 0700
  directories; atomic temp→fsync→rename→dir-fsync so a crash never leaves a partial file;
  advisory lock; removal overwrites then unlinks. Same-user processes can still read the
  seed — that is the fork's model and unchanged.
- **Proof:** `store.test.ts` permissions, crash simulation, lock, migration.

## Threat 7 — TLS misconfiguration

- **Controls:** `minVersion` 1.2/1.3; SNI check when `domain` is set; a wrong-SNI client is
  rejected; certificate rotation is a rebind (Bun has no `setSecureContext`).
- **Proof:** `server.test.ts` TLS tests.
- **Open:** a certificate expiry warning in the TUI (G-17) is not implemented. G8-5.

## Threat 8 — resource exhaustion through the queue

- **Controls:** `queue.maxLength` (admission past it is rejected by the core's timeout path
  in the adapter; the core tracks `maxQueueLength`), `queue.timeoutMs` → 529 with
  `retry-after`; slot accounting is exactly-once (`finalize`), verified by the 240-request
  soak with zero leaked slots.
- **Proof:** `adapter.test.ts` queue timeout; `soak.test.ts`.

## Out of scope (documented boundaries)

- The fork's legacy `serve`/login/update/CAPTCHA code still dials directly; the gateway does
  not call it (ADR-013, `leak-check.md`). Routing it through the dialer is G-13.
- No authentication of `/v1/*` beyond the CIDR allow-list today (the proxy-key gate is the
  fork's own and is not enabled on the gateway listener). This is the single most important
  hardening gap for a real LAN deployment — see G8-1 and `README.fork.md` (G10).
