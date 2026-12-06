#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

REBUILD=0
for arg in "$@"; do
  case "$arg" in
    --rebuild) REBUILD=1 ;;
    -h|--help) echo "用法: bash scripts/up.sh [--rebuild]"; exit 0 ;;
    *) echo "未知参数: $arg" >&2; exit 2 ;;
  esac
done

BASE_URL="${BASE_URL:-http://localhost:3000}"
SANDBOX_IMAGE="${SANDBOX_IMAGE:-agentport/sandbox:dev}"
fail() { echo "UP FAIL: $*" >&2; exit 1; }
env_get() {
  KEY="$1" bun -e '
    const k=process.env.KEY; let v="";
    for(const raw of (await Bun.file(".env").text()).split(/\r?\n/)){
      const line=raw.replace(/^\s*(?:export\s+)?/,"");
      if(line.startsWith(`${k}=`)) v=line.slice(k.length+1);
    }
    if(v.length>=2&&v.startsWith("\"")&&v.endsWith("\"")) v=v.slice(1,-1).replace(/\\(["\\nrt])/g,(_,c)=>({ "\"":"\"", "\\":"\\", n:"\n", r:"\r", t:"\t" }[c]));
    else if(v.length>=2&&v.startsWith("\x27")&&v.endsWith("\x27")) v=v.slice(1,-1).replace(/\x27\\\x27\x27/g,"\x27");
    process.stdout.write(v);
  '
}

command -v docker >/dev/null 2>&1 || fail "未找到 docker"
docker compose version >/dev/null 2>&1 || fail "未找到 docker compose"

if [ ! -f .env ]; then
  umask 077; cp .env.example .env
  bun -e '
const c=require("node:crypto"),r=n=>c.randomBytes(n).toString("base64url");
let t=await Bun.file(".env").text(); const rp=r(18);
for (const [k,v] of Object.entries({APP_SECRET_KEY:r(32),JWT_SECRET:r(32),PLATFORM_MCP_TOKEN:r(32),REDIS_PASSWORD:rp,REDIS_URL:`redis://:${rp}@localhost:6379`,ADMIN_PASSWORD:r(18)})) {
  const re=new RegExp(`^${k}=.*$`,"m"); t=re.test(t)?t.replace(re,`${k}=${v}`):`${t.replace(/\s*$/,"")}\n${k}=${v}\n`;
}
await Bun.write(".env",t);'
  echo "已从 .env.example 生成 .env（随机密码已写入 .env 不回显）"
fi
chmod 600 .env

ADMIN_USER="${ADMIN_USER:-$(env_get ADMIN_USER)}"
ADMIN_PASSWORD="${ADMIN_PASSWORD:-$(env_get ADMIN_PASSWORD)}"
[ -n "$ADMIN_PASSWORD" ] || fail "ADMIN_PASSWORD 为空：请在 .env 或环境变量中设置至少 12 字符密码"

echo "==> 启动 postgres / redis"
docker compose up -d --wait --wait-timeout 120 postgres redis || { docker compose ps >&2 || true; docker compose logs --tail=60 postgres redis >&2 || true; fail "postgres / redis 未在 120 秒内 healthy"; }

case "$SANDBOX_IMAGE" in
  ghcr.io/*|docker.io/*|*.*/*) echo "==> 使用远程沙盒镜像 $SANDBOX_IMAGE" ;;
  *) if [ "$REBUILD" = 1 ] || ! docker image inspect "$SANDBOX_IMAGE" >/dev/null 2>&1; then
       echo "==> 构建沙盒镜像 $SANDBOX_IMAGE"; docker build --target sandbox -t "$SANDBOX_IMAGE" . || fail "构建沙盒镜像失败"
     else echo "==> 沙盒镜像已存在，跳过构建（需要重建时加 --rebuild）"; fi ;;
esac

echo "==> 迁移并启动 api / worker"
docker compose rm -sf migrate >/dev/null 2>&1 || true
docker compose up -d --build --wait --wait-timeout 120 api worker || { docker compose ps >&2 || true; docker compose logs --tail=60 migrate api worker >&2 || true; fail "api / worker 启动失败"; }

echo "==> 冒烟测试"
BASE_URL="$BASE_URL" ADMIN_USER="$ADMIN_USER" ADMIN_PASSWORD="$ADMIN_PASSWORD" PLATFORM_MCP_TOKEN="$(env_get PLATFORM_MCP_TOKEN)" bash scripts/smoke.sh || fail "冒烟测试失败"
echo "部署完成：$BASE_URL"
[ -n "$(env_get ANTHROPIC_API_KEY)$(env_get ANTHROPIC_AUTH_TOKEN)" ] || echo "注意：未配置模型凭据（ANTHROPIC_API_KEY 或 ANTHROPIC_AUTH_TOKEN），补全 .env 后运行 bun run up 重启。"
