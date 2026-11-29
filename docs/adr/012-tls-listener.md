# ADR-012 — TLS listener and certificate reload

Date: 2026-11-28. Status: accepted. Contract: §6.14, F-05.

## Context

The fork's listener is plain `node:http` on `0.0.0.0:8080`. The gateway must listen on the
LAN (default port 601), optionally with a domain and TLS, and reload certificates without
dropping streams.

## Decision

- The gateway listener is a **separate** `node:https.createServer` (or `node:http` when TLS
  is off) beside the upstream server, started by the same process, built in
  `src/ext/gateway/listener.ts`. This avoids changing the upstream server's semantics for the
  existing routes. Route handling for the gateway surface is the one hook into
  `src/server/server.ts`.
- TLS: `certFile`/`keyFile` from config; `minVersion` default `1.2`; SNI check: if `domain`
  is configured, reject a `Host`/SNI mismatch with a protocol-correct error (but only for
  gateway routes; the existing routes keep their behavior).
- Reload: Bun 1.4.0's `node:https` server does **not** implement `setSecureContext`
  (measured 2026-11-28: the method is `undefined`). The gateway therefore watches the
  cert/key files (debounced) and performs a **listener rebind**: close the old server
  (existing connections finish, `closeIdleConnections` on shutdown) and start a new one on
  the same addresses/port with the new certificate. The listener is down only for the
  duration of a bind — milliseconds — and in-flight SSE streams are kept by not destroying
  active sockets on close. On a runtime that does implement `setSecureContext`, the code
  uses it and avoids the rebind. This deviates from the original "no restart" wording in
  §6.14; it is recorded here and in `docs/GAPS.md`.
- Port 601 is privileged: document `CAP_NET_BIND_SERVICE` (systemd `AmbientCapabilities`) in
  `deploy/`; tests use an unprivileged port and the config's port is exercised at G11.
- Access control: the baseline inbound CIDR allow-list (`access.allowCidrs`) is evaluated
  against the **socket peer address**, never a forwarded header (no `x-forwarded-for` trust).

## Consequences

- Two listeners (upstream's and the gateway's) is intentional: it keeps upstream untouched and
  lets the gateway bind a different address/port.
- A certificate error at boot fails the gateway listener but not the upstream server, so the
  process reports honestly instead of silently serving plain HTTP.

## References

- §6.14, G-01, G-17; `docs/RECON.md` §3 (port 601 unprivileged here).
