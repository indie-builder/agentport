# 架构

> 描述当前代码的实际结构与运行边界。需求与 ID/导航契约见 [PROJECT-BRIEF.md](PROJECT-BRIEF.md)；部署、观测与排障见 [OPERATIONS.md](OPERATIONS.md)；HTTP 校验/错误/分页见 [VALIDATION.md](VALIDATION.md)。

## 1. 分层

8 包严格单向 DAG（`bun run lint:contract` 机械强检），进程间仅通过 PostgreSQL、Redis、HTTP 通信：

```text
shared ◀── contract ───────────────────────┐
  ▲                                        │
 core                                      │
  ▲                                        ▼
  db ◀── api / worker      web ──▶ shared, contract, core/{workspace,plugin-display,record}
                           sandbox ── 容器内 runner/supervisor（镜像内自包含依赖与 dist）
```

| 包 | 职责 | 边界 |
|---|---|---|
| `shared` | 跨端 Zod 契约、`Problem`、分页、事件/任务/supervisor 协议、挂载常量 | 仅依赖 `zod` |
| `contract` | oRPC 过程 method、path、input/output 与 `access`/`rateLimit` 元数据 | 无实现、DB、队列或 I/O |
| `core` | `renderWorkspace()`、`encryptSecrets()`、MCP 解析、知识模型 HTTP、`safe-fs.ts` / `outputs.ts` / `attachments.ts` / `logger.ts` / `runtime.ts` / `openui.ts` | 不碰 DB/进程；web 禁 import 根入口 |
| `db` | Drizzle schema（`src/schema/`）、repo（`src/repo/`）、`newId()`、迁移；`createDb()` 走 `drizzle-orm/bun-sql` | 不含 HTTP/编排，禁读 `process.env` |
| `api` | `Bun.serve` + Hono + oRPC、Better Auth、MCP 端点、SSE、入队 | 不启沙盒、不消费队列、禁直接 Drizzle DML |
| `worker` | 11 个 BullMQ 队列消费、每轮工作区渲染、会话沙盒生命周期、模型凭证代理、维护与对账 | 不承业务 REST |
| `sandbox` | 容器内 `session-supervisor` 常驻 + 每轮新 `runner`（Claude Agent SDK）、`probe`、`native-plugins` | 不连 DB/Redis |
| `web` | React 19 + Vite SPA，生产由 api 经 `WEB_DIST=/app/web` 静态托管 | 禁 import `db`/`api`/`worker`/`core` 根 |

- 依赖源码位于 `packages/<pkg>/node_modules/<name>`（`bun pm ls` 查解析结果）。
- **关停顺序**：api 收到 SIGTERM 停接新请求 → 关队列 producer 与 SSE → `runtime.close()`（compose `stop_grace_period: 30s`）；worker 调用会话沙盒管理器 `close()`（stdin EOF 让 supervisor 收尾、`--rm` 删容器），不删持久目录，未完 run 交 reconciler 收敛。

### 1.1 前端页面地图

`packages/web/src/pages/` 入口（先查文件大小再读）：

- 核心域目录：[agents/](../packages/web/src/pages/agents/)（列表、配置、版本、文件）、[chat/](../packages/web/src/pages/chat/)（三栏工作区、SSE、成果）、[knowledge/](../packages/web/src/pages/knowledge/)（含 [detail/](../packages/web/src/pages/knowledge/detail/) 9 页签）、[servers/](../packages/web/src/pages/servers/)（连接器与工具）、[eval/](../packages/web/src/pages/eval/)（用例、跑批、对比）、[channels/](../packages/web/src/pages/channels/)、[data-domains/](../packages/web/src/pages/data-domains/)、[operations/](../packages/web/src/pages/operations/)、[personal/](../packages/web/src/pages/personal/)、[plugins/](../packages/web/src/pages/plugins/)、[runs/](../packages/web/src/pages/runs/)、[runtime-environments/](../packages/web/src/pages/runtime-environments/)、[governance/](../packages/web/src/pages/governance/)、[security/](../packages/web/src/pages/security/)。
- 单文件页：[accounts.tsx](../packages/web/src/pages/accounts.tsx)、[audit.tsx](../packages/web/src/pages/audit.tsx)、[governance.tsx](../packages/web/src/pages/governance.tsx)、[integrations.tsx](../packages/web/src/pages/integrations.tsx)、[login.tsx](../packages/web/src/pages/login.tsx)、[models.tsx](../packages/web/src/pages/models.tsx)、[not-found.tsx](../packages/web/src/pages/not-found.tsx)、[notifications.tsx](../packages/web/src/pages/notifications.tsx)、[ops.tsx](../packages/web/src/pages/ops.tsx)、[overview.tsx](../packages/web/src/pages/overview.tsx)、[public-share.tsx](../packages/web/src/pages/public-share.tsx)、[roles.tsx](../packages/web/src/pages/roles.tsx)、[search.tsx](../packages/web/src/pages/search.tsx)、[security.tsx](../packages/web/src/pages/security.tsx)、[skills.tsx](../packages/web/src/pages/skills.tsx)。
- 业务组件按域放 `packages/web/src/components/<域>/`，无样式原语在 `components/ui/`，路由由 Vite 插件自动生成 `src/routeTree.gen.ts`。

### 1.2 状态与副作用库的职责边界

- **前端状态**：服务端数据用 TanStack Query（`lib/queries.ts`）；URL 状态用 TanStack Router `validateSearch`；跨组件非服务端交互状态用 Zustand（复用 `lib/chat-store.ts`）；平台多字段表单用 RHF + `useZodForm`；生成式表单走 OpenUI 官方运行时；组件临时状态留本地。
- **后端 Effect**：仅用于单任务/请求内的类型化错误、取消/超时、成对资源释放与有界并发（如 `runner-client.ts`、`scheduling/reconcile.ts`、`servers/test-connection.ts`）；公共契约在 `packages/core/src/runtime.ts`（`DbError` / `RunFailure` / `isRetryableFailure` / `runProgram`），对外保持 Promise 签名，不接管 Hono/oRPC/BullMQ/SessionSandboxes/SDK。

### 1.3 API 组织与 HTTP 契约

- 按 HTTP 业务域组织于 `packages/api/src/modules/<domain>/`：`router.ts`（oRPC 薄适配：授权、对象范围、状态转换与错误）、`use-cases.ts`（仅多步编排）、`http.ts`（原生 `Request`/`Response`：auth、MCP、SSE、文件/ZIP）、`access.ts`（对象授权）。无 DDD 分层或仓储接口。
- 契约位于 `packages/contract/src/<domain>.ts`（路径不带 `/api`，由 `packages/api/src/routes/index.ts` 统一挂载），同时导出 OpenAPI 3.1.1（`/api/openapi.json`）与 `/api/docs`。校验、错误与分页细则见 [VALIDATION.md](VALIDATION.md)。
- 治理与权限：`departments`、`department_members`、`resource_grants`、`budget_limits` 承载部门、对象授权与月度预算（按已结算成本准入检查，不预占在途费用）；交接清单单事务转交负责人与定时任务身份；删除账户同事务吊销其 API token 并停用 webhook。

## 2. 运行时拓扑与命名运行环境

- **镜像**：根 `Dockerfile` 的 `runtime` target 供 `api`（默认）与 `worker`（覆盖 `command`）共用；`sandbox` target 产出沙盒基座镜像。
- **Redis 四大用途**：11 个 BullMQ 队列（`agent-runs`、`eval-runs`、`knowledge-jobs`、`knowledge-sync-triggers`、`schedule-triggers`、`runtime-environment-builds`、`sandbox-probes`、`native-plugins`、`maintenance`、`data-domain-builds`、`data-domain-enrichments`）、运行事件流（`packages/shared/src/run-stream.ts`，1h / 1000 条）、取消通知、IP 限流。队列连接用官方 `createBunRedisClient`，业务 Redis 用 Bun `RedisClient`。
- **会话容器复用**：每会话至多一个常驻 supervisor 容器，空闲 `SANDBOX_IDLE_TIMEOUT_MS`（默认 5m）或达 `SANDBOX_MAX_ACTIVE`（默认 6）时回收；仅正常完成或取消且确认停稳（`settled`）时保留。
- **命名运行环境**：`runtime_environments` + 不可变 `runtime_environment_versions`（`packages/db/src/schema/platform.ts`）。`runtime-environment-builds` 队列并发 1、无自动重试，构建上下文仅含冻结 Dockerfile，校验拒绝 `VOLUME` 并实测 runner/supervisor/probe/native-plugins/SDK CLI/Bash/uid 1000/只读根；发布与回退只移动 `online_version_id` 指针，已发布专家固定版本 ID。

## 3. 对话、频道与协作数据流

1. **对话主链**：`POST /api/chat` 校验入库并入队 `agent-runs` 返回 202 → worker 认领（CAS `queued → running`）→ 渲染工作区 → acquire 会话容器 → runner 启动 Claude Agent SDK → NDJSON 经 Redis Stream（`XREAD BLOCK`）推 SSE → 停稳后保存消息、发布产出、写终态 CAS 与幂等审计（`writeAudit(dedupeKey)`，[`ops.ts`](../packages/db/src/repo/ops.ts) 维护 SHA-256 哈希链）。
2. **原生任务清单（`TodoWrite`）**：按运行配置启用，快照随 SSE 与消息持久化，停止/失败不改写步骤状态。
3. **会话成果**：沙盒写 `/mnt/outputs`（`session-sandboxes/<convId>/outputs`），停稳后 `captureOutputDraft` 发布不可变快照到 `conversation-outputs/<convId>/runs/<runId>/`；支持预览（Markdown/源码/PNG·JPEG·GIF·WebP/PDF，HTML·SVG 仅源码）、下载、版本切换、基于旧版修改与固定版本公开分享 `/s/<shareId>#<token>`（`output_shares` 校验 token + 未撤销 + sha256）。
4. **澄清提问与附件**：`AskUserQuestion` 走 `canUseTool` 挂起同一次调用（`dontAsk` 拒绝）；随消息上传的文本/图片/PDF 持久化于 `conversation-inputs/<convId>/` 并只读挂 `/mnt/inputs`（合计 ≤10 MiB）。
5. **频道、通知与外部集成**：频道支持多人与多专家 `@` 唤醒（`channel_wakes` 幂等键）、消息追加 seq 流与强制 `proposal_only` 只读记忆；全局通知/待办按 `businessId` 隔离；定时任务走 BullMQ Job Scheduler（队列积压 >100 跳过）；外部触发提供 API token（`atk_`）、入站/出站 Webhook 与运行中补充指令（`run_instructions`）。
6. **发布与发现**：专家发布冻结不可变定义快照，支持回滚、收藏、标签、归档与软删除恢复；统一搜索 `GET /api/search` 按资源类型独立过滤权限。

## 4. 三类 MCP 与 Wren 数据语义层

- **HTTP → MCP（`/mcp/:serverId`）**：运行时按 `api_tools` 动态构造标准 MCP 端点（含可选 `outputSchema` / OpenAPI 导入），不生成代码；沙盒内持按 run 短期 token。
- **平台 → MCP（`POST /mcp`）**：需 `PLATFORM_MCP_TOKEN`（≥16 字符），将已启用专家暴露为 `run_<slug>` 工具。
- **平台托管 MCP（`knowledge` / `data_domain`）**：仅接受绑定该 server 的 run 短期 token，不走用户 CRUD、无长期 token。
- **Wren 数据域（`data_domain`）**：独立 Python 运行时 `infra/wren-runtime/app.py` 嵌入 `WrenEngine`，仅提供只读 `run_sql` / `get_mdl`。
  - **强制安全调用**：`WrenEngine(..., config=WrenConfig(strict_mode=True), fallback=False)` + `query(read_only=True)`（防物理表全限定名绕过 RLAC/CLAC）；session properties 由 API 按 `run.initiatedBy` 从 `data_domain_identities` 生成注入，严禁客户端/模型自报。
  - **治理与建模**：版本构建/发布同运行环境（`data-domain-builds`）；支持 `generate-mdl` 反射（≤200 表）与 `enrich-context` SDK 提案（`data-domain-enrichments`，人工审核批准才建版本）；可选 `query_approval_mode=all` 逐 SQL 审批；成功查询将 `conversations.data_domain_restricted` 置真并禁止公开分享（403/404）；明细落 `data_domain_query_logs`。

## 5. 工作区文件模型与官方能力

目录根 `WORKSPACES_DIR/<slug>/` 下仅 `agent-memory/`、`sdk-sessions/<convId>/`、`conversation-outputs/<convId>/`、`conversation-inputs/<convId>/` 为持久数据；`session-sandboxes/<convId>/{workspace,outputs}` 为可再生派生缓存（0700/0600，`/workspace:ro` 挂载，每轮重建 `.claude/agents/` 与 `.claude/skills/`）。

- 会话续聊/分支走 SDK 原生 `resume`/`forkSession`（transcript 存于 `sdk-sessions/<convId>/` 挂 `/home/node/.claude`），不拼接历史文本。
- 生成后缀锚定在 `<!-- agentport:generated:start -->` / `end` 之间；预览与运行时共用 `renderWorkspace()`。专家导出为官方 `.claude/` 目录 ZIP + 根 `agentport.json` 平台元数据 sidecar。
- **内置工具默认禁用**：例外为 Bash（可显式 `disallowedTools`）、受 PreToolUse 路径 hook 约束的原生 Read/Write/Edit、显式启用的 `TodoWrite`、有子智能体时的 `Agent`/`TaskStop`（单层深度 `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1`）及存在工作流时的 `Workflow`。MCP 允许规则逐 server 生成 `mcp__<name>__*`。

### 官方文件能力与接入状态

| 官方能力 | 加载方式 | 当前状态 |
|---|---|---|
| `CLAUDE.md` / `.claude/rules/**/*.md` / `.claude/output-styles/*.md` | `settingSources: ['project']` | 已完整接入（编辑、预览、落盘、导出） |
| `.mcp.json` | project source | 已接入（stdio/http/generated/knowledge/data_domain；导出不含密钥） |
| `.claude/skills/<slug>/SKILL.md` 及支持资源 | project source | 已接入（支持审核状态 `draft/pending/published/rejected`，父会话可只读 `references/**`） |
| `.claude/agents/*.md` | 文件子智能体 | 已接入（官方 `mcpServers` 名称引用、子级 `skills` 与 `memory: project` 独立记忆，PreToolUse 隔离父子工具与路径） |
| `.claude/settings.json` + `.claude/hooks/**` | project settings | 已接入（`outputStyle` + 默认关闭的文件型 hooks，仅 `agents.hooks.write` 可开启） |
| `.claude/workflows/<slug>.js` | project workflows | 已接入（静态校验 `export const meta`，仅根智能体支持） |
| 本地插件（`.claude-plugin/plugin.json`） | SDK `plugins: [{ type: 'local', path }]` | 已接入（ZIP/市场沙盒安装、按专家裁剪 hooks/MCP、只读详情页） |
| 原生记忆（`agent-memory/`）与个人记忆 | `autoMemoryEnabled/Directory`；个人记忆由 `UserPromptSubmit` hook 注入 `/mnt/user/CLAUDE.md` | 已接入（`memory_policy` 五字段：`enabled`/`writeMode`/`injectPersonalMemory`/`injectRules`/`topicLimit`；频道强制 `proposal_only`；`MEMORY.md` 限 200 行/25KB，主题+索引双文件 journal 原子写入与独立 ZIP 下载；`memory_reviews` 提案确认制） |
| `.claude/commands/*.md` / `settings.local.json` | 旧式命令 / 本地覆盖 | 暂不接入 |

### 生成式 UI（OpenUI）接入与升级

智能体 `uiFormat=openui` 时在 `CLAUDE.md` 生成区追加组件签名提示词，模型输出 `` ```openui-lang `` 围栏，浏览器经 `@openuidev/react-lang` `<Renderer>` 用 shadcn/ui-sdk 渲染（业务运行时不引入 `@openuidev/react-ui`）。

- **源码落点**：`packages/shared/src/openui/`（唯一手写 Zod/reactive 定义 `definitions.ts` + 自动抽取的 `meta.ts`）→ `packages/web/src/openui/library.tsx`（注入渲染器）→ `bun run openui:spec` 生成提交进仓的 `packages/core/src/generated/openui.spec.json` → `packages/core/src/openui.ts`（提示词生成与流结束段合并）→ `packages/db/src/repo/chat.ts`（工具目录与会话审批）→ `packages/api/src/modules/chat/openui.ts`（状态合并、动作回传、工具执行桥与 8h 会话级审批）。
- **升级 SOP**：先 `bun run openui:check` → 升级根/core/web 对应包（`lang-core` 与 `react-lang` 须同版本，`react-ui` 仅开发期对照）→ 对照上游 `schema.ts` 更新 `definitions.ts`（勿从 JSON Schema 反编译，勿手改 `openui.spec.json`）→ `bun run openui:spec` → `bun run openui:check` + web `typecheck`/`build`/实屏验收。

## 6. 知识库运行时

- **存储与模型**：原件按 sha256 存 `KNOWLEDGE_DIR`（`knowledgedata:/knowledge`），COW 版本化管理，支持文档、FAQ、Wiki 与 14 种外部来源（GitLab、Lark、Notion、Confluence、语雀、钉钉、IMA、Seafile、Nextcloud 等，完整快照内容哈希增量入库）。
- **摄取与检索**：`knowledge-jobs` / `knowledge-sync-triggers` 异步摄取（复杂格式 PDF/Office/OCR 走 Docling，音频走 ASR profile，图片走视觉模型 OCR/描述与可选 Cohere v2 `embed-v4.0` 1024 维图片向量）；检索走关键词 + pgvector HNSW 混合 RRF 融合 + 可选 rerank，通过托管知识 MCP 暴露给专家。知识库与 `.claude/` 原生记忆严格分离。
- **导入导出**：ZIP 知识包经 `packages/api/src/modules/knowledge/package.ts` 校验与导入（不含向量数值，按模型重建索引），备份随 `scripts/backup.sh` 归档 `KNOWLEDGE_DIR`。

## 7. 账户、业务身份与权限

采用 Better Auth + PostgreSQL 会话 + 稳定 `businessId` + DB 可配置角色·功能矩阵；私有会话、消息与个人记忆严格按 `businessId` 隔离，认证技术 ID 可删除重建不丢失业务归属。对象范围与默认角色详见 [PROJECT-BRIEF.md](PROJECT-BRIEF.md)。
