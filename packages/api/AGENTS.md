# api 模块规则

> 根规则见 [../../AGENTS.md](../../AGENTS.md)；校验/错误/分页见 [VALIDATION](../../docs/VALIDATION.md)；日志契约见 [OPERATIONS](../../docs/OPERATIONS.md#日志契约规范)。

## 业务组织与 oRPC 适配

- 按 **HTTP 领域**组织于 `src/modules/<业务域>/`（无 DDD 分层、仓储接口或 `DomainError`）；`router.ts` 用 `implement(<domain>Contract).$context<RequestContext>()` 做薄适配，处理授权、对象范围、状态转换与冲突；仅真实多步编排建 `use-cases.ts`。
- 原生 HTTP 边界放同域 `http.ts`（认证用 `routes.ts`），直连 Hono 读写 `Request`/`Response`（better-auth、`/mcp`、SSE、文件/ZIP）；入口为 `src/index.ts` 的 `Bun.serve` + `buildApp()`。

## 契约、错误与分页

- HTTP 契约在 `@agentport/contract/<业务域>`，用 `detailed` 输入（`params`/`query`/`body`），output 不符返回 500 `RESPONSE_INVALID`。
- 唯一 wire 错误形状是 shared `Problem`，由 `src/http/errors.ts` 统一转换；业务规则冲突抛 `@agentport/core` 的 `AppError` / `fail()`，不降级成 500。
- 列表用 `src/http/pagination.ts` 的 `requireCursorPage` / `invalidCursor`（失效返 400 `INVALID_INPUT`、`path: /cursor`），不手写切片。

## 认证、授权与运行时边界

- `requireUser` 校验 better-auth 会话并拒绝停用账户与 service principal；`requirePermission` 后必须调用 `authorize`/`authorizeObject` 校验对象范围（列表传 `accessFilter`），范围不符返回 404 不泄露存在性；管理员跨用户读取须留审计；`/mcp`、run token、share token 保持各自边界；非 `/api` 原生路由用 `access()` 显式挂载。
- API 只做路由、入队、SSE 订阅与评估入队，不启容器、不跑 SDK、不消费队列；取消 queued run 用 CAS 写终态，取消 running run 只发信号；预览复用 core `renderWorkspace`。
- DB 访问全部收口于 `@agentport/db` repo；日志走 `@agentport/core/logger`（`createServiceLogger` / `requestScopedLogger`）。
- **Effect 边界**：仅在请求内确有类型化错误/超时/成对资源（如 `modules/servers/test-connection.ts`）时使用，经 `Effect.runPromiseExit` 退出，Effect 类型不进契约或路由签名。
