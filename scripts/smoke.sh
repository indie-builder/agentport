#!/usr/bin/env bash
set -uo pipefail
BASE_URL="${BASE_URL:-http://localhost:3000}" ADMIN_USER="${ADMIN_USER:-admin}" ADMIN_PASSWORD="${ADMIN_PASSWORD:-}"
BODY_FILE="$(mktemp)" HEADER_FILE="$(mktemp)"; trap 'rm -f "$BODY_FILE" "$HEADER_FILE"' EXIT
fail() { echo "SMOKE FAIL: $*" >&2; exit 1; }
check() {
  local m="$1" p="$2" exp="$3" st; shift 3
  st="$(curl -sS -o "$BODY_FILE" -w '%{http_code}' -X "$m" "$@" "$BASE_URL$p")" || fail "$m $p 请求失败（BASE_URL=$BASE_URL）"
  case " $exp " in *" $st "*) echo "ok  $m $p -> $st" ;; *) fail "$m $p 期望 $exp，实际 $st：$(cat "$BODY_FILE")" ;; esac
}
for p in /health/live /health/ready; do check GET "$p" 200; done
[ -n "$ADMIN_PASSWORD" ] || fail "ADMIN_PASSWORD 未设置"
LOGIN_BODY="$(ADMIN_USER="$ADMIN_USER" ADMIN_PASSWORD="$ADMIN_PASSWORD" bun -e 'console.log(JSON.stringify({username:process.env.ADMIN_USER,password:process.env.ADMIN_PASSWORD}))')" || fail "生成登录请求体失败"
check POST /api/auth/login 200 -D "$HEADER_FILE" -H 'content-type: application/json' -d "$LOGIN_BODY"
COOKIE="$(sed -n 's/^[Ss]et-[Cc]ookie: *\([^;]*\).*/\1/p' "$HEADER_FILE")"
[ -n "$COOKIE" ] || fail "登录响应没有 Set-Cookie"
check GET /health/metrics 401
for p in /health/metrics /api/servers /api/agents '/api/runs?limit=1'; do check GET "$p" 200 -H "Cookie: $COOKIE"; done
MCP_H=(-H 'content-type: application/json' -H 'accept: application/json, text/event-stream')
MCP_STATUS="$(curl -sS -o "$BODY_FILE" -w '%{http_code}' -X POST "$BASE_URL/mcp" "${MCP_H[@]}" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}')" || fail "POST /mcp 请求失败"
case "$MCP_STATUS" in 401) echo "ok  POST /mcp 无 token 被拒 (401)" ;; 404) echo "ok  POST /mcp 未启用 (404)" ;; *) fail "POST /mcp 期望 401/404，实际 $MCP_STATUS：$(cat "$BODY_FILE")" ;; esac
if [ -n "${PLATFORM_MCP_TOKEN:-}" ]; then
  [ "$MCP_STATUS" = 401 ] || fail "设置了 PLATFORM_MCP_TOKEN 但 /mcp 返回 $MCP_STATUS"
  MCP_A=(-H "authorization: Bearer $PLATFORM_MCP_TOKEN" "${MCP_H[@]}")
  check POST /mcp 200 "${MCP_A[@]}" -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2026-07-28","capabilities":{},"clientInfo":{"name":"smoke","version":"1"}}}'
  grep -q '"serverInfo"' "$BODY_FILE" || fail "initialize 响应缺 serverInfo：$(cat "$BODY_FILE")"
  check POST /mcp 200 "${MCP_A[@]}" -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
  grep -qE '"tools"|"code":-32601' "$BODY_FILE" || fail "tools/list 响应既无 tools 也无 -32601：$(cat "$BODY_FILE")"
fi
echo "SMOKE OK"
