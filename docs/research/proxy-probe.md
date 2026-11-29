# Research proxy probe (§4)

Status: **UNVERIFIED — address unreachable from the planning host.** Re-run from a host
on that LAN before G4 and replace this file with measured results.

## Attempted (2026-11-28, planning sandbox)

| Port | Method | Result |
|---|---|---|
| 901-909 | SOCKS5 greeting `05 01 00` over `/dev/tcp` | `Network is unreachable` (the sandbox has only `lo`; no route to the proxy host) |
| 901 | HTTP `GET /` via `curl` | connection refused |

No greeting bytes were exchanged, so nothing can be said about method negotiation,
ATYP support, exit IP, latency or stability. This is an environment limitation, not a
finding about the proxy.

## Probe procedure to run (MASTER_PROMPT §4)

For each port `n` in 901..909:

```bash
# 1. SOCKS5 greeting, method 0x00 only
printf '\x05\x01\x00' | timeout 5 nc -w 3 "$RESEARCH_PROXY" $n | od -An -tx1

# 2. Through working ports: exit IP, TLS reachability, latency, 20-request stability
curl -sS --socks5-hostname "$RESEARCH_PROXY":$n https://api.ipify.org
curl -sS --socks5-hostname "$RESEARCH_PROXY":$n -o /dev/null -w '%{http_code} %{time_total}\n' https://api.anthropic.com/
for i in $(seq 20); do curl -sS --socks5-hostname "$RESEARCH_PROXY":$n -o /dev/null -w '%{http_code} %{time_total}\n' https://www.gstatic.com/generate_204; done
```

Record per port: greeting reply (0x05 0x00 = no-auth OK), CONNECT ATYP 0x03 support,
exit IP, TLS reachability of `api.anthropic.com`, p50/p95 latency over 20 sequential
requests, any errors, and whether the exit IP differs between ports. Per R-14 these
ports are for research and tests only: never hardcode or commit them, do not hammer
them, and never use them for product traffic.

## Contract impact

Until this probe has results, F-01's "works through the research probe" smoke test (G4
exit criterion) is UNVERIFIED. The dialer design itself does not depend on it (mock
SOCKS5 tests carry the contract).
