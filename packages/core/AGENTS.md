# core 模块规则

> 通用原则、SDK 约束、交付流程见[根规则](../../AGENTS.md)；工作区与官方文件约定见 [ARCHITECTURE](../../docs/ARCHITECTURE.md)。本文件只写 core 的专属约束。

## 职责与边界

- core 是 api/worker/web 共用的纯机制层：官方文件渲染与解析、路径/名称校验、MCP 条目、密钥加解密、知识模型 HTTP 客户端。不碰数据库，不放 HTTP 路由、队列、沙盒编排或业务状态机。
- 纯函数模块不读写宿主文件、不启动进程。显式 I/O 入口集中在 `safe-fs.ts`（安全路径/原子写入/个人偏好投影/知识原件内容寻址 blob）、`outputs.ts`（会话产出草稿/快照）、`attachments.ts`（会话输入附件）与 `runtime.ts`（`appendStreamEvent` 注入 `send`/`expire` 的事件流写入）；除 `appendStreamEvent` 外均按调用方传入的根工作，不读环境变量或 CWD 猜目录。
- `knowledge-models.ts` 只发 HTTP；失败分类是 worker 重试策略的依据，不在这里写队列或 DB。
- `logger.ts` 是允许的基础设施入口：只为 api/worker 构造 pino logger（基字段、脱敏、作用域 child），不读写宿主文件、不建立连接。

## 唯一实现

- 官方文件投影只走 `renderWorkspace()` / `toWorkspaceInput()` 及 `official-files.ts` / `plugin-display.ts` 解析器。API 预览与 worker 落盘共用同一份，不另写生成器或第二套目录格式。
- 产出统一用 `prepareOutputDraft` / `captureOutputDraft` / `publishOutputSnapshot` / `listOutputFiles` / `readOutputFile`；个人偏好投影统一用 `personalMemoryDir` / `personalMemoryPath` / `writePersonalMemoryProjection`；密钥统一用 `encryptSecrets()` / `decryptSecrets()`。
- 服务日志唯一实现是 `src/logger.ts`（`@agentport/core/logger` 子路径）：api/worker 业务代码不得直接构造 pino。该子路径不进根入口，避免 web 引入 pino。

## 文件安全

- `safe-fs.ts` / `outputs.ts` / `attachments.ts` 的路径校验必须保留：只接受安全相对路径，拒绝绝对路径、`..`、符号链接逃逸、硬链接和非普通文件；校验以调用方传入的物理根为信任起点。个人偏好投影与附件目录 0700、文件 0600。
- 写入先落到临时文件/目录再原子改名；失败时只回收自己创建的内容，不删除可能由别处创建的数据。

## Effect 运行时

- `src/runtime.ts` 定义 api/worker 共用的 Effect 契约：`DbError`、`RunFailure`、`isRetryableFailure` 与 `runProgram`；错误分类只在这里定义，调用方不复制。对外业务 API 保持 Promise 签名，不让 Effect 泛型进入其他公开业务接口。跨包边界见 [ARCHITECTURE §1.2](../../docs/ARCHITECTURE.md#12-状态与副作用库的职责边界)。

## 浏览器子路径

- 根入口包含 `node:crypto` / `node:fs` 等模块，web 不得 import `@agentport/core` 根入口；web 实际只使用 `workspace`、`plugin-display`、`record` 三个子路径。
- 新增浏览器可达的子路径前，先确认它与传递依赖都不含 Node 内建与 `Buffer`。

## 验证

纯函数与存储改动跑 `bun run --filter @agentport/core typecheck` 与 `packages/core/test` 对应套件；路径/产出规则变更要覆盖拒绝逃逸与原子发布行为。
