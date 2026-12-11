# cli 模块规则

> 根规则见 [../../AGENTS.md](../../AGENTS.md)；依赖的 SDK 规则见 [../sdk/AGENTS.md](../sdk/AGENTS.md)。

## 边界与输出约束

- `@agentport/cli` 面向人类开发者（TTY 表格/流式文本）与自动化/智能体（`--json` 或非 TTY 自动切 JSON/NDJSON），仅允许依赖 `@agentport/sdk`、`@agentport/shared` 与 Bun/Node 标准库。
- **严禁使用 `console.log` / `console.error`**：数据统一经 `process.stdout.write` 输出，状态提示、进度与错误统一经 `process.stderr.write` 输出，确保 `--json` 与管道场景下 `stdout` 零污染。
- 凭证文件（`~/.config/agentport/config.json`，支持 `AGENTPORT_CONFIG_PATH` 覆写）必须以 `0600` 权限落盘；展示配置时脱敏 token，优先遵循 `CLI flags > env > --profile > activeProfile`。
