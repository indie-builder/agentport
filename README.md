# PACE

PACE（仓库名 `agentport`）是一个单机优先的智能体运行平台：接入 HTTP API / MCP Server，用 Claude Code 官方 `.claude/` 文件定义智能体，在隔离 Docker 沙盒内通过 Claude Agent SDK 运行并全链路观测。版本与依赖以根 [`package.json`](package.json) 和 [`bun.lock`](bun.lock) 为准。

## 核心能力

- **MCP 与语义数据**：支持 stdio / 远程 HTTP / HTTP→MCP（运行时挂载 `/mcp/:serverId`，支持 OpenAPI 导入与 `outputSchema`）/ 平台→MCP（`POST /mcp`）/ 托管知识库 MCP / Wren 数据域 MCP（`data_domain`）。
- **智能体与文件投影**：`CLAUDE.md`、`.mcp.json`、`.claude/{agents,skills,rules,output-styles,hooks,workflows,plugins}`、原生 auto-memory、个人记忆与记忆提案、版本历史/回滚、官方 `.claude/` ZIP 导入导出；支持 Markdown 与 OpenUI 生成式界面。
- **沙盒运行与协作**：BullMQ 队列 → Docker 会话沙盒复用 → Claude Agent SDK → SSE 流式事件（周期心跳 + `Last-Event-ID` 断点续传）；支持原位工具审批、澄清提问、附件输入、不可变会话成果与固定版本公开分享、多人/多专家频道、定时任务与评估跑批。
- **开放 API 与治理安全**：`/api/v1/openapi.json` 原生 OpenAPI v1、统一 `Idempotency-Key` 幂等与 Webhook 投递运维；Better Auth 多账户 + 稳定 `businessId` + DB 可配置角色·功能矩阵；AES-256-GCM 密钥加密、模型凭证代理（D-17）、按 run 短期 MCP token、SSRF 拦截与部署白名单、限流与哈希链审计。

## 快速开始

### 一键部署（Docker Compose）

```bash
bun install
bun run up            # 生成 .env、起 PG/Redis、构建沙盒镜像、迁移、起 api/worker 并冒烟
# 打开 http://localhost:3000；停止用 bun run down（--clean 删除卷）
```

> 首次部署会从 `.env.example` 生成 `.env` 并随机写入密钥与 `ADMIN_PASSWORD`（仅首次初始化生效，不覆盖已有密码）；运行智能体另需配置模型供应商或 `.env` 的 `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN`。生产模式 web 由 api 静态托管（`WEB_DIST=/app/web`），Cookie 带 `Secure`，请用 `http://localhost` 或 HTTPS 访问。

### 本地开发

```bash
bun install && bun run build
cp .env.example .env                    # 填 APP_SECRET_KEY / JWT_SECRET / ADMIN_PASSWORD / 模型凭据
docker compose up -d --wait postgres redis
bun run db:migrate                      # 可选：bun run db:seed 写入演示数据
docker build --target sandbox -t agentport/sandbox:dev .
bun run dev                             # 访问 Portless 输出地址（默认 https://agentport.localhost）
```

详细环境变量、Portless 配置与本地网关说明见 [docs/OPERATIONS.md §2.2](docs/OPERATIONS.md#22-本地开发)。

## 常用命令

| 命令 | 说明 |
|---|---|
| `bun run up` / `bun run down` | Compose 一键部署（`--rebuild` 重建沙盒镜像）/ 停止（`--clean` 删卷） |
| `bun run dev` / `build` / `typecheck` | 全包开发 / 全量构建 / 全仓类型检查 |
| `bun run ci:changed` / `ci:fast` / `ci` | 日常增量验收 / 防腐快检 / 全量本地 CI |
| `bun run lint` / `lint:fix` / `fmt` | `bun fmt` 格式化与 `oxlint` 全仓静态检查 |
| `bun run test` / `test:sharded` / `test:watch` | `bun:test` 后端套件（自动建随机 PG 库与临时 Redis 容器，不碰开发库） |
| `bun run e2e:suite` / `test:e2e` | 隔离栈 E2E 套件（另含 `e2e:channel:execution` / `ui`） |
| `bun run db:generate` / `db:migrate` / `db:seed` | 生成 Drizzle 迁移 / 应用迁移 / 幂等演示种子（仅开发库） |
| `bun run backup` / `restore` / `smoke` | 一致性全量备份（留最近 7 份）/ 恢复 / 部署自检 |

## 目录结构与文档

- `packages/{shared,contract,core,db,api,worker,sandbox,web}`：8 包单向分层源码。
- `tests/`（E2E）、`scripts/`（CI/检查/运维脚本）、`formal/`（TLA+ 模型）、`infra/`（Wren 运行时）。
- 完整文档导航见 [docs/README.md](docs/README.md)：[架构](docs/ARCHITECTURE.md)、[运维与排障](docs/OPERATIONS.md)、[安全基线](docs/SECURITY.md)、[校验/错误/分页](docs/VALIDATION.md)、[设计规范](docs/DESIGN-SYSTEM.md)、[研发流程](docs/DEV-WORKFLOW.md)、[产品定义](PRODUCT.md)、[变更记录](CHANGELOG.md)。
