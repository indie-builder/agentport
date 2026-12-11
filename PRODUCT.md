# Product

<!-- impeccable:product-schema 1 -->

## Product Purpose & Positioning

PACE 让用户像找同事一样找到合适的专家，通过对话把真实工作交出去并取得可验证的交付物。实现上**配置即文件、运行即沙盒**——智能体由 Claude Code 可直接读取的官方 `.claude/` 目录定义，运行时挂载 HTTP API 为标准 MCP 端点，只保留 Claude Agent SDK 一个执行底座。

核心路径：**找专家 → 对话或创建 → 交付物预览/版本/下载/固定版本分享 → 个人与专家记忆/提案**（自动进化尚未实现）。

## Users & Roles

多账户内部平台，按不可变的稳定 `businessId` 隔离业务归属与个人记忆（详细身份机制与权限矩阵见 [docs/PROJECT-BRIEF.md](docs/PROJECT-BRIEF.md)）。默认四角色存于 DB：

- **平台管理员**：全部功能与跨用户运维/审计（读他人私有内容须留审计）。
- **用户**：使用被授权专家，保有本人私有会话、消息与个人记忆。
- **负责人**：创建并管理本人负责的专家（分配使用、指定维护人员、转交），不读他人正文。
- **维护人员**：维护被指定专家，不可新建/删除/转交或读他人正文。

## Operating Context & Constraints

- **高频使用、低频高准确度配置**：长时间在线桌面浏览器；常见失败为配置错误、权限被拒与模型超时。
- **能力范围**：MCP 三源与 OpenAPI 导入、智能体 `.claude/` 文件定义、沙盒运行与会话成果/分享、知识库（RAG/多模态/外部源）、Wren 数据域、频道协作、个人记忆与记忆提案、定时任务、评估、命名运行环境、治理/预算/审计/限流。
- **约束与范围外**：单机部署优先；沙盒隔离、密钥脱敏、内置工具默认禁用（显式例外：Bash、受路径 hook 约束的原生文件工具、按配置启用的 `TodoWrite`/`Agent`/`Workflow`）。本期不做第三方 SSO、身份源同步、套餐计费与组织多租户。

## Brand, Principles & Accessibility

- **品牌**：产品名 **PACE**（仓名 `agentport`），中文界面、技术标识保留英文，语气克制精确无营销话术。视觉令牌与组件外观见 [`packages/web/DESIGN.md`](packages/web/DESIGN.md)，布局与交互规范见 [`docs/DESIGN-SYSTEM.md`](docs/DESIGN-SYSTEM.md)，导航与 ID 约定见 [`docs/PROJECT-BRIEF.md`](docs/PROJECT-BRIEF.md)。
- **核心原则**：先完成用户目标与交付；配置可移植；失败可恢复；默认安全；默认可访问；运行可解释；最小权限与对象范围。
- **无障碍**：全键盘可达、正文对比度 ≥4.5:1、单层可见焦点、遵守 `prefers-reduced-motion`。
