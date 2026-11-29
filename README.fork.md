# ZCode Gateway (fork)

A multi-account Anthropic-protocol gateway for Claude Code Desktop, built on the
`zcode-proxy` fork of [TriDefender/zcode-api](https://github.com/TriDefender/zcode-api).

**What it does.** It listens on your LAN, speaks the **Anthropic Messages API** to Claude Code
Desktop (CCD), and forwards every request to **Z.AI** (`glm-5.3-flash`) through a **no-auth
SOCKS5 egress** with no DNS or IP leak. It spreads load across several Z.AI accounts under a
hard per-account concurrency cap, queues politely when all accounts are busy, keeps each
conversation on one account while its prompt cache is warm, and fails over before the first
byte is sent. It shows live statistics in the existing terminal UI and on a loopback-only
status endpoint.

> This fork does **not** talk to `api.anthropic.com`. Anthropic is the wire protocol **between
> CCD and the gateway**; between the gateway and Z.AI the original fork's protocol is used
> unchanged. See `docs/adr/001-upstream-family.md`.

---

## شروع سریع (فارسی)

۱. یک حساب Z.AI اضافه کنید: `bun run src/index.ts auth login zai` (سپس در TUI کلید `a`).
۲. در `config.yaml` بخش `gateway:` را تنظیم کنید (نمونه در `config.example.gateway.yaml`):
   `egress.socks5` را به پروکسی SOCKS5 خودتان بدهید (بدون یوزر/پس — فقط no-auth).
   اگر می‌خواهید روی LAN باز باشد `access.allowCidrs` و `access.tokens` را تنظیم کنید.
۳. `bun run src/index.ts serve` را اجرا کنید. آدرس `https://<domain>:601` (یا `http://<ip>:601`)
   را در CCD به‌عنوان `ANTHROPIC_BASE_URL` بگذارید و مدل را روی یکی از idهای alias
   (مثلاً `claude-opus-5-5`) قرار دهید؛ همه به `glm-5.3-flash` نگاشت می‌شوند.
۴. برای چند حساب، هر کدام را جدا لاگین کنید؛ گیتوی خودش بین آن‌ها توزیع می‌کند (سقف ۳ درخواست
   هم‌زمان به ازای هر حساب). در TUI کارت‌های Gateway/Accounts را ببینید.

هشدار: پراکنده‌کردن بار روی چند حساب مصرفی و عبور دادن یک ورود اشتراکی از یک گیتوی ممکن است با
شرایط استفادهٔ سرویس‌دهنده در تعارض باشد و به محدودیت یا مسدودی حساب منجر شود. این تصمیم با
شماست؛ گیتوی هیچ مکانیزم دور زدن چالش اضافه نمی‌کند (R-13).

---

## Features

- **Anthropic-protocol endpoint** for CCD: `POST /v1/messages` (stream and non-stream),
  `POST /v1/messages/count_tokens`, `GET /v1/models` and `/v1/models/{id}` in the official
  schema. Errors use the Anthropic envelope with a `request_id`.
- **Model aliasing**: any Claude-style id (dated, `[1m]`-suffixed, unknown) resolves to a
  configured target; unknown ids fall back to the default. The table is ordinary config
  (restart to change it).
- **Multi-account** with a hard **per-account cap** (default 3) and a **FIFO queue**; balanced
  fill (2/2/2 before any account gets a third), cache **affinity** per conversation, and
  failover before the first byte. Each account can use its **own SOCKS5 egress** (G-07).
- **SOCKS5-only egress** with remote DNS (hostname sent to the proxy), TLS verification through
  the tunnel, fail-closed, and a static guard that forbids any other socket creation in new code.
- **Live stats**: last 50 and last 100 requests (count, total, queue wait, TTFB, error rate,
  cache-hit ratio), global and per account.
- **Loopback status endpoint** (the supported live view) and **TUI panels** sharing one
  view-model (panel renderer tested; live wiring on the backlog, G8-6).
- **Optional TLS** on a domain, with SNI checks (certificate rotation needs a restart on
  Bun 1.4.0).
- **Single-file Bun binary** for Linux (and the other platforms the upstream project builds).

## Requirements

- Bun **1.4.0** (the version CI pins; install from npm: `@oven/bun-linux-x64@1.4.0`).
- A Z.AI account (coding-plan) logged in through the fork's flow.
- A no-auth SOCKS5 proxy reachable from the gateway host.

## First run (zero-config bootstrap)

The binary creates a working deployment on its first `gateway` start when no
`config.yaml` exists **next to the binary** (wherever you start it from): the config itself,
`ssl/`, `sessions/`, `data/` and `gateway-errors.log`. If a plain fork `config.yaml`
already exists without a `gateway:` section, that section is appended instead of failing. The generated config listens on **0.0.0.0:601**, uses the default
SOCKS5 egress, and carries a **freshly generated bearer token** (printed once). Drop
`ssl/fullchain.pem` + `ssl/privkey.pem` into `ssl/` and TLS turns on automatically; drop
one `sessions/<name>.json` per account into `sessions/` and each is imported at startup.

```bash
./zcode-proxy-linux-x64 gateway            # first run: bootstraps, then serves
./zcode-proxy-linux-x64 gateway --tui      # same, with the live dashboard
```

## Configuration

The gateway reads a new `gateway:` section from the same `config.yaml` the fork uses.
**When the section is absent the gateway is disabled and the fork behaves exactly as
upstream.** Full reference (every key, default, hot-reload status):

```yaml
gateway:
  enabled: true
  server:
    bind: ["0.0.0.0"]        # addresses to listen on
    port: 601                # default; privileged on Linux — use CAP_NET_BIND_SERVICE
    domain: gw.example.com   # optional; enables the SNI check
    maxBodyBytes: 33554432   # 32 MiB request cap (413 above it)
  tls:                       # optional; omit for plain HTTP on the LAN
    certFile: /etc/gateway/fullchain.pem
    keyFile: /etc/gateway/privkey.pem
    minVersion: "1.2"        # "1.2" or "1.3"
    reloadOnChange: true     # rotation is a listener rebind (Bun has no setSecureContext)
  access:
    allowCidrs: ["127.0.0.1/32", "::1/128", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"]
    tokens: []               # when non-empty, every route except /v1/models & health requires one
  egress:
    socks5: "socks5h://proxy.internal:1080"   # socks5 | socks5h, no credentials
    failClosed: true         # must be true; false is rejected
    caFile: /etc/gateway/upstream-ca.pem   # optional: private CA / pinning for the upstream TLS
    pool: { maxIdle: 32, idleMs: 60000 }
  models:
    aliases:
      claude-opus-5-5: glm-5.3-flash
      claude-sonnet-5-5: glm-5.3-flash
      "claude-*": glm-5.3-flash     # glob, declaration order
    default: glm-5.3-flash
    echoRequestedModel: false  # true rewrites `model` back to the requested id
  scheduler:
    perAccountCap: 3
    affinityMaxWaitMs: 3000
    queue: { maxLength: 200, timeoutMs: 300000, keepaliveMs: 5000, mode: k1, priority: fifo }
  accounts:
    root: ./data             # account store root (see Storage)
    sessionsDir: ./sessions  # scanned at startup: <name>.json -> account <name>
  quota:
    refreshMs: 180000        # refresh each account's credit every 3 minutes
    refreshAfterTokens: 2000000   # ...or sooner after 2M consumed tokens
  stats: { windows: [50, 100], ringSize: 1000 }
  logging:
    level: info
    file: ./gateway-errors.log   # warnings/errors appended for post-mortems
```

**TLS auto-detect**: when `ssl/fullchain.pem` and `ssl/privkey.pem` sit next to the
config and no explicit `tls:` block is present, TLS is enabled for `server.domain`.

**First run**: with no `config.yaml` next to the binary, the gateway creates the config,
`ssl/`, `sessions/`, `data/` and `gateway-errors.log` with defaults and prints a generated
bearer token. An existing config is never overwritten.

Hot reload: **not implemented yet** (ADR-006 design; tracked as G-14 in `docs/GAPS.md`).
The gateway reads the config at start and applies it to every request; change a key and
restart the service. TLS certificate rotation is also a restart on Bun 1.4.0 (there is no
`setSecureContext`); the readable cert file is re-read only at startup.

## Accounts and storage

Accounts live under `accounts.root`:

```
<root>/accounts.json                 index only (no secrets)
<root>/accounts/<id>/credentials.json  AES-GCM (the fork's format), 0600
<root>/accounts/<id>/device.json       { deviceId }, 0600
<root>/accounts/<id>/state.json        counters/state, no secrets
```

Add accounts with the CLI; each `add` mints a stable random id and device id:

```bash
# 1. Log the account in with the fork's own flow (writes ~/.zcode-proxy/credentials.json).
bun run src/index.ts auth login zai
# 2. Copy that file somewhere safe, then register it as a new gateway account.
cp ~/.zcode-proxy/credentials.json /tmp/acc2.json
bun run src/index.ts gateway accounts add acc2
bun run src/index.ts gateway accounts import acc2 /tmp/acc2.json
rm /tmp/acc2.json
# Log in again for the next account and repeat; list shows id/state/label.
bun run src/index.ts gateway accounts list
```

`import` accepts either a plain JSON credential (`accessToken`/`jwt`) or the fork's
`{ encrypted: … }` blob (decrypted with `ZCODE_PROXY_CREDENTIAL_SECRET`, then re-encrypted
under that same seed). `enable`/`disable`/`remove` manage an account without restarting the
gateway. **Migrating an existing single-account install**: the first gateway start imports
`~/.zcode-proxy/credentials.json` as account 1, non-destructively (the original file is kept),
reusing `identity.deviceMid` as that account's device id. If the legacy blob was encrypted
with a different `ZCODE_PROXY_CREDENTIAL_SECRET`, the import refuses (it verifies decryption
first) — set the same seed on both sides.

## Running

```bash
bun run src/index.ts gateway config.yaml   # headless: this is what the systemd unit runs
bun run src/index.ts serve                 # the fork's own dashboard server (no gateway listener)
```

`gateway` starts the gateway listener and nothing else; it needs the `gateway:` section. The
binary built with `bun run build:linux-x64` takes the same subcommand:
`./zcode-proxy-linux-x64 gateway /etc/zcode-gateway/config.yaml`. For a headless deployment use
`deploy/zcode-gateway.service` (it grants `CAP_NET_BIND_SERVICE` so port 601 works as the
unprivileged `gateway` user).

## Credit, priority and the exhaustion waitlist

Every account's coding-plan credit is scraped through the SOCKS5 egress (the same monitor
endpoint the official usage panel uses): on a **3-minute timer** and again once
**2M tokens** have been consumed since the last scrape (`gateway.quota`).

- **Dispatch preference** is credit-aware: the account with the most remaining credit wins;
  when credit is unknown the account's **priority** (set at add time with `--priority N`,
  higher wins) decides; ties fall back to balanced fill. Saturation (the per-account cap)
  always wins over credit — a full account is never picked.
- **Exhaustion**: an account whose credit is gone is parked on the **waitlist** (state
  `exhausted`, out of rotation). It returns automatically when a later scrape shows credit
  again, or when a human confirms with `gateway accounts release <name>`.
- The dashboard and `GET /gateway/status` show, per account: credit remaining / used share
  per window, plan level, live in-flight requests, total requests and waitlist state; plus
  queue depth, total requests and total in-flight across the gateway.

## Logging in an account

```bash
# The comfortable forms (all identical):
zcode-proxy gateway login <name> [--priority N] [--socks5 socks5h://host:port]
zcode-proxy gateway auth  <name> [...]
zcode-proxy gateway add   <name> [...]
zcode-proxy gateway accounts add <name> [...]

# Re-running `add <name>` for an existing account RE-LOGS IN: it replaces the
# credential, rewrites sessions/<name>.json, and releases auth_failed/exhausted.
```

`--no-login` registers the name first; `gateway accounts import <name> <file>`
attaches a credential later (accepts `{apiKey, secret}`, `{accessToken}`,
`{jwt}` or the fork's `{ encrypted }` blob).

### Per-account egress (G-07)

The upstream rate-limits per exit IP, so each account can leave through its own
SOCKS5 proxy:

```bash
zcode-proxy gateway accounts add alice --socks5 socks5h://192.168.7.7:904
zcode-proxy gateway accounts add bob   --socks5 socks5h://192.168.7.7:905
zcode-proxy gateway accounts socks5 alice socks5h://192.168.7.7:906   # change
zcode-proxy gateway accounts socks5 alice --clear                     # back to the default
```

The dashboard shows `via <host:port>` on each account. Accounts without their
own proxy use `gateway.egress.socks5`.

## Account names

`gateway accounts add <name>` accepts **lowercase a-z, 0-9 and underscore only** (1-64
chars). The name is the account label and its `sessions/<name>.json` file name; it is what
the dashboard shows.

## Statistics and status

- **Live dashboard**: `gateway --tui` renders the accounts panel (credit, live concurrency,
  totals, priority, waitlist), the 50/100 stats windows, aliases and recent requests; `r`
  refreshes credit, `q` quits. On a TTY it starts automatically; `--no-tui` forces it off.
- Headless / systemd: `GET /gateway/status` on **loopback only**, with `x-gateway-token` (or
  the configured `access.tokens[0]`) when a token is set. It returns the same view-model the
  dashboard renders (no secrets).
- `add`/`import` also work from a headless shell; `release` returns a parked account to
  rotation without a restart.

## Security and privacy

- **Egress is SOCKS5-only and fail-closed**: no direct connection is ever attempted; DNS for
  upstream names resolves at the proxy (hostname addressing). Errors never reveal the proxy.
- **Inbound**: CIDR allow-list against the socket peer (never a forwarded header); optional
  tokens on every non-bootstrap route. The status endpoint is loopback-only.
- **Secrets**: never logged; the status/TUI show a shortened device id. Storage is 0600/0700
  and crash-safe.
- **No evasion**: the gateway never calls the fork's CAPTCHA solver and adds none (R-13). It
  serves coding-plan accounts; a challenge on that path is a defect, not something to solve.

Read `docs/SECURITY.md` for the full threat model.

## Testing and building

```bash
bun test                 # full suite (the gateway's tests live under src/ext/**)
bun x tsc --noEmit       # type check
bun run build:linux-x64  # single-file binary
```

The gateway adds ~320 tests under `src/ext/`; the full suite is ~1500.

## Upstream merges

New code lives in `src/ext/`; upstream files receive thin hooks recorded in
`FORK_PATCHES.md` (currently one: `src/tui/frame.ts`, +9 lines). Rehearse a merge with
`scripts/ext/upstream-sync.sh` (fetches `TriDefender/zcode-api`, merges into a throwaway
branch, prints conflicts and the touch-count; budget 12 files / 150 lines).

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Gateway does not start, "egress… required" | `gateway.egress.socks5` missing — direct dialing is not allowed by design. |
| CCD gets 502 `api_error` | The SOCKS5 proxy is unreachable; the gateway fails closed. Check the proxy. |
| CCD gets 401 | A token is configured (`access.tokens`); CCD must send it. |
| `EACCES` binding port 601 | It is privileged; use systemd `CAP_NET_BIND_SERVICE` or a high port. |
| Certificate change not picked up | Bun 1.4.0 has no `setSecureContext`; restart the service so the listener re-reads the files. |
| Account shows `auth_failed` | Re-run the fork's login, then `gateway accounts import <id> <cred.json>`; a fresh credential clears the latch. |

## Risk note

Spreading load across several consumer accounts, and routing a subscription login through a
gateway, may conflict with the provider's terms and could lead to restrictions or bans. This is
the operator's decision. The gateway keeps conservative defaults and adds no evasion.

## License

Inherits the upstream project's **CC BY-NC-SA 4.0** license; see `LICENSE`.
