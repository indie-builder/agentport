# db 模块规则

> 根规则见 [../../AGENTS.md](../../AGENTS.md)；运维与测试隔离见 [OPERATIONS §6.1](../../docs/OPERATIONS.md#61-e2e-测试与隔离资源)。

## 边界、Schema 与迁移

- 只做 Drizzle schema、迁移、repo 与 TypeID；连接参数经 `createDb(url, { max })` 传入，事务保持短小、不做外部 I/O。
- 表定义在 `src/schema/<domain>.ts`；改动后走 `bun run db:generate` + 核对 SQL + `bun run db:migrate`，不回改已应用迁移、不留旧数据兼容层，同步更新对应 docs。

## ID、主体、分页与事务

- 常规实体主键用 `src/id.ts` 的 `newId(entity)`；例外按 [PROJECT-BRIEF §16.2](../../docs/PROJECT-BRIEF.md#162-id-约定)。
- 含用户内容的 repo 接收 `AccessFilter` 在 SQL 中按 `businessId` 与 scopes 过滤。
- 列表 repo 用 `src/repo/crud.ts` 的 `keysetPage`（`limit+1`、`(排序列, id)` 键集），游标锚点在同一 `AccessFilter`/筛选内校验，失效返回 `null` 由 API 转 400（见 [VALIDATION §3](../../docs/VALIDATION.md#3-分页契约)）。
- 多步状态转换用 `db.transaction` + CAS / `FOR UPDATE`，事务内每条读写仍带主体与范围条件。
