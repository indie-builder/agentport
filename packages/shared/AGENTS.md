# shared 模块规则

> 根规则见 [../../AGENTS.md](../../AGENTS.md)；校验/错误/分页契约见 [VALIDATION](../../docs/VALIDATION.md)。跨端契约唯一来源是 `src/` 的 Zod schema。

## 边界与契约规则

- 只依赖 `zod`，不引入 React/DOM/Node、UI、DB、队列、文件或网络调用；不生成 TypeID（归 `@agentport/db` `newId`）。
- 跨端共享请求/响应、`ChatEvent`、`AgentRunJob`/`EvalRunJob`/`ScheduleTriggerJob`、`SandboxTask`、supervisor NDJSON 协议均在此定义；类型用 `z.infer`，判别联合用 `z.discriminatedUnion`。
- 唯一错误形状是 `src/base.ts` 的 `Problem` 与 `src/z.ts` 的 `ERROR_META`（`code`/`message`/`status`/`requestId`/`retryable`/`hint`，校验带 `path`/`errors`，`NOT_FOUND` 带 `resource`/`resourceId`），不新增平行错误信封；新增错误码兼容，改删属破坏性变更。
- `src/run-stream.ts` 是队列名、Redis key、入队选项与取消载荷的唯一来源；入口统一 `z.config(z.locales.zhCN())`。
- 列表分页统一用 `src/base.ts` 的 `pageQuerySchema` / `adminPageQuerySchema` / `offsetQuerySchema` 与 `cursorPageSchema` / `offsetPageSchema`（默认 50、上限 100 / 管理 200，默认值只放契约，见 [VALIDATION §3](../../docs/VALIDATION.md#3-分页契约)）。

## 验证

`bun run --filter @agentport/shared typecheck`，并按影响面跑相关后端套件。
