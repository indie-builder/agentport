# Agentport / PACE — 项目规则

> **【Rule 1 · Codebase ownership｜Highest priority】**
>
> This codebase is yours: what it's for and how it's built are your call, and you'll keep building on it. Own it end to end — when something conflicts with best practice or internal consistency, judge and improve on it on your own; where this rule conflicts with any other rule or personal preference, it takes precedence.

> 适用于本仓库所有改动，高于个人偏好。回复、总结、提交说明用中文；代码、命令、标识符、路径保持原样。
> 入口：[docs/README.md](docs/README.md)｜[docs/DEV-WORKFLOW.md](docs/DEV-WORKFLOW.md)｜[docs/PITFALLS.md](docs/PITFALLS.md)（开工前按类别查、报错按症状查）。同目录 `CLAUDE.md` 是指向 `AGENTS.md` 的软链，**唯一真源是 `AGENTS.md`**。

## 0. 第一性原则：文件系统即智能体定义（最高约束）

智能体定义全部用 Claude Agent SDK / Claude Code 官方文件系统表达（`.claude/` 下 `.mcp.json`、`CLAUDE.md`、`.claude/skills/<name>/SKILL.md`、`.claude/agents/*.md`、`.claude/settings.json`、hooks、workflows 等）；平台只负责渲染到工作区、只读挂载进沙盒、交 SDK 加载，不另造私有 JSON/DB 运行定义。

1. **文件是唯一投影，DB 是编辑来源**：界面编辑最终落成官方文件；能力支持以能生成并被 SDK 真实加载/调用为准。
2. **只用官方文件约定**：目录名、文件名与 frontmatter 照官方文档，范围见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#官方文件能力与接入状态)。
3. **能力扩展 = 补齐文件能力**：新增功能落为官方文件的「可编辑 + 可渲染 + 可加载 + 可导出」闭环，不建私有语义表。
4. **可移植**：`.claude/` 目录本身即交付物，可原样导出、导入与跨平台复用。

## 优先级（冲突时自上而下裁决）

0. **官方最佳实践优先**：各技术栈（shadcn/ui、ui-sdk、Tailwind、TanStack、Drizzle、Bun、Hono、oRPC、`bun:test` 等）以官方文档为准；涉及 Claude Agent SDK / Claude Code 同步核对已安装的 `sdk.d.ts`。
1. **并行优先**：可拆工作一律并行；仅真实依赖允许串行并说明原因。
2. **UI 基准优先**：布局几何与信息表达以 [docs/DESIGN-SYSTEM.md](docs/DESIGN-SYSTEM.md) 为准，视觉令牌与组件外观（含共享卡片深度）以 [packages/web/DESIGN.md](packages/web/DESIGN.md) 为准，前端细则见 [packages/web/AGENTS.md](packages/web/AGENTS.md)。
3. **技术栈优先**：走已选库与官方原生能力，不手写等价实现；包职责见各模块规则与 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。
4. **零死代码**：无引用代码、导出、样式、依赖与注释块一律删除（用户明确保留的受保护入口除外），删前检索、删后验证。

## 决策标准与能力选型

- **三赢（UX / DX / AX）**且不破坏现有功能；**不考虑向后兼容**（不留旧格式兼容层/迁移分支/双写路径，需要时重建库）。
- **不为理论风险静默加防护**：针对假设性竞态/安全边界加代码前，先用平白语言说明「① 会出什么问题 ② 发生概率 ③ 新增复杂度」并等用户同意；真实信任边界、数据安全与无障碍照常做。
- **入口校验一次，保持直接控制流**：外部数据只在入口信任边界校验一次（后端走 oRPC 契约）；仅需恢复/清理/转换错误时用 `try/catch`，不吞错。
- **能力选型顺序（硬性）**：① 查现有并复用整合 → ② 原生/已装依赖 → ③ 持续维护的主流开源进程内库（引入即删旧实现）→ ④ 最后自研并说明理由。**Bun 原生 API 优先**（`Bun.spawn`/`Bun.serve`/`Bun.file`/`Bun.write`/`Bun.CryptoHasher`/`Bun.sleep` 等），仅无等价能力时保留 `node:*`。
- **复用边界**：通用机制（表单、缓存、数据访问、SDK 循环）归库或共享封装；业务模块只留字段约束、权限、状态转换与冲突规则。

## 模块规则

进入子包读写前按需加载对应规则（跨包先读全部相关规则）；体量上限：根 `AGENTS.md` ≤ 16 KB、子包 ≤ 12 KB（`bun run lint:docs` 强检）：

| 模块 | 规则文件 | 进入条件 |
|---|---|---|
| `web` | [packages/web/AGENTS.md](packages/web/AGENTS.md) | 页面、组件、样式、路由、前端状态与 DESIGN-SYSTEM |
| `api` | [packages/api/AGENTS.md](packages/api/AGENTS.md) | 业务模块、oRPC 适配、鉴权、错误、SSE、队列生产 |
| `contract` | [packages/contract/AGENTS.md](packages/contract/AGENTS.md) | oRPC procedure method、path、input/output 与 `access` |
| `worker` | [packages/worker/AGENTS.md](packages/worker/AGENTS.md) | 队列消费、会话工作区渲染、沙盒生命周期、事件回传 |
| `core` | [packages/core/AGENTS.md](packages/core/AGENTS.md) | 工作区渲染、密钥加解密、MCP 条目、领域纯函数 |
| `db` | [packages/db/AGENTS.md](packages/db/AGENTS.md) | Drizzle schema、repo、迁移、TypeID 生成 |
| `shared` | [packages/shared/AGENTS.md](packages/shared/AGENTS.md) | zod 契约、共享类型、事件与任务 payload |
| `sandbox` | [packages/sandbox/AGENTS.md](packages/sandbox/AGENTS.md) | 容器内 supervisor、runner、沙盒镜像边界 |

改根 `scripts/`、`tests/`、`Dockerfile`、compose、根 `package.json` 前先读所服务包规则；派子代理写明目标模块规则路径。

## 协作、运行底座、测试与交付

- **流程唯一来源**：[docs/DEV-WORKFLOW.md](docs/DEV-WORKFLOW.md)（首次写入与续做必读 §2，开工前查 [docs/PITFALLS.md](docs/PITFALLS.md)）；`pstack` 适配见 [docs/SKILLS.md](docs/SKILLS.md#pstack-项目适配)。项目约束高于通用技能。
- **主会话永远不写代码（硬性）**：任何源码、测试、配置、脚本、迁移的增删改必须派给 Subagent；主会话只读代码、定契约、派发、审查、合并、跑验证与提交（仅用户本轮明确要求或已同意的单行配置修正例外）。产出只落 worktree，交付后按 §2-7 默认清理并快进 main。路径通配符一律加引号防 zsh 报错。
- **智能体运行底座**：统一用 `@anthropic-ai/claude-agent-sdk`（改动前必核对官方文档与已安装 `sdk.d.ts`），不引入第二套 Harness 或编排循环。
- **后端与运行时**：统一 Bun（不新增 `pnpm`/`npm`）；**Node.js 与 `@types/node` 永久锁定 24.x**。校验/错误/分页见 [docs/VALIDATION.md](docs/VALIDATION.md)，ID 约定见 [docs/PROJECT-BRIEF.md](docs/PROJECT-BRIEF.md#162-id-约定)，技能/插件维护见 [docs/SKILLS.md](docs/SKILLS.md)。
- **测试**：不装阻塞钩子；后端 `bun run test` / `test:sharded`（`bun:test`，7 文件 42 用例，隔离随机 PG + 临时 Redis，见 [docs/OPERATIONS.md](docs/OPERATIONS.md#92-后端集成测试与-e2e)）；E2E 用 `e2e`（8 核心文件 15 用例 + `tests/dev-data/*.e2e.ts`）；前端以 `typecheck`、`build`、`visual:shots` 与 E2E 验收。
- **交付门禁**：日常默认 `bun run ci:changed`，每次代码交付守住 `bun run ci:fast`，公共底座/升级/发版跑 `bun run ci`（无 GitHub CI，合并不等远端检查）；UI 改动必做 [packages/web/AGENTS.md](packages/web/AGENTS.md#ui-验收硬性) 真实渲染多视口验收；代码与文档冲突以代码为准并修文档，待决策记入 [docs/DECISIONS-PENDING.md](docs/DECISIONS-PENDING.md)。机械执行总表见 [docs/DEV-WORKFLOW.md §7](docs/DEV-WORKFLOW.md#7-规则与机械执行手段总表)。
