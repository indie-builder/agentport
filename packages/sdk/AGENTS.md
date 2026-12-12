# sdk 模块规则

> 根规则见 [../../AGENTS.md](../../AGENTS.md)；外部 HTTP 契约与错误/分页规则见 [VALIDATION](../../docs/VALIDATION.md)。

## 边界与实现约束

- `@agentport/sdk` 是面向外部集成方与 `@agentport/cli` 的官方 TypeScript SDK，仅允许依赖 `@agentport/shared` 与 Web 标准 API（`fetch`、`crypto.subtle`、`ReadableStream`、`TextEncoder`、`TextDecoder`、`AbortSignal`、`crypto.randomUUID`），**禁止**引入 `node:*` 内建模块、服务端包或第三方依赖，确保同时兼容 Bun、Node 24 与浏览器环境。
- `AgentportClient` 统一处理 Bearer 鉴权、`Problem` 解析（`AgentportError`）、指数退避与 `Retry-After` 重试（仅对 `429`、`503`、`409 IDEMPOTENCY_IN_PROGRESS` 及网络瞬断重试），并为 `POST /api/v1/runs` 与 `POST /api/v1/runs/{id}/instructions` 自动生成 `Idempotency-Key`。
- `src/webhook.ts` 使用 Web Crypto `crypto.subtle.sign` / `crypto.subtle.verify` 实现多 `v1=` 签名与防重放窗口校验，协议与 `packages/core/src/webhook-signature.ts` 保持一致。
