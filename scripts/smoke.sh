#!/usr/bin/env bash
set -uo pipefail

BASE_URL="${BASE_URL:-http://localhost:3000}"
ADMIN_USER="${ADMIN_USER:-admin}"
ADMIN_PASSWORD="${ADMIN_PASSWORD:-}"
BODY_FILE="$(mktemp)"; HEADER_FILE="$(mktemp)"
trap 'rm -f "$BODY_FILE" "$HEADER_FILE"' EXIT
fail() { echo "SMOKE FAIL: $*" >&2; exit 1; }

check() {
  local method="$1" path="$2" expected="$3"; shift 3; local status
  status="$(curl -sS -o "$BODY_FILE" -w '%{http_code}' -X "$method" "$@" "$BASE_URL$path")" || fail "$method $path 请求失败（BASE_URL=$BASE_URL）"
  case " $expected " in
    *" $status "*) echo "ok  $method $path -> $status" ;;
    *) fail "$method $path 期望 $expected，实际 $status：$(cat "$BODY_FILE")" ;;
  esac
}

for p in /health/live /health/ready; do check GET "$p" 200; done
[ -n "$ADMIN_PASSWORD" ] || fail "ADMIN_PASSWORD 未设置"

LOGIN_BODY="$(ADMIN_USER="$ADMIN_USER" ADMIN_PASSWORD="$ADMIN_PASSWORD" bun -e 'console.log(JSON.stringify({username:process.env.ADMIN_USER,password:process.env.ADMIN_PASSWORD}))')" || fail "生成登录请求体失败"
status="$(curl -sS -D "$HEADER_FILE" -o "$BODY_FILE" -w '%{http_code}' -X POST "$BASE_URL/api/auth/login" -H 'content-type: application/json' -d "$LOGIN_BODY")" || fail "POST /api/auth/login 请求失败"
[ "$status" = 200 ] || fail "登录失败（$status）：$(cat "$BODY_FILE")"
COOKIE="$(sed -n 's/^[Ss]et-[Cc]ookie: *\([^;]*\).*/\1/p' "$HEADER_FILE")"
[ -n "$COOKIE" ] || fail "登录响应没有 Set-Cookie"
echo "ok  POST /api/auth/login"

check GET /health/metrics 401
for p in /health/metrics /api/servers /api/agents '/api/runs?limit=1'; do check GET "$p" 200 -H "Cookie: $COOKIE"; done

MCP_STATUS="$(curl -sS -o "$BODY_FILE" -w '%{http_code}' -X POST "$BASE_URL/mcp" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}')" || fail "POST /mcp 请求失败"
case "$MCP_STATUS" in
  401) echo "ok  POST /mcp 无 token 被拒 (401)" ;;
  404) echo "ok  POST /mcp 未启用 (404)" ;;
  *) fail "POST /mcp 期望 401/404，实际 $MCP_STATUS：$(cat "$BODY_FILE")" ;;
esac

if [ -n "${PLATFORM_MCP_TOKEN:-}" ]; then
  [ "$MCP_STATUS" = 401 ] || fail "设置了 PLATFORM_MCP_TOKEN 但 /mcp 返回 $MCP_STATUS"
  check POST /mcp 200 -H "authorization: Bearer $PLATFORM_MCP_TOKEN" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2026-07-28","capabilities":{},"clientInfo":{"name":"smoke","version":"1"}}}'
  grep -q '"serverInfo"' "$BODY_FILE" || fail "initialize 响应缺 serverInfo：$(cat "$BODY_FILE")"
  check POST /mcp 200 -H "authorization: Bearer $PLATFORM_MCP_TOKEN" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
  grep -qE '"tools"|"code":-32601' "$BODY_FILE" || fail "tools/list 响应既无 tools 也无 -32601：$(cat "$BODY_FILE")"
  echo "ok  tools/list 协议响应正常"
fi
echo "SMOKE OK"
