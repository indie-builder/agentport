# core 模块规则

> 根规则见 [../../AGENTS.md](../../AGENTS.md)；工作区与官方文件约定见 [ARCHITECTURE](../../docs/ARCHITECTURE.md)。

## 职责、唯一实现与文件安全

- api/worker/web 共用的纯机制层：官方文件渲染与解析、路径校验、MCP 条目、密钥加解密、知识模型 HTTP；不含业务状态机、路由、队列或沙盒编排。
- 显式状态与 I/O 集中在 `safe-fs.ts`、`outputs.ts`、`attachments.ts`（按调用方传入根路径工作，不依赖 CWD）与 `runtime.ts`（注入 `send`/`expire` 写事件流）；`logger.ts` 为 `@agentport/core/logger` 子路径。
- 唯一实现：工作区投影走 `renderWorkspace()` / `toWorkspaceInput()` 及 `official-files.ts` / `plugin-display.ts`；产出走 `outputs.ts`；个人偏好投影走 `safe-fs.ts`；密钥走 `encryptSecrets()` / `decryptSecrets()`。
- 文件安全：只接受安全相对路径，拒绝绝对路径、`..`、软/硬链接逃逸与非普通文件；个人记忆与附件目录 0700、文件 0600；写入先落临时文件再原子改名。
- **异步运行时工具**：`src/runtime.ts` 导出 `DbError`、`RunFailure`、`isRetryableFailure` 与 `createConcurrencyLimit`，基于原生 `async/await` 实现（见 [ARCHITECTURE §1.2](../../docs/ARCHITECTURE.md#12-状态与副作用库的职责边界)）。
