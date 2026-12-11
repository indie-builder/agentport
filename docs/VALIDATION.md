# HTTP 校验、错误与分页契约

> 请求校验在入口声明，错误响应统一单一 `Problem` 形状，列表分页统一四种明确机制。文档与代码冲突时以代码为准。

## 1. 请求校验：契约即唯一边界

- **oRPC 过程**：在 `packages/contract/src/<domain>.ts` 声明 `detailed` 输入（`params`/`query`/`body`）、`output` 与 `.meta({ access, rateLimit? })`；handler 直接消费推导类型，响应不符 `output` 返回 500 `RESPONSE_INVALID`。
- **原生 HTTP 边界**（`http.ts` / `modules/auth/routes.ts`）：better-auth 登录/账户、`/mcp` 与 `/mcp/:serverId`（Bearer/run token 校验 + MCP JSON-RPC）、SSE 参数、文件/ZIP 上传与下载（`bodyLimit`、`Content-Type`、路径与清单校验），均在副作用前完成边界校验。
- **共享中文文案**：`packages/shared/src/index.ts` 统一 `z.config(z.locales.zhCN())`；通配路径（如 `PUT /api/skills/:id/files/*`）用 `{+path}` 在契约层拒绝 `..`、绝对路径与非法字符。
- **TypeID 前缀单一真源**：66 类实体前缀统一定义于 `packages/shared/src/id.ts`（`ID_PREFIXES`，`@agentport/db` 复用之）；对外提供 `isTypeId(entity, value)` / `typeIdSchema(entity)` 与 `packages/contract/src/base.ts` 的 `typeIdParam(entity)`，在入口边界校验格式与前缀，传错前缀直接返回 400 `INVALID_INPUT`。
- **幂等键统一规范**：外部集成与幂等写接口统一使用标准请求头 `Idempotency-Key`（如 `POST /api/v1/runs`、`POST /api/webhooks/inbound/:id`），不使用 `X-Idempotency-Key`；相同参数重放返回原结果与 `Idempotency-Replayed: true`，同键不同载荷返回 422 `IDEMPOTENCY_KEY_CONFLICT`，并发进行中返回 409 `IDEMPOTENCY_IN_PROGRESS`（附 `Retry-After`）；入站 Webhook 携带该请求头时须与请求体 `eventId` 一致。
- **OpenAPI 契约分级**：完整契约 `/api/openapi.json`（及 `/api/docs`）仅登录态可访问；外部集成子文档 `/api/v1/openapi.json` 与 `/api/v1/docs` 为公开只读契约（无需 Cookie 登录），仅暴露 `/v1/agents`、`/v1/runs`、`/v1/runs/{id}`、`/v1/runs/{id}/cancel`、`/v1/runs/{id}/instructions`、`/v1/runs/{id}/events`、`/v1/runs/{id}/outputs/download`、`/webhooks/inbound/{id}`、顶层 7 类出站 `webhooks`、请求/响应 `example`、`Problem`、`ErrorCodeCatalog` 与 `apiToken` 鉴权方案，不泄露任何内部管理接口，由 `bun run lint:openapi`（`scripts/check-openapi-v1.ts`）校验。
- **开放 JSON 唯一例外**：仅类型层无法声明的开放 JSON（如 `packages/api/src/modules/agents/package.ts` 的 `toServerInput()`、`packages/api/src/modules/knowledge/package.ts` 的 `manifest.json`、知识 MCP 工具参数）允许在边界内 `safeParse` 收窄，失败统一抛 `fail('INVALID_INPUT', ...)`。
- **标准岗位**：`packages/shared/src/agent.ts` 的 `AGENT_ROLES` 为唯一目录；空值创建默认「通用助手」，PATCH 未传保持原值，扩展需同步头像映射。
- **知识库上传边界**：PDF/Office/OCR 必须配置 `DOCLING_URL`（缺失即明确失败，**不静默降级**）；图片多模态向量仅支持 Cohere v2 `embed-v4.0`（1024 维）；`documents/url` 经 `assertSafeUrl` 且拒绝重定向；具体字节/字符上限与 ZIP 校验见 `packages/api/src/modules/knowledge/`。

## 2. 错误契约（RFC 9457 语义）

| 层 | 类型 | 处理者 |
|---|---|---|
| 业务（core / db / modules） | `AppError(code, message)` / `fail()` / `notFound()`（`packages/core/src/errors.ts`） | 抛给边界，不写 HTTP 状态码 |
| API 边界（Hono / oRPC） | `Problem` JSON（`packages/shared/src/base.ts` + `packages/shared/src/z.ts`） | `packages/api/src/http/errors.ts` 统一渲染 |
| Worker（BullMQ） | `RunFailure(reason)`（`packages/core/src/runtime.ts`） | Scope 收尾 + `isRetryableFailure` |
| 沙盒容器 | `run_finished.failureKind`（`infra` 重试 / `agent` 与 `cancelled` 不重试） | stdout NDJSON 回传并落 `agent_runs.error_kind` |
| 进程 | `uncaughtException` / `unhandledRejection` | 记录后 100ms 退出，交编排器重启 |
| 前端 | `ApiError`（保留全部 Problem 字段） | `errorMessage()` / `describeError()` 按 `code` 分支，不解析文案；表单用 `applyProblemToForm` 剥离 `/body`/`/query`/`/params` 包装段 |

- **wire 形状与错误目录**：`problemSchema`（`packages/shared/src/base.ts`）与 `ERROR_META`（`packages/shared/src/z.ts`）为唯一定义（含 HTTP 状态、默认 `retryable` 与排查 `hint`），完整目录见 `/api/openapi.json`（及公开外部契约 `/api/v1/openapi.json`）的 `ErrorCodeCatalog`。
- **粒度与双友好**：不按实体拆 `*_NOT_FOUND`，统一 `NOT_FOUND` + `resource` + `resourceId`。`message` 面向用户（5xx 固定 `Internal server error`，不泄堆栈/SQL）；智能体按 `code → resource/resourceId → retryable → requestId → hint` 消费。不新增平行错误信封（第三方 Bull Board `/api/ops/queues` 与 MCP JSON-RPC 为明确例外）。

## 3. 分页契约

权威实现：`packages/shared/src/base.ts`（查询/响应 schema、默认与上限、游标长度上限）、`packages/db/src/repo/crud.ts`（`keysetPage` / `encodeCursor` / `decodeCursor`）、`packages/api/src/http/pagination.ts`（`requireCursorPage` / `invalidCursor`）。

| 机制 | 适用场景 | schema / 形状 |
|---|---|---|
| **游标键集（默认）** | 用户数据滚动列表、无限加载 | `cursorPageSchema`（`pageQuerySchema` / `adminPageQuerySchema`） |
| **offset 页码** | 需总数与跳页的管理表格（`/api/accounts`、`/api/identities`） | `offsetPageSchema`（`offsetQuerySchema`） |
| **seq 区间** | 单调追加流（频道消息 `after`/`before`、审计 `afterSeq`） | 既有形状 |
| **显式有界** | 配置全集或硬上限列表（如 `agents/reference`、`search`、`me/runs/export`） | 数组、`{ items }` 或带 `truncated`，禁止静默截断 |

### 强制规则

- **默认值只在契约定义**，handler 不补默认值、不手写 `slice`/`offset`；客户端把 `cursor` 当不透明字符串。
- **游标无效统一 400**：repo 锚点校验必须在同一 `where`（含 `AccessFilter` 与筛选）内执行，失效或越权返回 `null`，API 经 `requireCursorPage` 转 400 `INVALID_INPUT`（`path: '/cursor'`，不返回空页）；MCP 返回 `INVALID_INPUT` 工具错误。
- **防并列漂移**：`keysetPage` 取 `limit + 1` 并以 `(column, id)` 元组作键集；启用 `valueCursor` 的列表内嵌签发值固定页边界；多列排序用 `encodeCursor`/`decodeCursor`。
- **既有特例信封**（不另造新信封）：`/api/notifications`（另带 `unreadCount`）、`/api/conversations/{id}` 与 `/api/knowledge/wiki-pages/{pageId}`（详情内嵌 `nextCursor`）、`/api/conversations/search`。
- **Web**：无限列表统一 `useCursorList`（query key 包含全部筛选）+「加载更多」或 `useDrainPages`；遇到 `truncated` 必须可见提示。
