# worker 模块规则

> 根规则见 [../../AGENTS.md](../../AGENTS.md)；运行、日志契约与测试隔离见 [OPERATIONS](../../docs/OPERATIONS.md#日志契约规范)。

## 入口、队列与运行状态

- 入口只起 11 个 BullMQ consumer、reconciler 与 scheduler，不暴露业务 REST；唯一 HTTP 监听是固定端口的模型凭证代理（Bearer run token）。队列连接用 `createBunRedisClient(new RedisClient(...))`，业务 Redis 用 Bun `RedisClient`；日志走 `@agentport/core/logger`（`createServiceLogger` / `runScopedLogger`），禁直接构造 pino。
- 队列 payload、事件与 key 统一用 `@agentport/shared`；能直接调官方 SDK 的后台任务（知识 Wiki/图片、记忆审核、Wren enrich）直接 `query()`，聊天执行走 sandbox。
- 只认领 `queued → running`（及未启动的 `failed/infra`），BullMQ 重投 `running` 不得重跑；执行前重查 DB 主体与权限，不信 job 字段。
- 仅「停稳已确认 + 基础设施瞬时故障」允许重试（先改回 `queued` 再抛错）；终态用 CAS 只写一次，停稳、消息已存且不重试才发布产出，停止未确认交接 `pendingFinish` 等 reconcile 确认容器销毁。
- 每轮重渲染工作区并清掉解绑旧文件：`/workspace` 只读、`/mnt/outputs` rw、`/mnt/inputs` 与个人记忆只读；专家与子智能体记忆仅 `writeMode=native_auto` 时 rw（`proposal_only` 与频道 run 强制只读，`enabled=false` 时专家记忆不挂）。会话容器复用统一归 `SessionSandboxes`。

## 凭证、清理与 Effect 边界

- 模型代理常开，按 run 签发短期 token，结束即从内存撤销并尝试清 DB token hash；停稳后删 `.mcp.json`（删除失败禁止复用并销毁容器）。run 临时目录结束即删，持久目录（`outputs`/`sdk-sessions`/`agent-memory`）保留；关停先 abort 新容器、有界排空、关沙盒与队列、最后关 Redis 与 DB。
- `runner-client.ts`、`scheduling/reconcile.ts` 用 Effect 管任务内取消/超时/作用域/有界并发与类型化错误（共用 core `RunFailure`/`isRetryableFailure`），不接管 BullMQ/`SessionSandboxes`/SDK，Effect 类型不进队列 payload。

## 验证

`bun run --filter @agentport/worker typecheck` 与 `bun run test -- packages/worker/test/run-execution-lifecycle.test.ts`（见 [OPERATIONS](../../docs/OPERATIONS.md#92-后端集成测试与-e2e)）。
