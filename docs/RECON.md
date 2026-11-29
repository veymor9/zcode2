# RECON — Gate G0 baseline

Recorded 2026-11-28 by the executing agent (Hat: Recon Analyst). Facts here are the
output of reading the checkout and probing this host, not of memory. Anything that
could not be verified from this host is marked **UNVERIFIED** with the reason.

## 1. Repository identity and fork point

| Item | Value | Source |
|---|---|---|
| Product | `zcode-proxy` v4.9.1 — turns a Z.AI / BigModel (Zhipu) GLM coding plan into OpenAI-, Anthropic- and Responses-format APIs on a local port | `package.json:2-3`, `src/index.ts:57`, `README_EN.md` |
| Upstream project | `TriDefender/zcode-api` (GitHub) | `README_EN.md:35`, `src/update/check.ts:31` |
| Fork remote | `origin` = `git@github.com:veymor9/zcode2.git` (SSH) — **the only remote configured** | `git remote -v` |
| Branch / HEAD | `master` @ `dc7ca6072b558557ce1a8ab89095c7e7d5bdb05e`; equals `origin/master`; clean tree | `git rev-parse`, `git status` |
| History | 324 commits, 58 merge commits, first commit 2026-06-16, newest 2026-11-27 | `git log` |
| Authorship | 244 commits `TriDefender`, 26 `github-actions[bot]` (version bumps), the rest contributors; the fork itself has added no commits yet (its commit set is identical to upstream) | `git log --format='%an'` |
| Fork point | **UNVERIFIED as a diff**: `git fetch https://github.com/TriDefender/zcode-api.git master` returned exactly the same commit `dc7ca60` as this fork's `origin/master`, so at the time of recon the fork carries **no divergence from upstream**. Confirmed via a temporary ref, then removed. | `git ls-remote`/`git fetch` |
| Upstream remote | Not configured. G2 must add one (see Gaps). | `git remote -v` |

Because there is no divergence today, the "summarize what the fork already changed"
item of G0 is empty: every file is upstream's. That makes the merge-friendliness
contract (§6.12) maximally strict — all new work must arrive as `src/ext/**` plus
thin hooks.

## 2. Runtime and build facts

| Item | Value | Source |
|---|---|---|
| Language | TypeScript, ESM (`"type": "module"`) | `package.json:4-5` |
| Runtime | Bun (coding target); Node 26 is only the Android bundle's runtime | `src/server/server.ts:1-8`, `src/runtime/node-fetch-compat.ts:1-20` |
| Runtime deps | `happy-dom ^20.11.6` (captcha solver DOM), `undici ^8.10.0` (Node fetch dispatcher), `yaml ^2.5.0` | `package.json:19-23` |
| Dev deps | `@types/bun`, `esbuild ^0.28.1` (Android bundle) | `package.json:24-27` |
| Test runner | `bun test` — colocated `*.test.ts`, 72 files | `package.json:9`; baseline run §6 |
| Type check | `bun x tsc --noEmit` — clean at HEAD | baseline run §6 |
| Single-file build | `bun build --compile --target bun-linux-x64`; assets embedded via `with { type: "text" \| "json" \| "file" }` imports (`webui.txt`, `login-page.txt`, `panel-page.txt`, `zcode_system.json`, `official-*.json`, captcha worker bundle) | `package.json:10-14`, `scripts/build-fork-worker.ts` |
| CI | GitHub Actions: Bun **1.4.0 pinned** (a comment records a 1.4.5 keep-alive timer drift incident), `bun install --frozen-lockfile`, `tsc --noEmit`, `bun test`; 5-minute job timeout | `.github/workflows/ci.yml:29-44` |
| Release | matrix build of 5 platform binaries + signed APK + GHCR image; version bump injected into `package.json` and `src/index.ts` | `.github/workflows/release.yml` |
| Container | Two-stage `oven/bun:1.4.0-alpine`; runtime only ships the bundle, `ZCODE_PROXY_CONFIG=/data/config.yaml`, CMD `bun index.js serve` | `Dockerfile` |
| Android | Kotlin Compose shell that extracts and runs `dist/android/server.cjs` under Node and drives the proxy over a loopback JSON control protocol | `Android-APP/`, `src/android/control.ts` |

## 3. Host environment (this session)

| Item | Value |
|---|---|
| OS | AlmaLinux 9.9 (Chartreuse Bobcat), `/etc/os-release` |
| Kernel | `5.14.0-741.27.1.el9_9.x86_64` |
| glibc | 2.34 |
| systemd | 252 (present, but **this session is not a systemd-managed environment**; PID 1 is a sandbox shell) |
| SELinux | `Disabled` |
| Privileges | uid 1000 `zcode`; `no_new_privs` set, `sudo` refuses; `CapEff: 0` |
| Network interfaces | **only `lo`** — no LAN NIC in this sandbox. PMTU/route table empty. |
| Unprivileged port floor | `net.ipv4.ip_unprivileged_port_start = 1024` → binding 601 as this user returns `EACCES`; 8080 binds fine |
| Namespace tooling | `unshare -Urn` → **Operation not permitted** (permission denied by the sandbox) |
| Tracing | `strace -f -e trace=network` works; `tcpdump` absent; `capsh`, `nsenter` present |
| Bun | **not on PATH**. Downloaded and verified working from npm platform packages (see §8). CI pin **1.4.0** verified; latest **1.4.5** also verified. |
| Node / npm | Node v26.13.1, npm 12.2.3 |
| Outbound reachability from the sandbox | `github.com` 200; `api.anthropic.com` reachable (401); npm registry 200; `bun.sh` **blocked by the egress allowlist**; sandbox's own HTTP CONNECT proxy is `127.0.0.1:3128` |
| Writability | Repo and `$TMPDIR` writable; `$HOME` root, `$HOME/.bun`, `$HOME/.local`, `/usr/local/bin` are **read-only** to this user; `node_modules/` installable inside the repo |
| Git identity | **not configured** (`user.name`/`user.email` unset) — commits will need `-c user.name=... -c user.email=...` or a config, to be decided with the PO |

## 4. Architecture map (source, not memory)

### 4.1 Size
~50,473 lines of TS in `src/`, of which ~28,530 are tests. Largest non-test areas, by
lines: `src/proxy/` 9,733 (handler 54 KB alone, captcha stack ~200 KB incl.
`captcha-happy.ts` 115 KB, `client-signing.ts`, `ordered-transport.ts`,
`responses-handler.ts`), `src/translator/` 3,554, `src/server/` 1,942,
`src/media/` 1,705, `src/tui/` 1,657, `src/async/` 1,499, `src/mcp/` 1,260,
`src/config/` 1,050, `src/auth/` 981, `src/claim/` 847, `src/highspeed/` 759,
`src/android/` 412, `src/provider/` 322, `src/update/` 277, `src/runtime/` 147,
`src/responses/` 102.

### 4.2 Entry points
- `src/index.ts` (39 KB) is the single entry.
  - `main()` (`:59`) → `runCli()` (`:93`): `--cli`/`serve` classic dispatch; `tui`/no-arg → `launchTui` (dynamic import of `src/tui/app.ts`); `auth login|logout|status`; `claim`; `quota`; `android`; `version`; `help`.
  - Top-of-file side effect: process-wide Happy Eyeballs default for `node:net` when running on Node (`:12-19`).
  - `VERSION` is a literal at `:57` — the release workflow rewrites it.
- `src/server/server.ts` — `startServer(opts)` (`:241`) creates `node:http.createServer`; the route table lives in `createFetchHandler` (`:61-229`). Node `IncomingMessage` → Web `Request` and back (`nodeReqToWebRequest`, `writeWebResponseToNodeResp`), with a client-abort `AbortController`.
- `src/tui/app.ts` + `frame.ts` — hand-rolled ANSI renderer (no Ink/React). Cards: Settings & Login, Quota, Proxy Server, Logs; SGR mouse; key bindings; console stdout/stderr interception into the log pane.

### 4.3 Route table (today)
| Path | Method | Handler | Notes |
|---|---|---|---|
| any | OPTIONS | inline | CORS preflight; CORS headers emitted only when `auth.proxyApiKey` is set |
| `/webui`, `/webui/*` | GET | embedded HTML | tokenless |
| `/login` | GET | static page | tokenless, only when the login host is wired |
| `/login/start`, `/login/status` | POST, GET | `login-handler.ts` | after the proxy-key gate, 8 KB body cap |
| `/v1/chat/completions` | POST | `handleChatCompletions` → `proxyRequest(req,"openai")` | |
| `/v1/responses` | POST | `handleResponsesRoute` | gated by `config.responses.enabled` |
| `/v1/models` | GET | `handleListModels` | local; two shapes (OpenAI `data[]`, and a Codex `models[]` envelope when `client_version` query is present) |
| `/quota` | GET | `handleQuota` | billing plane |
| `/v1/messages` | POST | `handleMessages` → `proxyRequest(req,"anthropic")` | |
| `/async/v1/messages`, `/async/v1/chat/completions`, `/async/v1/health` | POST/POST/GET | `routes-async.ts` | gated by `config.async.enabled`; explicit 400 on start-plan |
| `/mcp` | POST/GET/DELETE | `handleMcpRoute` | gated by `config.mcp.gateway.enabled` |
| `/api/v3/auc/bigmodel/recognize/flash`, `/api/v3/auc/bigmodel/{submit,query}`, `/api/v3/tts/create` | POST | `routes-media.ts` | gated by `config.media.enabled`; submit/query always 501 |
| `/health`, `/` | GET | inline | `{status:"ok",provider}` |
| anything else | any | `errorResponse(404…)` | Anthropic-shaped error |

### 4.4 Upstream request path (`src/proxy/handler.ts` `proxyRequest`)
1. Body read as string (64 MiB cap), optional JSONL dump of phases behind `ZCODE_DUMP_UPSTREAM` (`src/proxy/dump.ts`).
2. Credential from `AuthManager.getCredential()` — **single credential** (`src/auth/manager.ts:23-32`; a comment says there is deliberately no proactive refresh, login flows never populate `expiresAt`); failure → 503.
3. Mode: both plans post an **Anthropic-format upstream**; OpenAI clients are translated before the request builder (`src/translator/`). The Anthropic→OpenAI request translator is dead code kept for parity.
4. Session affinity/inference: `src/proxy/session-context.ts` + `client-session.ts`, config `clientIdentity.mode=enforce|observe|off` with TTL and LRU — **this is the closest existing analogue to MASTER_PROMPT §6.5's chain affinity and §6.8's classification**.
5. Body transforms: `stream_options.include_usage`, start-plan system-block prepend (`src/proxy/system-prompt.ts`), cache_control rewrite, `metadata.user_id` device/session blob (`src/proxy/trace-headers.ts`).
6. High-speed card path (coding-plan): model rewrite + auth swap + URL reroute (`src/highspeed/`), and such requests are never signed.
7. Captcha acquisition (start-plan only, lazy dynamic import — the module comment asserts "coding-plan never loads captcha"): on failure → 503 `captcha_solver_failed`, deliberately fail-closed. **See §7 on what this solver is.**
8. Upstream URL and headers: `src/proxy/upstream.ts` `buildUpstreamURL` / `buildAuthHeaders` / `buildUpstreamHeaderPairs`. Coding-plan Anthropic sends **both** `x-api-key` and `Authorization: Bearer` + `anthropic-version: 2023-06-01`; ZCode identity headers (`User-Agent: ZCode/... ai-sdk/anthropic/3.0.81`, `X-Title`, `X-ZCode-Agent`, referer, language/timezone, platform) and trace headers (`x-request-id`, `x-zcode-trace-id`, `x-query-id`, `x-session-id`, `x-zcode-session-type`). From the client, only `anthropic-beta` is forwarded (`upstream.ts:158-169`) — everything else is rebuilt.
9. Endpoint routing and client signing: `src/proxy/endpoint-routing.ts` (remote `from→to` table, fail-open, 5-minute success TTL), `src/proxy/client-signing.ts` (Ed25519 + PoW handshake on `/api/paas/.../v2/client`, fail-open).
10. Transport: `fetch` with `decompress:false`, or a raw-socket ordered transport (`src/proxy/ordered-transport.ts`) when an explicit/enforced session exists.
11. Retries: `dispatchWithConnectRetry` — 3 attempts, 500 ms × attempt, only pre-write connect failures.
12. Errors: translate-mode upstream errors pass through with real status/body; `errorResponse(status,type,message)` produces the Anthropic envelope `{error:{type,message}}`.
13. Streaming: upstream `ReadableStream` is tee'd — one branch verbatim to the client, one to `observeStream` (`stream-metrics.ts`) that parses `data:` frames for the request-table row. SSE re-writing only in translate mode (`src/translator/sse-translator.ts`).
14. Timeouts: **deliberately none on LLM calls** (`handler.ts` comment); the Node build disables undici's 300 s defaults (`src/runtime/node-fetch-compat.ts`). Server socket timeouts: `requestTimeout=600_000`, `keepAliveTimeout=120_000`, `headersTimeout=600_000`; `/async/`, `/mcp/`, `/api/v3/` get 24 h per request.

### 4.5 Login, token storage, device identity
- `src/auth/oauth.ts` (20 KB) — Z.AI OAuth CLI-poll flow: `POST /api/v1/oauth/cli/init`, open `authorize_url`, poll `/oauth/cli/poll/{id}`; `zai_cn` rides the same zcode endpoint and surfaces the BigModel chain. Deprecated BigModel paste mode has been removed.
- `src/auth/store.ts` — **single** AES-GCM-encrypted credential blob at `~/.zcode-proxy/credentials.json` (override `ZCODE_PROXY_STORE_DIR`), key = SHA-256 of `ZCODE_PROXY_CREDENTIAL_SECRET` or a machine-derived seed; atomic temp+rename write at 0600; legacy XOR key kept only for a one-shot decrypt migration; corrupt/stale file is treated as "not logged in".
- `src/auth/manager.ts` — in-memory single credential, hot-swapped by serve/TUI/panel login and logout.
- `src/auth/resolver.ts` — `KeyResolver` hitting `https://api.z.ai/api/auth/z/login` to mint the provider API key.
- Device identity: config `identity.deviceMid` (a UUID generated once at first login/config creation, `src/index.ts:941`); Android injects it via `ZCODE_IDENTITY_DEVICE_MID`. Used as `X-Device-Mid` on billing-plane calls and inside `metadata.user_id` on LLM calls. **No per-account map.**

### 4.6 Provider chain
`src/provider/providers.ts`: `zai` → `api.z.ai/api/anthropic` + `api.z.ai/api/coding/paas/v4` + `api.z.ai`; `zai_cn` and the legacy `bigmodel` → `open.bigmodel.cn/api/anthropic`, `/api/coding/paas/v4`, `open.bigmodel.cn`. `src/provider/models.ts` pins a GLM catalog (context/max-output/reasoning/vision); `src/provider/reasoning.ts` encodes GLM-5.3/5.4 reasoning-effort ↔ `thinking.budget_tokens` (budgets 8k/16k/32k).

**There is no Anthropic/Claude upstream anywhere in this tree.** Grep for `anthropic.com` finds nothing; "Anthropic" appears only as the wire *format* the fork speaks, not as an upstream. An implementation that reached `api.anthropic.com` would therefore be a **new upstream family** (OAuth to Anthropic + a request builder), which does not exist today.

**PO decision, 2026-11-28 (Q-1):** the gateway's upstream is **Z.AI**, with `glm-5.3-flash` as
the serving model. Anthropic is the protocol **only between CCD and the gateway**; between
the gateway and Z.AI the fork's original protocol (requests, identity headers, signing,
plan routing — the code mapped above) stays untouched. Model ids arriving from CCD
(Claude-style) are **aliased in config** to `glm-5.3-flash`. Consequently the "multi-account"
store manages Z.AI accounts, and the SOCKS5 egress applies to all gateway-originated
traffic including Z.AI, login and update checks.

### 4.7 Other subsystems
- `src/translator/` (12 files, ~6.5 k lines): OpenAI↔Anthropic requests/responses, SSE translators, Responses↔Chat lifecycle. On the hot path for OpenAI-format clients and `/v1/responses`.
- `src/responses/store.ts`: in-memory LRU+TTL store emulating `previous_response_id`.
- `src/mcp/`: one aggregated streamable-HTTP `/mcp` endpoint exposing official plugin servers' tools plus locally implemented media-generation tools; outbound calls carry a Bearer JWT + Bigmodel identity triple; per-credential cache. Separate plane from LLM traffic.
- `src/media/`: Volcano-shaped REST faces translated to ToolHub REST + a `video_edit` MCP upstream; idempotency-key retries; body caps. Separate plane.
- `src/highspeed/`: background ~1/s card draw loop, single card slot, session affinity, idle self-extinguish. *Does* mutate LLM traffic (model rewrite, auth swap, URL reroute, signing disabled).
- `src/claim/`: weekend/trial-plan auto-claimer; billing plane.
- `src/async/`: off-peak ticket-queue bridge (WAIT→READY→DONE, SSE keepalives during the wait); this is the only existing client-facing queue in the tree, and it is **not** a concurrency admission queue.
- `src/update/check.ts`: one-shot GitHub `/releases/latest` check; silent failure; `ZCODE_UPDATE_CHECK=off`, `ZCODE_UPDATE_SKIP`.
- `src/tui/`: `app.ts` (695 lines, alt-screen, raw mode, 33 ms throttle, mouse), `frame.ts` (652 lines, pure `buildFrame` returning text + click regions), `log-pane.ts`, `keys.ts`, `width.ts` (wcwidth subset for CJK).

### 4.8 Configuration
`src/config/loader.ts` (460 lines, hand-rolled validation) + `src/config/types.ts` (288) + `config.example.yaml` (252, byte-identical to the inlined template in `src/config/template.ts`, enforced by `template.test.ts`). Sections and key defaults:

```
server          port 8080, host 0.0.0.0
auth            proxyApiKey (env ZCODE_PROXY_API_KEY); oauthCredentialsPath parsed but ignored
provider        zai | zai_cn (legacy bigmodel folds into zai_cn)
plan            coding-plan | start-plan
providers.zai   anthropicBase https://api.z.ai/api/anthropic, openaiBase …/api/coding/paas/v4
providers.zai_cn  bigmodel chain
defaultModel    glm-5.3
models[]        [glm-5.3, glm-5.3-flash] — advertised list, drives /v1/models; NOT a whitelist
identity        sourceTitle cli, refererOrigin https://zcode.z.ai, deviceMid (auto UUID)
clientIdentity  mode enforce|observe|off, ttlSeconds 900, maxSessions 1024
responses       enabled true, store.maxEntries 1000, store.ttlMs 86400000
mcp.gateway     enabled true, upstreamOrigin https://zcode.z.ai
media           enabled true, upstreamOrigin
async           enabled false, origin, pollIntervalMs 5000, keepAliveIntervalMs 3000, maxWaitMs 0, maxRetries 3
claim           enabled true, auto true, origin, pollIntervalMs 300000, cooldownMs 600000
endpointRouting enabled true, origin
clientSigning   enabled true
highspeed       enabled true, origin, models [glm-5.3, glm-5.2, glm-5.1]
logging         level info (parsed but inert)
```

Env overrides win over YAML; unknown keys are ignored; **no hot reload** (only surgical YAML edits by the TUI/panel via `src/config/edit.ts`). Env vars read directly at call sites: `ZCODE_PROXY_CONFIG`, `ZCODE_PANEL_{ENABLED,TOKEN,PORT,HOST}`, `ZCODE_CONTROL_PORT`, `ZCODE_DUMP_UPSTREAM`, `ZCODE_LOG_FORMAT`, `ZCODE_UPDATE_CHECK|SKIP`, `ZCODE_TUI_LOGFILE`, `ZCODE_IDENTITY_*`, `ZCODE_PROXY_CREDENTIAL_SECRET`, `ZCODE_PROXY_STORE_DIR`, the `CAPTCHA_*`/`ZCODE_CAPTCHA_*` families, `HTTP(S)_PROXY`, `ZCODE_ENV`.

### 4.9 Existing analogue features (for the gap table)
| MASTER_PROMPT feature | Present today? | Where |
|---|---|---|
| Model aliasing | No general mechanism. Only the highspeed card rewrite and `defaultModel` used by the async bridge when `model` is absent. Sync routes forward any model verbatim. | `highspeed/manager.ts`, `async/handler.ts` |
| `/v1/models` | Yes, local, two shapes | `server.ts:157`, `routes-openai.ts:74` |
| Concurrency cap / queue for LLM traffic | **No.** Only the off-peak ticket queue and an update-check single-flight. No semaphore per account anywhere. | — |
| Multi-account | **No.** One credential in memory, one encrypted blob on disk. | `auth/manager.ts`, `auth/store.ts` |
| SOCKS/HTTP proxy egress | **No for LLM traffic.** Only the captcha solver honours `HTTP_PROXY`/`HTTPS_PROXY` via an undici `ProxyAgent`; everything else uses global `fetch`. No SOCKS5 client. | `captcha-happy.ts:246-289` |
| Per-account device ids | **No.** One `identity.deviceMid` for the whole install. | `config/types.ts:34-48` |
| Session awareness | Yes, but for Z.AI cache affinity: inferred session ids + `x-session-id` forwarding | `proxy/session-context.ts`, `client-session.ts` |
| Live stats | Request table rows + stream metrics + TUI log pane; no 50/100 windows, no per-account stats | `proxy/handler.ts`, `tui/` |
| TLS listener | **No.** Plain HTTP. | `server.ts` |
| Config hot reload | **No.** | `config/loader.ts` |
| Headless mode | Yes (`--cli serve`), plus a token-gated web panel | `index.ts`, `server/panel.ts` |

## 5. Outbound network call-site inventory (feeds F-11 / G4)

Every site that opens a socket to the Internet, with its DI seam. All default to
`globalThis.fetch`; none supports a proxy.

| # | File:line | Purpose | Seam |
|---|---|---|---|
| 1 | `src/proxy/handler.ts:663` (`sendUpstreamRequest`) | the LLM upstream | `fetchImpl` via `ProxyHandlerOptions` |
| 2 | `src/proxy/responses-handler.ts:356` | `/v1/responses` upstream (after translation) | `fetchImpl` |
| 3 | `src/proxy/client-signing.ts:528, 550` | bigmodel.cn customer/org/API-key info (signing setup) | `fetchImpl` |
| 4 | `src/proxy/client-signing.ts:621` | signing handshake `/api/paas/c1f3a7e2/v2/client` | `fetchImpl` |
| 5 | `src/proxy/endpoint-routing.ts:271` | remote route table | `fetchImpl` |
| 6 | `src/proxy/captcha-happy.ts:287, 856, 2176` | captcha page/config assets; the only site honouring `HTTP(S)_PROXY` | direct `fetch`/`undiciFetch` |
| 7 | `src/proxy/captcha.ts` (`CONFIGS_API`) | captcha config mirror | `fetch` |
| 8 | `src/auth/oauth.ts:157` (generic) and `:374` (poll) | Z.AI OAuth | `fetchImpl` |
| 9 | `src/auth/resolver.ts:15, 38` | provider key minting (`api.z.ai/api/auth/z/login`) | `fetchImpl` |
| 10 | `src/claim/client.ts:237` | plan-claim billing plane | `fetchImpl` |
| 11 | `src/highspeed/manager.ts:336` | card draw | `fetchImpl` |
| 12 | `src/mcp/upstream.ts:162, 219, 270` | official MCP upstream | `fetchImpl` |
| 13 | `src/media/toolhub.ts:71`, `src/media/video-edit.ts:57` | ToolHub + video_edit MCP | `fetchImpl` |
| 14 | `src/server/routes-quota.ts:97` | quota/billing | `fetchImpl` (from `ServerOptions`) |
| 15 | `src/update/check.ts:206` | GitHub release check | `fetchImpl` |
| 16 | `src/async/client.ts:100`, `src/async/bridge.ts:193` | off-peak control plane + LLM call | `fetchImpl` |
| 17 | `src/index.ts:12-19` | sets Node's Happy Eyeballs default (not a call site, but it changes how DNS/connect happens) | — |

Also: `net.connect`/`tls.connect` inside `src/proxy/ordered-transport.ts` (raw-socket HTTP/1.1 to the **upstream LLM host**) and inside `src/proxy/captcha-happy.ts:264` (a comment about `net.connect`; the actual connect goes through fetch/undici). `route` handlers reach out only through the seams above.

**Consequence for G4:** the "single dialer" invariant of §6.11 can be satisfied by
replacing each `fetchImpl` default with the dialer-backed fetch plus a lint test, but
`ordered-transport.ts` (raw TCP) and the captcha solver are exceptions that must be
decided explicitly (see GAPS).

## 6. Baseline evidence (this host, 2026-11-28)

Commands run from the repo root with Bun 1.4.0 (the CI pin), installed as a
standalone binary under `$TMPDIR/bin/bun` (verified `bun --version` → `1.4.0`).

| Check | Command | Result |
|---|---|---|
| Dependency install | `bun install --frozen-lockfile` | 15 packages installed; `node_modules/` is gitignored |
| Test suite | `bun test` | **1283 pass, 0 fail, 3941 expect() calls, 72 files, 21.69 s** |
| Type check | `bun x tsc --noEmit` | exit 0, no output |
| Fork worker build | `bun run scripts/build-fork-worker.ts` | captcha worker bundled to `src/proxy/captcha-worker-entry.bundle.js` (gitignored) |
| Single-file build | `bun build --compile --target bun-linux-x64 src/index.ts --outfile $TMPDIR/dist-baseline/zcode-proxy-linux-x64` | 656 modules, 87,090,376-byte binary in ~0.5 s |
| Baseline binary smoke | `zcode-proxy-linux-x64 version` / `help` | prints `zcode-proxy 4.9.1` and the full usage text — **the untouched fork runs on this AlmaLinux 9.9 host** |
| Working tree after baseline | `git status --porcelain` | no tracked changes; only pre-existing untracked dotfiles enumerated in §1 |

## 7. Captcha subsystem — what it actually is

`src/proxy/captcha*.ts` is a **network-side CAPTCHA solver**: it fetches the challenge
page/config, renders it in `happy-dom` (a DOM implementation, hence the `happy-dom`
runtime dependency), solves the challenge and returns `verifyParam`/`region` tokens
that are then attached as headers on start-plan requests (`src/proxy/handler.ts:242-257`).
`captcha-worker-dispatch.ts` runs each solve in a worker thread (a warm pool on
Android); `captcha-cpu-governor.ts` throttles it. This is an evasion mechanism in the
vocabulary of MASTER_PROMPT R-13/A-06, which say "no CAPTCHA solving, no challenge
bypass, no fingerprint spoofing". It is also the fork's existing behaviour for the
start-plan login/request path, which the spec also says to keep compiling.

This is a **PO decision**, not an agent one: keep it untouched (it is upstream code the
new gateway never calls), remove it (large diff), or restrict it to the legacy Z.AI
path. Recorded as open question Q-6 and in `docs/GAPS.md`.

## 8. Toolchain bootstrap (reproducible)

Bun is not on PATH and this user cannot write outside the repo and `$TMPDIR`.
Verified working bootstrap, used for every command above:

```bash
# platform package = the standalone bun binary (the `bun` npm package is only an installer shim)
curl -sSL -o "$TMPDIR/bun.tgz" https://registry.npmjs.org/@oven/bun-linux-x64/-/bun-linux-x64-1.4.0.tgz
tar xzf "$TMPDIR/bun.tgz" -C "$TMPDIR"
mkdir -p "$TMPDIR/bin" && cp "$TMPDIR/package/bin/bun" "$TMPDIR/bin/bun" && chmod +x "$TMPDIR/bin/bun"
export PATH="$TMPDIR/bin:$PATH"
export TMPDIR="$TMPDIR" BUN_INSTALL_CACHE_DIR="$TMPDIR/bun-cache"
```

`bun.sh` (the official installer host) is **blocked** by this session's egress allowlist;
the npm platform package is the working alternative and serves the exact version CI
pins. A persistent install location is a PO decision (Q-3).

## 9. Research proxy probe (§4 of MASTER_PROMPT) — result

Probed from inside the planning sandbox on 2026-11-28. The research-proxy address (kept in the PO's environment, not in the repo) is
**not routed** from this session: `/dev/tcp` returns `Network is unreachable` and an
HTTP probe to `:901` returns connection refused. The session has only the `lo`
interface. No SOCKS5 greeting result could be recorded; per R-01 this stays
**UNVERIFIED**, and the probe must be re-run from a host on that LAN. See
`docs/research/proxy-probe.md` (stub) and open question Q-2.

## 10. Gaps this recon already proves (initial `docs/GAPS.md` content)

- G0-1: no upstream remote; G2 needs one for the sync rehearsal.
- G0-2: no git identity for committing (R-20 requires commits); PO to confirm the
  author name/email to use.
- G0-3: research proxy unreachable from this host; leak/LAN checks and G9's real-client
  runs need a host with a NIC and (for 601) the capability or a systemd unit.
- G0-4: no `Anthropic` upstream exists in the tree — the "Anthropic-protocol gateway"
  is a new upstream family, not a reconfiguration (Q-1).
- G0-5: the existing captcha solver conflicts with R-13/A-06 (Q-6).
- G0-6: `ordered-transport.ts` and the captcha solver are direct socket creators that
  §6.11's "single dialer" invariant does not cover without an explicit decision.
- G0-7: this sandbox cannot run `unshare`, has no `tcpdump`, and SELinux is off, so
  T-03/T-05/G11 host-level evidence must come from the PO's environment.

## 11. What G1 must capture (queued)

Endpoints CCD actually calls and what it needs (RQ-01); the current Anthropic docs
(RQ-02); model strings and beta flags (RQ-03); session/sub-session/sub-agent
identification (RQ-04); upstream concurrency semantics (RQ-05); rate-limit and
exhaustion signals (RQ-06); prompt-cache TTL behaviour (RQ-07); waiting/timeouts (RQ-08);
captcha/challenge classification (RQ-09); Bun SOCKS5 facts for the pinned version
(RQ-10). Each needs a capture rig and, for most, a real CCD pointed at a local
listener — access Q-5.
