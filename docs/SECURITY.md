# 安全基线与信任边界

> 记录当前安全防线、出站白名单与真实信任边界。当前定位为**内部单机使用（D-21 暂不对外）**；详细运维参数见 [OPERATIONS.md](OPERATIONS.md)。

## 1. 认证、授权与 HTTP 防护

- **会话**：Better Auth + PostgreSQL `session` 表，`httpOnly` / `SameSite=Lax` 不透明 Cookie `agentport_token`（生产带 `Secure`，logout 立即吊销）；不使用应用 JWT 或 Redis 会话，`JWT_SECRET` 仅为历史命名签名密钥。密钥与口令门槛见 `packages/api/src/config.ts`（开发可用 `ALLOW_WEAK_ADMIN_PASSWORD=true`）。
- **RBAC 与对象范围**：稳定 `businessId` 承载归属、授权与私有隔离；业务入口同时校验动作权限与对象范围，范围不符统一返回 404 不泄露存在性；管理员跨用户读取私有内容须留审计。
- **限流与安全头**：`CORS_ORIGINS` 显式 allowlist（支持 `TRUST_PROXY=1`）；Redis 按 IP 限流与 `secureHeaders` CSP 阈值集中在 `packages/api/src/http/security.ts`（`/api/docs` 与 `/api/v1/docs` 单独放行 Scalar；`RATE_LIMIT_DISABLED=1` 仅限测试）。
- **外部 API Token、Webhook 与 MCP 鉴权**：应用级 `atk_` token 支持 `agents.read`/`runs.create`/`runs.read`/`runs.cancel`/`mcp.invoke` 最小权限、`allowedAgentIds` 专家白名单、`maxConcurrentRuns` 并发上限与宽限期双密钥轮换（`packages/api/src/http/api-token.ts`）；`POST /mcp` 支持 `PLATFORM_MCP_TOKEN` 或具 `mcp.invoke` 权限的 `atk_` token，`/mcp/:serverId` 仅接受按 run 短期凭证；Webhook 出站/入站统一使用 `Agentport-Signature`（HMAC-SHA256、300s 防重放窗口、恒定时间比对与双密钥无停机轮换，见 `packages/core/src/webhook-signature.ts` 与 `packages/sdk/src/webhook.ts`）。
- **数据与代码基线**：全量 Drizzle 参数绑定防 SQL 注入；`spawn('docker', args)` argv 防命令注入；`safe-fs.ts` + slug 正则防路径穿越；Agent/Server PATCH 乐观锁防覆盖（409 `CONFLICT_STALE`）；日志与落库统一经 `LOG_REDACT_PATHS` 与 `redactSecrets` 脱敏。

## 2. SSRF 防护与部署白名单

- 仅允许 `http`/`https`；`packages/core/src/net-guard.ts` 基于 `ipaddr.js`（`ipaddr.process` + `range() !== 'unicast'`）覆盖 IPv4/IPv6 非单播地址（私网/回环/link-local/多播等）、IPv4-mapped IPv6 与 NAT64 `64:ff9b::/96` 解包；`redirect: 'error'`（webhook 投递用 `redirect: 'manual'`），防跳转绕过。开发模式仅放行本机回环及代理 fake-IP 网段（`198.18.0.0/15`、`2001:2::/48`）。
- 四个相互独立的部署级环境变量白名单（逗号分隔精确 `host` 或 `host:port`，不做通配/网段，非用户可编辑）：
  - `KNOWLEDGE_PRIVATE_HOST_ALLOWLIST`（知识源/向量模型）
  - `MODEL_PROVIDER_PRIVATE_HOST_ALLOWLIST`（模型供应商）
  - `GENERATED_PRIVATE_HOST_ALLOWLIST`（generated 连接器，经 `assertServerEndpoint` 贯穿 CRUD/测试/运行/导入）
  - `WEBHOOK_PRIVATE_HOST_ALLOWLIST`（webhook 端点与投递）
- 已知限制：DNS 重绑定无法在应用层彻底消除，生产仍须配合网络层出站 allowlist。

## 3. 沙盒与凭证信任边界

- **容器隔离**：只读根文件系统、`/workspace:ro`、`--cap-drop ALL`、`no-new-privileges`、`--ipc=none`、`--ulimit nofile=2048:4096`、非 root（uid 1000）及内存（`--memory-swap` 禁 swap）/CPU/PID/输出截断上限（配额定义见 `packages/worker/src/config.ts` 与 `packages/shared/src/base.ts`）。`SANDBOX_EGRESS` 默认 `open`（bridge 直连，不隔离出站）；`proxy` 必须配 `HTTPS_PROXY`/`HTTP_PROXY` 否则 worker 启动 fail-closed；`none` 完全断网。
- **平台签发短期凭据（已隔离）**：
  - **模型凭证代理**：worker 在 `MODEL_PROXY_PORT`（Compose 仅发宿主 `127.0.0.1`）转发白名单路径（`/v1/messages`、`/v1/models` 等）；沙盒只拿按 run 短期 token。代理要求 DB hash 匹配、`status='running'` 且存在于内存 `activeRuns`；run 结束立即从内存撤销并尝试清 DB hash。
  - **generated / knowledge / data_domain MCP**：按 run 签发短期 token（DB 存 sha256 与过期时间），结束时尝试清空；`.mcp.json` 目录 0700 / 文件 0600，runner 停稳后 best-effort 删除（删除失败则禁止复用并销毁容器）。
- **上游原生 MCP 长期凭据边界（D-76）**：用户为原生 stdio/HTTP MCP 配置的 env/headers 经 AES-256-GCM 加密入库、API 脱敏返回，运行时解密写入当轮 `.mcp.json`（0600）。同容器内相同 uid 的 Bash、技能/插件与 stdio 子进程可读取这些长期凭据；PreToolUse hook 只约束原生文件工具与 MCP 调用，不提供进程级 secret 隔离。只应向原生 MCP 绑定受信任代码与最小权限凭据。
- **Docker socket 边界**：Compose 中 worker 挂载 `/var/run/docker.sock`（等价宿主 root），仅适用于单机自用；若对外、多租户或运行不受信定义，须按 `socket proxy → 独立沙盒节点 → microVM` 升级（已预留 `SandboxProvider` 接口）。
