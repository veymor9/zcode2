# ADR-006 — Config schema and hot reload

Date: 2026-11-28. Status: accepted. Contract: §6.14, R-11.

## Context

The fork loads config once at boot and only performs surgical YAML edits for `provider` and
`plan`. The gateway needs live-editable aliases, scheduler parameters, accounts and TLS
settings without dropping in-flight streams (F-05, G-14).

## Decision

- The gateway's keys live in a new `gateway:` section of the same `config.yaml` (plus a
  separate `accounts/` store). Unknown future upstream keys keep loading (already true: the
  loader ignores unknown keys).
- **Hot reload** watches the config file (mtime + size, 1 s debounce) and applies only
  gateway keys. In-flight requests keep their admission-time snapshot (model, cap, queue
  params). TLS cert/key reload is a separate watcher so a certificate rotation does not churn
  aliases.
- Invalid new config is rejected atomically: the old config stays, the error is logged and
  surfaced in the TUI (G-14).
- `--config` flag and env overrides work as today; env wins over YAML.

```yaml
gateway:
  server:   { bind: [0.0.0.0], port: 601, domain: gw.example.com, maxBodyBytes: 33554432 }
  tls:      { certFile: ..., keyFile: ..., minVersion: "1.2", reloadOnChange: true }
  access:   { allowCidrs: [192.168.0.0/16, 10.0.0.0/8, 172.16.0.0/12, 127.0.0.1/32], tokens: [] }
  egress:   { socks5: "socks5h://host:port", failClosed: true, pool: { maxIdle: 32, idleMs: 60000 } }
  models:   { aliases: {}, default: glm-5.3-flash, echoRequestedModel: false }
  scheduler:{ perAccountCap: 3, affinityMaxWaitMs: 3000, queue: { maxLength: 200, timeoutMs: 300000, keepaliveMs: 5000, mode: k1, priority: fifo } }
  accounts: { root: ./data }
  stats:    { windows: [50, 100], ringSize: 1000 }
```

## Consequences

- Defaults preserve upstream behavior when `gateway:` is absent **except** where the PO wants
  new behavior on (listener/alias/scheduler) — those activate only when `gateway:` exists, so
  an untouched config still behaves exactly like upstream.

## References

- §6.14; `docs/GAPS.md` G-14.
