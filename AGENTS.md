# Agentport / PACE — 项目规则

> **【Rule 1 · Codebase ownership｜Highest priority】**
>
> This codebase is yours: what it's for and how it's built are your call, and you'll keep building on it. Own it end to end — when something conflicts with best practice or internal consistency, judge and improve on it on your own; where this rule conflicts with any other rule or personal preference, it takes precedence.

> 回复、总结、提交用中文；代码、命令、标识符、路径保持原样。`CLAUDE.md` 是指向本文件的软链，**唯一真源是 `AGENTS.md`**。导航：[docs/README.md](docs/README.md)。

## 0. 第一性原则：文件系统即智能体定义（最高约束）

智能体定义全部用 Claude Code / Agent SDK 官方 `.claude/` 文件表达（`.mcp.json`、`CLAUDE.md`、`skills/`、`agents/`、`settings.json`、hooks、workflows），平台只渲染、只读挂载并交 SDK 加载，不建私有运行定义：

1. **文件是唯一投影，DB 是编辑来源**（以 SDK 真实加载/调用为准）。
2. **只用官方约定**：见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#官方文件能力与接入状态)。
3. **能力扩展 = 补齐文件能力**：「可编辑 + 可渲染 + 可加载 + 可导出」闭环，不建私有语义表。
4. **可移植**：`.claude/` 即交付物，可原样导出、导入与复用。

## 优先级与决策

冲突自上而下裁决：0) **官方最佳实践优先**（SDK 核对 `sdk.d.ts`）；1) **并行优先**（仅真实依赖串行并说明）；2) **UI 基准优先**（[DESIGN-SYSTEM](docs/DESIGN-SYSTEM.md) / [DESIGN.md](packages/web/DESIGN.md) / [web 规则](packages/web/AGENTS.md)）；3) **技术栈优先**（[架构](docs/ARCHITECTURE.md)）；4) **零死代码**（受保护入口除外）。

- **三赢（UX/DX/AX）且不向后兼容**：不留兼容层、迁移分支或双写路径。
- **不为理论风险静默加防护**：加防御前先说明「① 问题 ② 概率 ③ 复杂度」并等用户同意。
- **入口校验一次**：仅在信任边界校验；仅需恢复/清理/转换错误时用 `try/catch`，不吞错。
- **能力选型顺序**：① 复用现有 → ② 原生/已装依赖 → ③ 主流进程内库（引入即删旧实现）→ ④ 自研并说明理由；**Bun 原生 API 优先**（机械约束见 [DEV-WORKFLOW §7](docs/DEV-WORKFLOW.md#7-规则与机械执行手段总表)）。
- **复用边界**：通用机制归库或共享封装；业务模块只留约束、权限与状态转换。

## 模块规则

改子包或根脚本/配置/测试前先读对应规则（派子代理写明规则路径）：

| 模块 | 规则 | 范围 |
|---|---|---|
| `web` | [packages/web/AGENTS.md](packages/web/AGENTS.md) | 页面/样式/路由/状态 |
| `api` | [packages/api/AGENTS.md](packages/api/AGENTS.md) | HTTP 域/oRPC/鉴权/SSE |
| `contract` | [packages/contract/AGENTS.md](packages/contract/AGENTS.md) | oRPC 契约与 DTO |
| `worker` | [packages/worker/AGENTS.md](packages/worker/AGENTS.md) | 队列/工作区/沙盒生命周期 |
| `core` | [packages/core/AGENTS.md](packages/core/AGENTS.md) | 官方文件/安全/纯函数 |
| `db` | [packages/db/AGENTS.md](packages/db/AGENTS.md) | schema/repo/迁移/TypeID |
| `shared` | [packages/shared/AGENTS.md](packages/shared/AGENTS.md) | zod 契约/事件/载荷 |
| `sandbox` | [packages/sandbox/AGENTS.md](packages/sandbox/AGENTS.md) | supervisor/runner/权限 |
| `sdk` | [packages/sdk/AGENTS.md](packages/sdk/AGENTS.md) | 外部 v1 SDK/SSE/Webhook 验签 |
| `cli` | [packages/cli/AGENTS.md](packages/cli/AGENTS.md) | `agentport` 双受众 CLI |

## 协作、运行底座与交付

- **流程**：[DEV-WORKFLOW](docs/DEV-WORKFLOW.md)（续做读 §2）、[PITFALLS](docs/PITFALLS.md)、[SKILLS](docs/SKILLS.md#pstack-项目适配)；项目约束高于通用技能。
- **主会话永远不写代码（硬性）**：源码、测试、配置、脚本、迁移增删改派 Subagent；主会话只读、定契约、派发、审查、合并、验证与提交（仅用户明确要求或已同意的单行配置修正除外）。产出落 worktree，交付后清理并快进 main；通配符加引号。
- **唯一执行底座**：`@anthropic-ai/claude-agent-sdk`（改前核对文档与 `sdk.d.ts`），不建第二套 Harness。
- **运行时与规范**：统一 Bun；校验/分页见 [VALIDATION](docs/VALIDATION.md)，ID 见 [PROJECT-BRIEF §16.2](docs/PROJECT-BRIEF.md#162-id-约定)，技能见 [SKILLS](docs/SKILLS.md)，机械约束总表见 [DEV-WORKFLOW §7](docs/DEV-WORKFLOW.md#7-规则与机械执行手段总表)。
- **门禁**：日常 `bun run ci:changed`，交付守 `bun run ci:fast`，底座/升级/发版跑 `bun run ci`；E2E 跑 `bun run e2e:suite` / `bun run test:e2e`（见 [OPERATIONS §6.1](docs/OPERATIONS.md#61-e2e-测试与隔离资源)）；UI 必做 [UI 验收](packages/web/AGENTS.md#ui-验收硬性)；冲突以代码为准并修文档，待决策记 [DECISIONS-PENDING](docs/DECISIONS-PENDING.md)。
