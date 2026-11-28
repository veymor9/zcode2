#!/usr/bin/env bash
# CCD compatibility scenario (G9, MASTER_PROMPT §7 G9).
#
# Runs a scripted battery against a RUNNING gateway, independent of the desktop
# client, so the PO can execute it on the machine that has the real accounts and
# the reachable SOCKS5 proxy, then hand the output back for analysis.
#
# Usage:
#   BASE_URL=https://gw.example:601 GATEWAY_TOKEN=... ./scripts/ext/ccd-scenario.sh
#
# Every step prints "PASS <name>" or "FAIL <name>: <why>". The script never
# prints credentials or bodies (it sends fixed innocuous prompts and prints only
# status codes and small structural checks).
set -uo pipefail

BASE_URL="${BASE_URL:?set BASE_URL, e.g. https://gw.example:601}"
TOKEN="${GATEWAY_TOKEN:-}"
MODEL="${MODEL:-claude-opus-5-5}"
CURL=(curl -sS --max-time 120)
if [ -n "$TOKEN" ]; then CURL+=(-H "x-api-key: $TOKEN"); fi
FAILS=0

pass() { echo "PASS $1"; }
fail() { echo "FAIL $1: $2"; FAILS=$((FAILS+1)); }

echo "== CCD scenario against $BASE_URL (model $MODEL) =="

# 1. Model discovery (local, works even with no account).
body=$("${CURL[@]}" "$BASE_URL/v1/models" || true)
echo "$body" | grep -q '"data"' && pass "models_list" || fail "models_list" "no data[]"
id=$(echo "$body" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p' | head -1)
[ -n "$id" ] && pass "models_first_id ($id)" || fail "models_first_id" "empty"

# 2. Non-streaming message.
code=$("${CURL[@]}" -o /dev/null -w '%{http_code}' -X POST "$BASE_URL/v1/messages" \
  -H 'content-type: application/json' \
  -d "{\"model\":\"$MODEL\",\"max_tokens\":64,\"messages\":[{\"role\":\"user\",\"content\":\"Reply with the single word: ok\"}]}")
[ "$code" = "200" ] && pass "messages_plain" || fail "messages_plain" "status $code"

# 3. Streaming message: first event message_start, last message_stop.
stream=$("${CURL[@]}" -N -X POST "$BASE_URL/v1/messages" \
  -H 'content-type: application/json' \
  -d "{\"model\":\"$MODEL\",\"max_tokens\":64,\"stream\":true,\"messages\":[{\"role\":\"user\",\"content\":\"Count to three.\"}]}" || true)
echo "$stream" | head -3 | grep -q 'event: message_start' && pass "stream_message_start" || fail "stream_message_start" "no message_start"
echo "$stream" | grep -q 'event: message_stop' && pass "stream_message_stop" || fail "stream_message_stop" "no message_stop"

# 4. Alias: an unknown/Claude-style id must resolve (not 404) — send a cheap call.
code=$("${CURL[@]}" -o /dev/null -w '%{http_code}' -X POST "$BASE_URL/v1/messages" \
  -H 'content-type: application/json' \
  -d '{"model":"claude-sonnet-4-5-20250929","max_tokens":16,"messages":[{"role":"user","content":"hi"}]}')
[ "$code" = "200" ] && pass "alias_dated_id" || fail "alias_dated_id" "status $code"

# 5. Unknown model still accepted (default fallback) and served.
code=$("${CURL[@]}" -o /dev/null -w '%{http_code}' -X POST "$BASE_URL/v1/messages" \
  -H 'content-type: application/json' -d '{"model":"totally-unknown","max_tokens":16,"messages":[{"role":"user","content":"hi"}]}')
[ "$code" = "200" ] && pass "default_fallback" || fail "default_fallback" "status $code"

# 6. Auth: when a token is set, a request without it must be 401.
if [ -n "$TOKEN" ]; then
  code=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$BASE_URL/v1/messages" \
    -H 'content-type: application/json' -d '{"messages":[]}')
  [ "$code" = "401" ] && pass "token_required" || fail "token_required" "status $code"
else
  echo "SKIP token_required (no GATEWAY_TOKEN set)"
fi

# 7. Queue tolerance: fire N concurrent streaming requests and require no 5xx.
N="${CONCURRENCY:-6}"
pids=()
tmp=$(mktemp -d)
for i in $(seq "$N"); do
  ( "${CURL[@]}" -o /dev/null -w '%{http_code}' -X POST "$BASE_URL/v1/messages" \
      -H 'content-type: application/json' \
      -d "{\"model\":\"$MODEL\",\"max_tokens\":32,\"stream\":true,\"messages\":[{\"role\":\"user\",\"content\":\"r$i\"}]}" \
      > "$tmp/$i" ) &
  pids+=($!)
done
for p in "${pids[@]}"; do wait "$p"; done
bad=0
for i in $(seq "$N"); do code=$(cat "$tmp/$i"); [ "${code:0:1}" = "5" ] && bad=$((bad+1)); done
rm -rf "$tmp"
[ "$bad" -eq 0 ] && pass "concurrent_${N}_no_5xx" || fail "concurrent_${N}_no_5xx" "$bad of $N returned 5xx"

# 8. Status endpoint (loopback+token only; from a remote host this should 403).
code=$(curl -sS -o /dev/null -w '%{http_code}' -H "x-gateway-token: $TOKEN" "$BASE_URL/gateway/status")
echo "INFO status_endpoint_from_this_host=$code (200 only from loopback)"

echo "== done: $FAILS failure(s) =="
exit "$FAILS"
