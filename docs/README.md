# 文档索引

> `docs/` 权威入口。先按任务直达，不猜文件名。

## 按任务直达

| 任务 | 权威文档 | 常用命令 |
|---|---|---|
| 定位前端页面 / API 模块 / 代码边界 | [ARCHITECTURE.md §1.1](ARCHITECTURE.md#11-前端页面地图)、[§1.3](ARCHITECTURE.md#13-api-组织与-http-契约) | — |
| 改导航 / 信息架构 / ID 约定 | [PROJECT-BRIEF.md §17.2](PROJECT-BRIEF.md#172-导航)、[§16.2](PROJECT-BRIEF.md#162-id-约定) | `bun run dev` |
| 改布局 / 交互 / 无障碍 / 信息表达 | [DESIGN-SYSTEM.md §9](DESIGN-SYSTEM.md#全站页面布局契约) | `bun run dev` |
| 改视觉令牌 / 组件外观 | [packages/web/DESIGN.md](../packages/web/DESIGN.md) + `packages/web/src/styles.css` | `bun run dev` |
| UI 视觉验收 | [packages/web/AGENTS.md](../packages/web/AGENTS.md#ui-验收硬性) | `bun run visual:shots --full --route <路径>` |
| 升级依赖 / 技术栈 | [`package.json`](../package.json) + [`bun.lock`](../bun.lock) + [DEV-WORKFLOW.md §6](DEV-WORKFLOW.md#6-依赖升级) | `bun outdated --filter '*'` |
| 加 / 改 oRPC 接口、错误或分页 | [packages/contract/AGENTS.md](../packages/contract/AGENTS.md) + [VALIDATION.md](VALIDATION.md) | `bun run typecheck` |
| 写数据库迁移 | [packages/db/AGENTS.md](../packages/db/AGENTS.md) | `bun run db:generate && bun run db:migrate` |
| 跑测试 / 本地 CI | [DEV-WORKFLOW.md §5](DEV-WORKFLOW.md#5-门禁策略个人项目) | `bun run ci:changed` / `ci:fast` / `ci` / `test` |
| 排查报错 / 踩坑 / 故障应急 | [PITFALLS.md](PITFALLS.md) + [OPERATIONS.md §5](OPERATIONS.md#5-故障排查与应急处置) | — |

## 文档总览

| 文档 | 用途 |
|---|---|
| [`../AGENTS.md`](../AGENTS.md) | 根规则与模块规则入口（各包见 `packages/*/AGENTS.md`） |
| [DEV-WORKFLOW.md](DEV-WORKFLOW.md) | 研发流程、worktree 生命周期、三档 CI 门禁与机械执行总表 |
| [PITFALLS.md](PITFALLS.md) | 跨任务踩坑索引（开工前按类别查、报错按症状查） |
| [ARCHITECTURE.md](ARCHITECTURE.md) | 8 包分层、运行时拓扑、数据流、官方 `.claude/` 文件模型、OpenUI、Wren、知识库与 RBAC |
| [OPERATIONS.md](OPERATIONS.md) | 环境变量、部署、备份恢复、观测与日志契约、故障应急、测试隔离与 Wren 运维 |
| [DESIGN-SYSTEM.md](DESIGN-SYSTEM.md) | 前端工程规约：布局契约、交互/无障碍、信息表达、动效、技术栈与禁止项 |
| [VALIDATION.md](VALIDATION.md) | HTTP 校验边界、RFC 9457 `Problem` 错误契约与分页契约 |
| [SECURITY.md](SECURITY.md) | 安全基线、SSRF 白名单、沙盒/凭证信任边界与已验证检查项 |
| [PROJECT-BRIEF.md](PROJECT-BRIEF.md) | 需求基线、ID 约定（§16.2）、导航与信息架构（§17.2）、角色权限边界 |
| [DECISIONS-PENDING.md](DECISIONS-PENDING.md) | 开放待决策事项（`D-*`）与剩余项目级待办 |
| [SKILLS.md](SKILLS.md) | 技能/插件维护 SOP、项目适配与 `pstack` 适配 |
| [`../README.md`](../README.md) / [`../PRODUCT.md`](../PRODUCT.md) / [`../CHANGELOG.md`](../CHANGELOG.md) | 项目入口、产品定位与变更记录 |
