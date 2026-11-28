# ADR-010 — Per-account storage layout and atomic IO

Date: 2026-11-28. Status: accepted. Contract: §6.10, R-12.

## Context

The fork stores exactly one encrypted credential at `~/.zcode-proxy/credentials.json`
(atomic temp+rename at 0600, AES-GCM, key from `ZCODE_PROXY_CREDENTIAL_SECRET` or a
machine-derived seed). The gateway needs N accounts, each with its own device id and state,
without rewriting the fork's crypto.

## Decision

Layout under a configurable root (default `~/.zcode-gateway`):

```
<root>/accounts.json               # index only: [{id,label,enabled,solo,createdAt}] — no secrets
<root>/accounts/<id>/credentials.json   # the fork's credential blob, 0600
<root>/accounts/<id>/device.json        # {deviceId} 0600
<root>/accounts/<id>/state.json         # counters/state, no secrets
<root>/accounts/<id>/.lock              # advisory lock
```

- Reuse the fork's `saveCredential`/`loadCredential` crypto and atomic write, parameterized by
  path (a thin, 0600-safe `storeAt(path)` wrapper in `src/ext/accounts/`). The upstream
  `src/auth/store.ts` gets a one-line seam only if needed (see `FORK_PATCHES.md`).
- Every write: temp file in the same directory, `fsync`, `rename`, `fsync` the directory;
  mode 0600 file / 0700 dir. A per-account advisory lock guards concurrent writers.
- **Migration**: on first start with `gateway.accounts.root` configured, if the fork's legacy
  single store exists and `accounts.json` does not, import it as account 1 (copy, keep the
  original as `.backup`), generate its `deviceId` from/adjoining the existing
  `identity.deviceMid` so the account's identity is stable.
- Removal is confirmed and wipes the account directory (overwrite-then-unlink for 0600 files).

## Consequences

- Crash-safety is testable by injecting a failure between each step (T-11).
- Secrets never appear in `accounts.json` or in file names.

## References

- §6.10, R-12; `src/auth/store.ts` (upstream implementation reused).
