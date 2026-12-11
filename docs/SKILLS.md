# 项目技能与插件维护

> 技能与插件更新、项目适配及 `pstack` 适配的唯一 SOP。上游技能位于 `.agents/skills/`，经 `.claude/skills/` 相对软链供 Claude Code 读取，版本锁定在 `skills-lock.json`（具体清单以该文件为准）。

## 项目自研技能

位于 `.claude/skills/` 真实目录，不进 `.agents/skills/` 或 `skills-lock.json`，更新上游时不得覆盖删除：

- `visual-check`：UI 真实渲染抽查（`bun run visual:shots` → `scripts/visual-shots.mjs`），默认起隔离 PG/Redis 与 API/Web，截图落 `.visual/`（已 gitignore）；`--base-url` 复用已有栈，`--keep` 保留环境。
- `agent-run-lifecycle-formal`：Agent Run 生命周期 TLA+ 形式化验证（`formal/agent-run-lifecycle/`，`bun run verify:formal`）。

## 技能与插件更新 SOP

1. **前置**：进入 worktree，核对 `bunx skills@latest --version`、`claude --version`，记录当前 lock hash 与本地适配差异（Git HEAD 已可恢复的内容不另存副本）。不安装与项目栈冲突的技能（如 Playwright、Vitest）。
2. **更新上游技能**：
   - 先运行 `bunx skills@latest update --project --yes`（只比对上游 hash，输出 up to date 不代表目录无本地漂移）。
   - 定向重装：`bunx skills@latest add <repo> --skill <name> --agent claude-code --agent universal -y`（两个 `--agent` 缺一不可，防退化为 copy 模式）。
   - 删除：`bunx skills@latest remove <name> -y`，并清理 lock、软链与文档。
   - `skills-lock.json` 的 `computedHash` 保留上游 CLI 值，不因本地 `Project convention` 改写。
3. **更新插件**：先 `claude plugin marketplace update <marketplace>`，再 `claude plugin update <id> --scope <scope> --json`；保持原发布 pin，不卸载重装，不改上游缓存。user scope 变更需说明跨项目影响。
4. **并发与核验**：只读检查可并行，`skills-lock.json` 与插件注册表写入串行。完成后核对：① lock = 目录 = 有效相对软链；② 下方项目适配已完整补回；③ `bunx --bun shadcn@latest info --json -c packages/web` 退出 0 且指向当前 worktree。

## 必须保留的项目适配

重装或更新对应上游技能后，必须补回 `SKILL.md` 顶部中文 `Project convention`（必要时补上游根 `LICENSE`），其余 `references/` 保持上游原样：

- **`shadcn`**：`SKILL.md` 顶部 `Project convention` 与命令示例统一用 `bunx --bun shadcn@latest`；项目内命令从 worktree 根加 `-c packages/web`（`preset decode/url/open` 不加 `-c`）。
- **`openui`**：收窄 `description`（仅在明确涉及 OpenUI/`@openuidev/*` 时触发）；UI 走 shadcn/ui-sdk + Tailwind 4 `@theme`，运行底座仅 Claude Agent SDK，不接 Gateway/Autofix。
- **`better-auth-best-practices` / `drizzle-orm-patterns`**：认证以 `packages/api/src/modules/auth` + Hono 接线为准；主键用应用层 `newId(entity)` TypeID（例外见 [PROJECT-BRIEF §16.2](PROJECT-BRIEF.md#162-id-约定)），迁移只走 `bun run db:generate` + `db:migrate`。
- **`react-hook-form` / `router-core` / `react-router` / `router-query` / `tanstack-query-best-practices`**：对准 React 19 + Vite SPA（`useZodForm`、`@ui-sdk/react` + `shadcn/ui`、`packages/web/src/router.tsx`、`lib/queries.ts`），版本以 `package.json` / `bun.lock` 为准，不引入 TanStack Start/SSR 或 Radix。
- **`zustand-5`**：移除上游 frontmatter `allowed-tools` 预授权行；仅用于跨组件非服务端交互状态（复用 `packages/web/src/lib/chat-store.ts`），原子 selector + `useShallow`，版本以 `package.json` / `bun.lock` 为准。
- **`docker-build-strategies` / `docker-compose-patterns` / `mcp-builder` / `vercel-composition-patterns` / `unslop` / `apple-design` / `break-ui` / `emil-design-eng`**：仅桌面 Web 浅色（`@ui-sdk/react` + `shadcn/ui`、Tailwind 4 `@theme`、CSS transitions + WAAPI，遵循 `packages/web/AGENTS.md` + `packages/web/DESIGN.md` + `docs/DESIGN-SYSTEM.md`），Docker 统一使用 `bun install --frozen-lockfile` 与根 `Dockerfile` 既有阶段，MCP 沿用 Hono `/mcp/:serverId`（`packages/api/src/modules/servers/mcp-endpoint.ts`）+ `packages/shared/src/agent.ts` + `packages/core/src/official-files.ts`，不换栈、不建 `plans/`。
- **`ui-sdk`**：原样保留；用原生 `@ui-sdk/react/<component>` 直连，API 查阅 `packages/web/node_modules/@ui-sdk/*/docs/`。升级只改根 `package.json` `catalog` 精确 pin（`@ui-sdk/core` 与 `@ui-sdk/react` 同版本），升级前备份随包 `docs/` 对照 diff，升级后跑 `typecheck`、`build`、`ci:changed` 与 `visual:shots`（重点复测 experimental `agent`/折叠/表单隐藏字段）。

## pstack 项目适配

`pstack` 按上游原样使用（`.agents/playbooks/` 放 6 个短适配器），冲突处按本表执行：

| 上游默认 | 本项目执行 |
|---|---|
| 自动 commit / PR / 外发 | 仅在当次授权范围内执行；未授权停在已验证的未提交差异 |
| 推送/合并后监控 CI | 使用本地 `bun run ci`，无远端 CI，合并不等待 |
| 每个委派强制独立 worktree | 默认共享当前任务树按文件边界并行；额外隔离也落在 `.claude/worktrees/<slug>` |
| 主编排直接改文件 | 全部编辑派子代理；主会话只读、定契约、派发、审查、验证与提交 |
| 自建进度账 | 普通任务用原生待办/对话；暂停交接用原生 checkpoint；教训进 `docs/PITFALLS.md` |
| 自动升降 effort / 兼容性审查 / 改插件缓存 | 精确派发 model/effort；个人项目不向后兼容（不留 shim）；不改上游插件缓存 |
| 全量清理注释/大文件 | 按改动面给建议；仅超 3000 行按领域拆分（`bun run lint:lines`） |
