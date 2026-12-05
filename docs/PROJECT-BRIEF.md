# 项目概览与核心契约（PROJECT-BRIEF）

> 保留当前有效的需求基线、ID 约定（§16.2）、信息架构与导航（§17.2）及角色权限边界；架构与代码落点见 [ARCHITECTURE.md](ARCHITECTURE.md)，运维见 [OPERATIONS.md](OPERATIONS.md)，视觉见 [packages/web/DESIGN.md](../packages/web/DESIGN.md)。

## 1. 产品目标与核心原则

PACE（仓库名 `agentport`）是单机优先的内部智能体运行平台：接入 HTTP API / MCP 服务，用官方 `.claude/` 文件定义智能体，在隔离 Docker 沙盒中经 Claude Agent SDK 运行并观测交付。

- **技术栈**：Bun + TypeScript monorepo；前端 React 19 + Vite 8 + Tailwind CSS 4 + shadcn/ui + `@ui-sdk/react` + TanStack Router/Query/Table + Zustand + React Hook Form；后端 Hono + oRPC + Zod 4 + Drizzle ORM（`bun-sql`）+ BullMQ + Effect；数据 PostgreSQL 18（pgvector）+ Redis 8；智能体唯一底座 `@anthropic-ai/claude-agent-sdk`。
- **第一性不变量**：文件系统（`.claude/`）是智能体定义唯一投影，DB 是编辑来源；个人记忆权威为 DB（`user_preferences`），专家记忆权威为 `agent-memory/` 文件；只保留 Claude Agent SDK 一套执行底座。

## 16.2 ID 约定

常规业务实体主键统一由 `@agentport/db` 的 `newId(entity)` 在应用层生成 TypeID（`<prefix>_<uuidv7 base32>`，时间有序、自解释）；完整前缀以 `packages/db/src/id.ts` 为准：

| 实体 | 前缀 | 实体 | 前缀 | 实体 | 前缀 |
|---|---|---|---|---|---|
| server | `srv` | api tool | `tool` | agent | `agt` |
| conversation | `conv` | message | `msg` | channel | `chn` |
| channel message | `chm` | run | `run` | notification | `ntf` |
| run feedback | `rfb` | api token | `atk` | webhook endpoint | `whe` |
| webhook delivery | `whd` | external request | `xrq` | runtime environment | `rte` |
| runtime env version | `rtev` | agent workflow | `awf` | audit | `aud` |
| knowledge base | `kb` | knowledge folder | `kfd` | knowledge document | `kdoc` |
| knowledge version | `kdv` | knowledge chunk | `kchk` | knowledge tag | `ktag` |
| knowledge job | `kjob` | knowledge source | `ksrc` | knowledge source range | `krng` |
| knowledge sync run | `ksyn` | knowledge sync item | `ksit` | knowledge wiki page | `kwp` |
| knowledge wiki version | `kwv` | knowledge model profile | `kmp` | — | — |

**显式例外**：

- 关联表（`agent_skills`、`agent_servers`、`knowledge_document_tags`、`knowledge_document_source_ranges`、`knowledge_wiki_sources`、`channel_members`、`channel_agent_bindings`）：无独立 TypeID，用复合主键或复合唯一键。
- 自然键/复用主键：`user_preferences` 用 `business_id`；`memory_reviews` 复用 `run_id`；`platform_bootstrap` 固定 `'initial'`；`platform_settings` 固定 `'singleton'`；`channel_wakes` 用幂等派生键 `${channel_message_id}:${agent_id}`；`audit_log` 传入 `dedupeKey` 时直作主键。
- 认证与外部：Better Auth `user`/`account`/`session`/`verification` 使用随机技术 ID（可删除重建，业务记录只引用稳定 `businessId`）；市场技能沿用上游 `owner/repo/skill`；UI 列表行标识复用实体主键或列表内稳定组合键。

## 17.2 导航

当前有效的信息架构与侧栏导航树（视觉与交互细则见 [DESIGN-SYSTEM.md §7](DESIGN-SYSTEM.md)）：

```text
工作
├─ 找专家 /agents（默认入口，/ 按权限落到首个可用入口）
├─ 对话 /chat
├─ 频道 /channels
└─ 定时任务 /schedules
构建
├─ 资源 /skills（技能 / 连接器 / 插件 / 知识库 / 数据域）
└─ 评估 /eval
个人（底部账号入口进入；/personal 重定向 /personal/profile）
├─ 与专家协作：个人记忆 /personal/memory、记忆提案 /personal/reviews
├─ 工作记录：会话与成果 /personal/work、我的分享 /personal/shares、使用记录 /personal/usage
└─ 账号：个人资料 /personal/profile（默认）、账号安全 /personal/security
运维 /operations（底部独立入口，进入独立运维上下文）
├─ 运维：概况 /operations（含 SLO 与队列 ?section=observability、系统健康 ?section=health）、运行 /runs、运行环境 /runtime-environments、审计 /audit
├─ 平台：账户 /accounts、角色 /roles、治理 /governance、模型供应商 /models、安全运营 /security、集成 /integrations
└─ 返回工作区
```

- 命令面板（⌘K）200ms 防抖聚合搜索，完整结果页为 `/search`（不在侧栏）；页面映射见 [ARCHITECTURE.md §1.1](ARCHITECTURE.md#11-前端页面地图)。
- 找专家 `/agents` 保留「新建专家」扇形卡与「创建数字分身」入口卡（有 `agents.create` 时）；支持关键词/标签/收藏/最近使用排序与归档/软删除恢复，默认助手不可归档或删除。
- 专家详情 `/agents/$agentId` 含「概览 / 配置 / 专家记忆 / 指令（规则·风格·工作流·Hooks）/ 文件与版本」五个任务页签。
- 公开分享 `/s/<shareId>#<token>` 脱离外壳与登录态，锚定 `runId + path` 固定版本，token 只放 URL fragment，撤销后统一 404。

## 18. 账户、业务身份与权限边界

- **稳定 `businessId`**：管理员录入且不可修改/回收；创建人、负责人、会话、消息、运行、授权与个人记忆均直接记录 `businessId`。删除认证账号后以同 `businessId` 重建可恢复业务归属与个人记忆，旧会话与 API token/webhook 不复活。
- **默认四角色（DB 可配置，不硬编码）**：
  - **平台管理员**：全部功能、跨用户运维与审计（读取他人私有内容须留审计）；系统 admin 角色授权固定且至少保留一名活跃管理员。
  - **用户**：使用被授权专家，保有本人私有会话、消息与个人记忆。
  - **负责人**：创建并管理本人负责的专家（分配使用、指定维护人员、转交），不读他人正文。
  - **维护人员**：维护被指定的专家，不可新建/删除/转交专家或读他人正文。
- **角色·功能矩阵**：横向角色列 × 纵向功能树，动作与对象范围（全部 / 本人 / 被指定）同时生效；评估与定时任务分立；独立 MCP token 与公开分享 token 各自独立，不与登录权限混用。
- **范围外**：第三方 SSO/身份源同步、计费套餐、组织多租户均不在本期。
