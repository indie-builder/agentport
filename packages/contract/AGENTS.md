# contract 模块规则

- 只定义 oRPC HTTP 方法、路径、输入输出结构与访问元数据，仅依赖 `@agentport/shared`、`zod` 与 `@orpc/contract`。
- 已有业务 schema 复用 `@agentport/shared`；HTTP 专属 DTO 放对应领域文件。路径不带 `/api`（由 API 统一挂载），输入用 `detailed`（按需选 `params`/`query`/`body`），每个过程必须显式声明 `access` 元数据。
- 不引入 DB、文件、队列或服务端实现；HTTP 错误沿用 shared `Problem`。
- 验证：`bun run --filter @agentport/contract typecheck`。
