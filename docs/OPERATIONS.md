# 运维与可观测性手册

> 覆盖环境变量、部署、备份恢复、维护任务、观测与日志契约、故障应急、测试隔离与 Wren 运维。架构见 [ARCHITECTURE.md](ARCHITECTURE.md)，安全边界见 [SECURITY.md](SECURITY.md)。

## 1. 环境变量

本地开发由 `bun --env-file=../../.env` 注入，Compose 由 `env_file: .env` 注入；校验集中在 `packages/api/src/config.ts` 与 `packages/worker/src/config.ts`。完整模板见 [`.env.example`](../.env.example)。

### 1.1 核心与认证（api / 共享）

| 变量 | 必填 | 默认 | 读取方 | 说明 |
|---|---|---|---|---|
| `NODE_ENV` / `LOG_LEVEL` / `PORT` | 否 | `development` / `info` / `3000` | api、worker | 影响 Cookie `Secure`、开发回环 SSRF 放行与日志格式 |
| `DATABASE_URL` / `DB_POOL_MAX` | 是 / 否 | — / `10` | api、worker、db | PostgreSQL 连接串与 Bun SQL 连接上限（1–100，由 `createDb(url, { max })` 显式传入） |
| `REDIS_URL` | 否 | `redis://localhost:6379` | api、worker | 队列、事件流、取消、限流共用（Compose 需带 `REDIS_PASSWORD`） |
| `APP_SECRET_KEY` / `JWT_SECRET` | 是 | — | api+worker / api | ≥32 字符；`APP_SECRET_KEY` 两端必须一致；`JWT_SECRET` 为 better-auth 会话签名密钥 |
| `ADMIN_USER` / `ADMIN_PASSWORD` | 否 / 是 | `admin` / — | api | 仅首次 `platform_bootstrap` 初始化管理员（≥12 字符非弱口令，开发可设 `ALLOW_WEAK_ADMIN_PASSWORD=true`），不覆盖已有账户 |
| `CORS_ORIGINS` / `TRUST_PROXY` | 否 | `http://localhost:5173` / — | api | 浏览器 Origin allowlist（支持 `https://*.agentport.localhost`）；反代后设 `TRUST_PROXY=1` |
| `SELF_URL` / `WEB_DIST` | 否 | `http://127.0.0.1:3000` / — | api | generated MCP 自测地址；静态托管 SPA 目录（Compose 为 `/app/web`） |
| `APPROVAL_WAIT_MS` | 否 | `300000` | api | 审批等待有效期（ms，上限 `355000`，`0` 立即拒绝） |
| `PLATFORM_MCP_TOKEN` / `RATE_LIMIT_DISABLED` | 否 | — | api | `/mcp` 鉴权 token（≥16 字符）；`1` 关闭限流（仅测试） |
| `REDIS_PASSWORD` / `DOCKER_GID` / `API_IMAGE` | 否 | `agentport-dev` / `0` / `agentport/api:dev` | compose | 仅 `docker-compose.yml` 使用 |

### 1.2 模型、沙盒与存储（worker / 共享）

| 变量 | 默认 | 读取方 | 说明 |
|---|---|---|---|
| `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_BASE_URL` | — | worker（+api 读 baseUrl） | 无匹配目录供应商时的环境上游回退；容器内 worker 自动把 loopback 改写为 `host.docker.internal` |
| `MODEL_PROXY_PORT` | `3426` | worker | 模型凭证代理端口（Compose 仅发布宿主 `127.0.0.1`），沙盒仅拿按 run 短期 token |
| `AGENT_MAX_CONCURRENT` / `AGENT_TIMEOUT_MS` | `2` / `600000` | worker | 同时执行 run 并发；`AGENT_TIMEOUT_MS` 仅作孤儿 run 对账基准（真实执行超时取 `agent.timeoutMs`） |
| `SCHEDULE_RECONCILE_MS` | `300000` | worker | 定时任务对账间隔（ms） |
| `SANDBOX_IMAGE` / `SANDBOX_API_URL` | `agentport/sandbox:dev` / `http://host.docker.internal:3000` | worker、api | 沙盒基座镜像与沙盒视角 API 地址 |
| `WORKSPACES_DIR` / `HOST_WORKSPACES_DIR` | `./data/workspaces` / 同左 | api、worker | 工作区根（相对路径按仓库根解析；Compose 覆盖为 `/workspaces` 与命名卷宿主 Mountpoint） |
| `SANDBOX_EGRESS` / `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` | `open` / — | worker | `open` / `proxy`（无代理启动 fail-closed）/ `none`（断网） |
| `SANDBOX_MEMORY` / `SANDBOX_CPUS` / `SANDBOX_PIDS` | `1g` / `1` / `128` | worker | 容器资源配额 |
| `SANDBOX_IDLE_TIMEOUT_MS` / `SANDBOX_MAX_ACTIVE` / `SANDBOX_MAX_FIELD_BYTES` | `300000` / `6` / `1048576` | worker | 会话沙盒空闲回收、软上限与单块截断上限（≤1 MiB，对应 `SUPERVISOR_INPUT_MAX_BYTES` 8 MiB 在 `packages/shared/src/base.ts`） |
| `RETAIN_RUN_DAYS` / `RETAIN_MESSAGE_DAYS` / `RETAIN_AGENT_VERSIONS` | `90` / `30` / `50` | worker | 仅首次启动播种 `platform_settings`，之后在运维「概况」页调整 |
| `KNOWLEDGE_DIR` / `DOCLING_URL` / `DOCLING_TOKEN` | `./data/knowledge` / — | api、worker | 知识库原件目录（Compose `/knowledge`）与 Docling 服务（`--profile docling`） |
| `KNOWLEDGE_WIKI_MODEL` / `KNOWLEDGE_SUMMARY_MODEL` / `EVAL_JUDGE_MODEL` | — | worker | Wiki、摘要与评测评判模型名 |
| `*_PRIVATE_HOST_ALLOWLIST`（`KNOWLEDGE_` / `MODEL_PROVIDER_` / `GENERATED_` / `WEBHOOK_`） | 空 | api、worker | 各自独立的逗号分隔精确 `host` 或 `host:port` 私网放行列表 |
| `WREN_RUNTIME_URL` / `DATA_DOMAIN_ENRICH_MODEL` | — | api、worker | Wren 语义层运行时地址（`--profile wren`）与 enrich 提案模型 |

**存储与 UID 约束**：Compose 中 api/worker/sandbox 同为 uid 1000，命名卷 `workspaces`/`knowledgedata` 由 `init` 服务 `chown 1000:1000`；`agent-memory/`（0700）与 `conversation-inputs/`（0700/0600）在 Linux 宿主不同 UID 直跑 `bun run dev` 时容器内可能无权限，需持久记忆/附件时请用 Compose。

## 2. 部署与本地开发

### 2.1 前置与一键部署

- 前置：Bun（版本见根 `package.json`）、Node.js 24 LTS（镜像基座与 CLI）、Docker Engine + Compose；`trustedDependencies` 仅放行 `esbuild` 与 `msgpackr-extract`。
- 一键部署：`bun install && bun run up`（首次生成 `.env` 并随机填充密钥 → 启动 postgres/redis → 构建 `agentport/sandbox:dev` → `migrate` → 起 api/worker → `bun run smoke`）。强制重建沙盒镜像用 `bun run up --rebuild`；停止用 `bun run down`（`--clean` 清卷）。
- 沙盒镜像单独构建：`docker build --target sandbox -t agentport/sandbox:dev .`（或 `bun run --filter @agentport/sandbox image`），必须从仓库根 context 构建。
- **Docker socket 风险**：Compose 中 worker 挂载 `/var/run/docker.sock`（Linux 按需设 `DOCKER_GID`），等价宿主 root，仅适合单机自用；升级路径见 [SECURITY.md](SECURITY.md)。

### 2.3 本地开发

```bash
bun install && bun run build
cp .env.example .env                        # 填 APP_SECRET_KEY / JWT_SECRET / ADMIN_PASSWORD / 模型凭据
docker compose up -d --wait postgres redis
bun run db:migrate                          # 可选：bun run db:seed 写入幂等演示数据
docker build --target sandbox -t agentport/sandbox:dev .
bun run dev                                 # 打开 Portless 输出地址（默认 https://agentport.localhost）
```

- 只前端验收时（api 已在 3000 运行）：`bun run --filter @agentport/web dev`（走 Portless，复用同一 DB/Redis）。
- 升级：`git pull && bun install --frozen-lockfile && bun run up --rebuild`。

## 3. 备份、恢复与维护

### 3.1 备份

- `bun run backup`（`scripts/backup.sh`）：打包一致性 `pg_dump` + `WORKSPACES_DIR` + `KNOWLEDGE_DIR` + `.env` + `manifest.json` 到 `backups/<timestamp>.tar.gz`，自动保留最近 7 份（可选 restic 异地推送）。宿主机建议用 cron 定时调用。
- 恢复：`bun run restore <backup-file>`（`scripts/restore.sh`）：先留恢复前安全副本 → 单事务整库替换并补迁移 → 文件先暂存再换入。
- 维护任务：worker 每日自动按 `platform_settings` 清理过期终态 run/孤立与频道消息/超额版本（保护线上版、`audit_log`、`eval_results`、带附件消息与会话成果）；手动触发 `bun run --filter @agentport/worker maintenance`。孤儿 run 与卡死构建/提案每 5 分钟对账收敛。

## 4. 观测与日志契约

### 日志契约（规范）

- **唯一入口**：api 与 worker 必须经 `@agentport/core/logger` 创建日志（`createServiceLogger`、`requestScopedLogger`、`runScopedLogger`、`logEvent`），业务代码禁直接构造 pino；脱敏路径统一由 `LOG_REDACT_PATHS` 替换为 `[REDACTED]`。
- **基字段与关联**：固定注入 `service`（`api`/`worker`）、`env`、`version`（替换 `pid`/`hostname`）。HTTP 请求带 `requestId`，聊天 run 透传 `requestId` + `runId` 贯通 api 与 worker（频道/MCP/定时 run 仅按 `runId` 关联）。Compose 全服务启用 `json-file` 轮转（`20m × 5`）。
- **横切事件（`LogEventMap`）**：`request completed`、`slow request`（>2s）、`request failed`、`unhandled error`、`run enqueued`、`run failed`、`queue error`、`worker started`、`worker stopped`；`/api/*` 每请求只写一条结果事件。
- **数据库慢日志**：Compose `postgres` 已开启 `log_min_duration_statement=200`、`log_lock_waits=on`（阈值 `deadlock_timeout` 1s）、`log_temp_files=0`；检索 `docker compose logs postgres | grep 'duration:'`（分享前先脱敏 SQL 参数）。
- **观测端点**：
  - `/health/live`、`/health/ready`：容器探针（无鉴权）。
  - `/health/metrics`（需 `operations.read`）：进程 RSS/uptime、`agent-runs` 与 `knowledge-jobs` 计数及 `oldestWaitingMs`、DB/Redis 延迟。
  - `/api/ops/queues`（需 `operations.read`）：只读 Bull Board 面板覆盖全部 11 队列（写操作返回 405；payload 含敏感 prompt，仅授可信运维）。

## 5. 故障排查与应急处置

先看三件事：`docker compose ps`、`curl -s http://127.0.0.1:3000/health/ready`、`docker compose logs --tail=80 api worker`。用 `jq` 查日志加 `--no-log-prefix`。

| 症状 | 首要原因与诊断 | 处置与验证 |
|---|---|---|
| 服务不响应 / 503 `db` 或 `redis` error | 容器未起、`.env` 缺必填项、Redis 密码不一致、端口占用或磁盘满 | 看 `docker compose logs`；修 `.env` 后 `docker compose up -d`；确认 `REDIS_PASSWORD` 与 `REDIS_URL` 一致；验 `/health/ready` 200 |
| 智能体运行全部失败 | 沙盒镜像缺失/陈旧、Docker socket 无权限、模型凭证缺失或 `SANDBOX_EGRESS=proxy` 缺代理 | `docker build --target sandbox -t agentport/sandbox:dev .`；Linux 设 `DOCKER_GID`；核对模型供应商或 `ANTHROPIC_*` |
| 队列积压（`waiting`/`oldestWaitingMs` 升高） | worker 挂掉、`AGENT_MAX_CONCURRENT` 过低或单 run 卡死 | `docker compose ps worker`；调大并发或等待 5 分钟对账收敛；在 `/api/ops/queues` 查看失败详情 |
| 数据库连接耗尽 | 过多 `idle in transaction` 或 `DB_POOL_MAX` 总和逼近 `max_connections=300` | 查 `pg_stat_activity` 终止僵死事务；按需调 `DB_POOL_MAX` |
| 磁盘或 Redis 内存增长 | 构建缓存/悬空镜像、旧备份、过期流或未清理日志 | `docker builder prune`；核查 `backups/` 与 `maintenance`；查 Redis 大 key（避免全库 `KEYS *`） |
| 无法登录（429 / Cookie 丢） | 触发 10/min 限流，或生产 HTTP + 非 localhost 导致 `Secure` Cookie 被拒 | 走 `http://localhost` 或 HTTPS；反代设 `TRUST_PROXY=1`；本地排障可临时 `RATE_LIMIT_DISABLED=1` |
| 本地自建模型网关不通 | `ANTHROPIC_BASE_URL` 指向宿主回环或端口未映射到宿主 | 容器内 worker 自动将 `127.0.0.1` 改写为 `host.docker.internal`；改 `MODEL_PROXY_PORT` 时同步改 compose `ports` |

## 6. 测试运行前提与隔离

### 9.2 后端集成测试与 E2E

- **前端静态与视觉验收**：`bun run --filter @agentport/web typecheck`、`build`、`lint:focus`、`lint:design`、`bun run visual:shots --full --route <路径>`（无需共享 PG/Redis，已移除 Vitest/jsdom 单测）。
- **后端功能测试（`bun run test` / `test:sharded`）**：`scripts/test-backend.ts` 仅借 `.env` 的 `DATABASE_URL` 作为管理连接，由 `packages/worker/test/global-setup.ts` 每轮建随机 PG 库 + 独享临时 Redis 容器（db 9），跑 7 个文件、42 个用例（`bun:test --isolate --parallel=2`），退出即删，不碰开发库/共享 Redis、无需停 worker。PG/Docker 不可用时对应套件自动跳过；`bun run test:watch` 会话内复用同一隔离资源。
- **E2E（`bun run test:e2e` / `e2e:suite`）**：共 8 个核心文件、15 个用例（另 `tests/dev-data/*.e2e.ts`）。默认 `e2e.config.ts` 连 `http://localhost:5173`（不走 Portless，需 API 已在 3000，直写库用例需 `E2E_DATABASE_URL`，凭据用 `E2E_ADMIN_USER`/`E2E_ADMIN_PASSWORD`）。推荐用 `bun run e2e:suite`（全隔离随机 PG + 临时 Redis + 新构建 web）；评估/调度/治理执行类用 `bun run e2e:channel:execution`，频道用 `bun run e2e:channel:ui` / `e2e:channel`；真实模型对话加 `E2E_FULL=1` 并确保 `SANDBOX_IMAGE` 最新。
- **演示种子与持久开发集**：`bun run db:seed`（`scripts/seed-demo.ts`）幂等写入开发演示数据（不可在生产库跑）；`bun run dev:data` / `dev:data:verify` 需显式 `E2E_APP_URL` 与管理员凭据，embedding 可配本地 Ollama 或 `bun run fake:embeddings`（127.0.0.1:4599）。

## 7. Wren 数据域运维

- **部署**：`docker compose --profile wren up -d wren-runtime`（宿主 `127.0.0.1:5010:8080`，compose 内填 `WREN_RUNTIME_URL=http://wren-runtime:8080`）。服务无请求鉴权、内部明文传连接凭据，**严禁暴露公网**；对话沙盒网络策略需自行阻断直连业务数据库。
- **超时与对账**：查询 30s（上限 10,000 行 / 200 列）、连接测试 15s、generate-mdl 60s（≤200 表）、构建 5m（`wren context build` 180s）、enrich 5m（`DATA_DOMAIN_ENRICH_MODEL` 必填，无自动重试，worker 每 5 分钟对账将超 15m 的 `building`/`generating` 置失败）。
- **最小权限兜底**：CLAC 仅支持单 property 与 6 种比较器，复杂列权限须在数据库侧 `REVOKE SELECT` 表级权限后按列 `GRANT SELECT (col1, ...)`。
- **排障**：`QUERY_UNAVAILABLE` 查 `WREN_RUNTIME_URL` 与 `/health`；`no_online_version` 确认已构建并发布；`QUERY_FAILED` 查 `data_domain_identities` 属性值是否为合法 SQL 字面量（如字符串带引号）及运行时日志。
