# Changelog

所有对外可见变更记录在此，格式参考 [Keep a Changelog](https://keepachangelog.com/)，版本号遵循 [SemVer](https://semver.org/)。完整逐提交与历史版本明细见 Git 历史。

## [Unreleased]

- **智能体与协作能力**：聊天附件（`/mnt/inputs`）、原生 `AskUserQuestion` 澄清提问、原生 `TodoWrite` 进度清单、不可变会话成果与固定版本公开分享（`/s/<shareId>#<token>`）、专家记忆策略与主题+索引双文件提案、多人多专家频道协作。
- **开放 API、集成与实时流**：开放 `/api/v1/openapi.json` 原生 OpenAPI v1 规范、统一 `Idempotency-Key` 幂等语义、Webhook 投递运维与外部 Run 状态机、升级身份限流与鉴权后全局限流、SSE 周期心跳与 `Last-Event-ID` 断点续传。
- **发现、资源与数据**：专家可见性/标签/收藏/归档/软删除、⌘K 统一搜索与 `/search`、技能审核生命周期、generated 连接器内网白名单 + OpenAPI 批量导入 + `outputSchema`、WeKnora 对标知识库（COW/FAQ/Wiki/多模态/14 来源）、Wren 数据语义层（`data_domain`）。
- **契约、性能与工程加固（Wave 1–4）**：规则文件统一以 `AGENTS.md` 为唯一真源（`CLAUDE.md` 软链）；后端迁移至 Bun + Hono + oRPC + `bun:test`；前端迁移至 `@ui-sdk/react` 原生原语与 Claude CDS 视觉基线；本地三档 CI（`ci:changed`/`ci:fast`/`ci`）与 TLA+ 形式化验证；闭合 D-88 Stage 3a ①–⑥ 与 D-89–D-94、补齐 HNSW 迁移与知识库原子审计、消除 DB N+1 与大表清理超时、优化前端首屏与 OpenUI 容错，并加固 Compose Linux 网络/环境变量、备份恢复/冒烟脚本与 Wren 运行时。

## 历史里程碑摘要（0.1.0 – 0.14.0）

- **0.14.0 (2026-10-25)**：SDK 原生 `resume`/`forkSession`、子智能体官方 `mcpServers`、SSE `XREAD BLOCK`、stdio 沙盒探针、`.claude/` 目录 ZIP 导出、统一 `tar.gz` 备份恢复、RHF 表单与 CodeMirror 6。
- **0.12.0 – 0.13.1 (2026-10-21 – 10-24)**：shadcn/ui + 页面骨架 + `@theme` 令牌化、全路由限流、优雅关停与文档单一真相收敛。
- **0.8.0 – 0.11.0 (2026-10-20 – 10-21)**：浅色令牌体系、核心页面骨架重写、preview/runtime 共用 `@agentport/core/workspace`。
- **0.4.0 – 0.7.1 (2026-10-20)**：Effect 任务副作用管理、RFC 9457 `Problem` 异常体系、同步子智能体委派、D-17 模型凭证代理、挂起式工具审批与本地网关支持。
- **0.1.0 – 0.3.0 (2026-10-20)**：首个可用版本（MCP 三源、Docker 沙盒、BullMQ/SSE、评估、审计、备份恢复、安全加固、契约边界校验与 `e2e` 迁移）。
