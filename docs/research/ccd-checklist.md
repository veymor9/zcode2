# CCD checklist (PO-run) — G9

The agent has no desktop client and no real account in its environment (Q-5), so G9's
real-client matrix is a **PO-run checklist**. Run it on the machine with the accounts and a
reachable SOCKS5 proxy, then return the logs; the agent analyzes them and fixes what fails.

## Setup

1. Start the gateway with a config that has `gateway.egress.socks5`, at least one account
   (`accounts/` populated, see README.fork.md), and TLS on a domain (or plain `http://` on a
   LAN address for a first pass).
2. Point CCD at it: set `ANTHROPIC_BASE_URL` to the gateway URL (and the API key to a
   configured `access.tokens` value if tokens are set).
3. From the gateway host: `BASE_URL=... GATEWAY_TOKEN=... scripts/ext/ccd-scenario.sh` and
   save the output.

## Scenarios (each: what to do, what to observe, what to paste back)

| # | Do | Expect | Paste back |
|---|---|---|---|
| 1 | Open a plain chat, one message | A streamed answer; `event: message_start` then deltas then `message_stop` | The gateway log line for the request (status, TTFB, tokens) |
| 2 | Use a tool (read a file) | A `tool_use` block streams; CCD runs the tool and continues | Same |
| 3 | Spawn several sub-agents at once (more than `perAccountCap`) | All eventually answer; the TUI/status shows requests queued then dispatched; no errors in CCD | `GET /gateway/status` output (from loopback) right after spawning |
| 4 | A long conversation that crosses the 5-minute cache TTL | Answers continue; the status cache-hit ratio drops then recovers | Two `/gateway/status` snapshots (before/after) |
| 5 | Cancel a request mid-stream | Gateway aborts upstream; the slot frees (queue drains) | The log line for the cancelled request |
| 6 | Force an upstream error (e.g. revoke one account) | The request fails over to the other account, or returns a protocol-correct 429/529 with `retry-after` | The log line(s) and the CCD error text |
| 7 | Switch the model in the UI between two aliases | Both resolve to the configured target; answers come back | The two request log lines (model in → model out) |
| 8 | Restart the gateway mid-session | CCD reconnects; the next message succeeds; the account store survives | The gateway startup line and the next request line |

## What to send back

- The full output of `scripts/ext/ccd-scenario.sh`.
- The gateway console log (redact anything you consider sensitive; the gateway itself never
  logs bodies or credentials).
- For scenarios 3, 4: `curl -H "x-gateway-token: <token>" http://127.0.0.1:<port>/gateway/status`
  from the gateway host, twice.

## What the agent will do with it

Compare observed behavior to the contracts (ADR-002/003/005), fix any mismatch, and record
the CCD version and header set it actually sent (RQ-01/03/04 become VERIFIED for that
version). Until then those remain UNVERIFIED and the design tolerates them (alias table is
config; classifier falls back to `main`; unknown paths 404 once).
