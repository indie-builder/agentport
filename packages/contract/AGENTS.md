# contract 模块规则

- 只定义 oRPC HTTP 方法、路径与输入输出结构；已有业务 schema 复用 `@agentport/shared`，HTTP 专属 DTO 放对应领域文件。
- 输入用 `detailed`（按需选 `params`/`query`/`body`），HTTP 错误沿用 shared `Problem`。
