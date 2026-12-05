# db 模块规则

> 根规则见 [../../AGENTS.md](../../AGENTS.md)；运维与测试隔离见 [OPERATIONS](../../docs/OPERATIONS.md#92-后端集成测试与-e2e)。

## 边界、Schema 与迁移

- 只做 Drizzle schema、迁移、repo 与 TypeID 生成；不含 HTTP、队列、SSE、沙盒、SDK 或业务编排；**禁读 `process.env`**，连接与 `max` 由 `createDb(url, { max })` 经调用方传入（`drizzle-orm/bun-sql`，不恢复 `pg` / `.rows` / `rowCount`）。事务保持短小、不做外部 I/O。
- 表定义在 `src/schema/<domain>.ts`（枚举列与 `CHECK` 派生自 `@agentport/shared` `.options`），`src/schema.ts` 汇总导出；改动后走 `bun run db:generate` + 核对 SQL + `bun run db:migrate`，不回改已应用迁移、不留旧数据兼容层；同步更新对应 docs。

## ID、主体、分页与事务

- 常规实体主键用 `src/id.ts` 的 `newId(entity)`；例外按 [PROJECT-BRIEF §16.2](../../docs/PROJECT-BRIEF.md#162-id-约定)。
- 含用户内容的 repo 接收 `AccessFilter` 在 SQL 中按 `businessId` 与 scopes 过滤；`LIKE`/`ILIKE` 必须经 `src/repo/like.ts` 转义。
- 列表 repo 用 `src/repo/crud.ts` 的 `keysetPage`（`limit+1`、`(排序列, id)` 键集），游标锚点在同一 `AccessFilter`/筛选内校验，失效返回 `null` 由 API 转 400（见 [VALIDATION §3](../../docs/VALIDATION.md#3-分页契约)）。
- 多步状态转换用 `db.transaction` + CAS / `FOR UPDATE`，事务内每条读写仍带主体与范围条件。

## 验证

`bun run --filter @agentport/db typecheck`、`bun run lint:db` 及相关 `bun run test`。
