# sandbox 模块规则

> 根规则见 [../../AGENTS.md](../../AGENTS.md)；镜像与运行约定见 [ARCHITECTURE](../../docs/ARCHITECTURE.md)。

## 职责与协议

- 仅承载容器内入口：`session-supervisor` 常驻接收 `start`/`input`/`cancel` 每轮起 `runner`；`probe` 做 stdio MCP 试连；`native-plugins` 调官方 CLI 管理插件。不连 DB/Redis、不起 HTTP、不管理空闲回收；协议只用 `@agentport/shared` schema。
- 握手顺序：发 `ready` → 收到 `start` spawn runner 写任务后发 `started`（单活 run）→ 退出后等进程组停稳、排空 stdout 再发 `settled`（`stopped: false` 时宿主必须销毁容器不可复用）。stdout 只写 NDJSON，日志写 stderr；单行上限 `SUPERVISOR_INPUT_MAX_BYTES`（8 MiB），超限显式失败。

## SDK 与权限边界

- SDK 选项只在 `runner.ts` 装配（`settingSources: ['project']`、`permissionMode`、`allowedTools`/`disallowedTools`、`hooks`、`skills`/`plugins`、`resume`/`fork`）；改前先核对官方文档与 `sdk.d.ts`。
- 保持边界：`/workspace` 只读、`/mnt/outputs` rw、`/mnt/inputs` 与个人记忆只读；专家与子智能体记忆可写性由 worker 按 `memory_policy` 决定（仅 `native_auto` 可写），路径由 `hooks.ts` `PreToolUse` 收窄；`dontAsk` 拒绝未预批准工具；凭证仅从 `start` 帧进 env、不落盘不打日志。

## 验证

`bun run --filter @agentport/sandbox typecheck` 与 `bun run test -- packages/sandbox/test/sandbox-protocol.test.ts`。
