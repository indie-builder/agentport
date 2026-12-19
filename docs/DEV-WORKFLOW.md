# 研发流程规范

> 本文件是**执行流程**的唯一来源；`AGENTS.md` 只放指针与最高约束。个人项目不加阻塞式 pre-commit 钩子，日常用 `bun run ci:changed`，每次代码交付守住 `bun run ci:fast`，公共底座与发版跑 `bun run ci`。

## 1. 文档体系（单一真相）

| 关切 | 权威文件 |
|---|---|
| 产品定义、导航与 ID 约定 | `PRODUCT.md` + `docs/PROJECT-BRIEF.md` |
| 技术栈、目录与数据流 | `docs/ARCHITECTURE.md` |
| 视觉权威 / 布局与交互规约 | `packages/web/DESIGN.md` + `packages/web/src/styles.css` / `docs/DESIGN-SYSTEM.md` |
| 编码规则与禁止事项 | 根 `AGENTS.md` + `packages/<pkg>/AGENTS.md` |
| 开放决策与项目级待办 | `docs/DECISIONS-PENDING.md` |
| 依赖与变更历史 | `package.json` + `bun.lock` + `CHANGELOG.md` + 本文 §6 |
| 单任务跟踪 / 跨任务踩坑 | 当前对话与运行时原生待办（不建任务目录）/ `docs/PITFALLS.md` |

## 2. 任务生命周期

1. **需求澄清（主 checkout）**：对齐目标、边界、涉及文件与验收方式；用户确认前不建 worktree、不改代码。
2. **建隔离环境**：新开发任务首次写入前 `git fetch origin main`，在 `<主 checkout>/.claude/worktrees/<ascii-slug>` 建专属 worktree（Claude Code 用 `EnterWorktree`，Antigravity CLI 用 `git worktree add <主 checkout>/.claude/worktrees/<slug> -b <branch> origin/main`）；续做复用原树。主 checkout 保持干净，主会话先入树再派子代理；树内用单条普通命令，git 写 `/usr/bin/git <args>`；进树记录一次绝对路径、HEAD 与初始差异归属。
3. **轻量任务跟踪**：用运行时原生待办或当前对话记录目标、边界、基线、步骤与验证证据；仅用户要求暂停/交接时用 pstack 原生 checkpoint。
4. **实现（子代理并行）**：
   - 开工前按类别查 `docs/PITFALLS.md`、报错按症状查。涉及参考 UI 时先实操目标控件，配色外观以 `packages/web/DESIGN.md` 为准、布局以 `docs/DESIGN-SYSTEM.md` 为准。
   - **主会话永远不写代码**：源码、测试、配置、脚本、迁移全部派子代理按文件边界并行（写明目标 `packages/<pkg>/AGENTS.md`）；仅「用户本轮明确要求主会话直接改」或「已同意的单行配置修正」例外。
   - 阶段固定为「先实现目标 → 完善实现 → 按规范交付」。单文件超限按领域边界重构；只在已有真实变化处放 Seam。共享校验在入口调用同一实现，不重复写。
5. **Review（风险分级）**：先过 `bun run ci:fast`，再交只读独立评审子代理并核对模块规则：
   - **轻量聚焦评审**：文档、纯测试、样式微调与单模块局部修复，且不涉及跨包契约、DB/迁移、安全、并发/状态机或大重构。
   - **深度独立终审**：涉及跨包契约、DB/迁移、鉴权安全、并发状态机、核心重构或大 diff，必须由高能力独立评审子代理终审；后续轮次只复核修复与新增影响。
6. **验证与交付**：按 §5 三档契约验证。提交、推送、PR 与合并仅在当次明确授权范围内执行（commit 不自动推导 push/PR）；未明确授权停在已验证的未提交差异。合并统一用 `gh pr merge <n> --squash`（不加 `--delete-branch`，防 main 被主 checkout 占用报错），合并后用 `gh pr view <n> --json state,mergeCommit` 确认 `MERGED`。可移植包必须导回核对正文（限额按正文 UTF-8 字节算）。受阻或未合并如实报告，不称交付完成。
7. **工作区收尾**：交付合并（或获准废弃）后默认清理本任务：停本任务后台服务与端口、确认 `git status --porcelain` 为空且无其他会话占用后退出回主 checkout 并 `git worktree remove`（仅 `node_modules` 挡住时 `--force`，保留分支），再在干净的 main 上执行 `git fetch origin && git merge --ff-only origin/main`。不顺手清扫其他任务或共享基础设施。

### 配置、启动与撤销

- **`.env` 单一来源**：主 checkout 根 `.env` 是默认来源（`bun --env-file=../../.env` 显式读取），用户最新明确决定优先于磁盘残留。启动只记四件事：代码根、commit、`.env` 路径、访问 URL；日志不输出明文密码。
- **登录态不动**：`platform_bootstrap` 只初始化一次管理员，`ADMIN_PASSWORD` 不覆盖已有账户；调试/验收不改用户登录态。
- **本地 web 走 portless**：`bun run dev` 或 `bun run --filter @agentport/web dev` 访问 portless 输出地址（api 固定 3000）；仅 `scripts/visual-shots.mjs`、E2E（`e2e.config.ts`）与显式 `PORTLESS=0` 例外。
- **撤销与恢复**：对照 `git status`/`git diff` 只撤自己改动，不用裸 `git stash`（跨 worktree 共享），需要时 `git stash push -u -m <tag>` 并记 SHA。会话重开指代不明先确认目标。

## 3. 任务跟踪与按需恢复

普通任务用运行时原生待办或当前对话跟踪；暂停/交接按 pstack 原生 checkpoint 留恢复信息，恢复时先核对工作树实际状态与用户最新决定。

## 4. 踩坑流程

开工前按任务类别查 `docs/PITFALLS.md`，报错按症状查；值得避免重复犯错的教训及时追加（固定「现象 → 原因 → 规避」），只写代码/文档里看不出来的东西。

## 5. 门禁策略（个人项目）

- **不加阻塞钩子**；无 GitHub CI（仅保留 `release.yml`），提交与合并不等远端 CI。
- **三档 AX 验证契约**（`scripts/ci.ts`）：
  - **Tier 0 · 防腐底线 `bun run ci:fast`**：全量静态/架构/类型/死代码/棘轮/设计令牌/DB 漂移/文档护栏（跳过 `build:web`、`openui:check`、`formal`、`e2e`）。**每次代码交付必跑**。
  - **Tier 1 · 日常默认验收 `bun run ci:changed`**：Tier 0 + 按 git diff 与依赖图裁剪受影响阶段。**日常功能与修复默认以此交付**。
  - **Tier 2 · 全量兜底 `bun run ci`**（支持 `--no-cache` / `CI_NO_CACHE=1` 绕过缓存强制全量活跑，另提供 `ci:e2e`、`ci:security`、`--json`、`--verbose`）：全仓护栏 + `build:web`、`openui:check` 与形式化检验（含 E2E 用 `bun run ci:e2e`）。用于公共底座改动、依赖升级、发版与巡检。
- **编排细节**：
  - DAG 并行直连二进制（sidecar 并发默认 `clamp(floor(cores/2), 4, 6)`，`CI_SIDECAR_CONCURRENCY` 可覆写）；`emit:dist`（`scripts/emit-backend-dist.ts` 经 `Bun.Transpiler` 1:1 发射全部 9 个后端包 JS 并以 `Bun.hash` 维护 `dist/.emit-manifest.json`）与 `bun check -b tsconfig.json` 解耦，5 路 `typecheck:*`（`backend` / `web` / `scripts` / `e2e` / `unit`）无上游阻塞并行（各子包 `exports.types` 直指 `./src/*.ts`），`test:unit`（`bun test packages`）依赖 `emit:dist`。
  - 内容寻址缓存 `.cache/ci/v2/` 覆盖 21 个阶段（`e2e`/`audit:high` 始终活跑；`--no-cache` / `CI_NO_CACHE=1` 绕过缓存读）。
  - E2E 隔离通过 `scripts/e2e-infra.ts` 基于迁移哈希模板库（`backend_test_tpl_*`）创建/删除随机隔离 PG 库并启停临时 Redis 容器；残留资源用 `bun run test:clean` 清理。
  - `scripts/verify-formal.ts` 配合 `formal/agent-run-lifecycle/AgentRunLifecycle.tla` 的等价 `VIEW`（`LifecycleView` / `FindingView`）跑 TLA+ 状态机检验并复用主仓 JAR。收紧基线用 `bun run ratchet:tighten`。

## 6. 依赖升级

- 版本唯一来源是根 `package.json`、`bun.lock` 与镜像配置；查过期用 `bun outdated --filter '*'`（Node.js 与 `@types/node` 锁 24.x，见 §7）。
- 升级后按改动面跑 `bun run ci`（UI 改动加 `bun run visual:shots`），结果记入 PR 或 `CHANGELOG.md`。

## 7. 规则与机械执行手段总表

按「先架构 → 再类型 → 再 Lint/CI → 再测试 → 最后文档」维护，每次纠偏补齐机械入口：

| 规则 / 错误类别 | 层级 | 唯一执行入口 |
|---|---|---|
| 10 包单向 DAG、零文件/模块/子域循环 | 架构 + CI | `scripts/check-project-contract.mjs`（`bun run lint:contract`） |
| Bun 原生 API 优先（`bun-native-apis`，禁 `node:child_process`/`node:http`/`node:https`/`createHash`）、`core` 禁读 `process.env`（`core-no-process-env`）、`core` 仅 `safe-fs`/`outputs`/`attachments` 调 `node:fs`（`core-fs-boundary`）、浏览器安全含传递导入（`core-browser-node`）、`sandbox` 禁 `Bun.serve`（`sandbox-no-bun-serve`）且 SDK 仅在 `runner.ts`（`sandbox-sdk-only-in-runner`） | 架构 + Lint + CI | `scripts/contract/rules-boundaries.ts`（`bun run lint:contract`） |
| API 内部单向分层、禁散落 `process.env` / 裸 `bodyLimit`、`Bun.serve` `idleTimeout: 0`、契约路径禁 `/api` 前缀、禁 `safeParse`、禁直接抛 `ORPCError`/`ZodError`、禁直写 Drizzle DML / `sql`、不引 SDK/不消费队列（`api-no-sdk-or-worker-queue`）、禁 `X-Idempotency-Key`（`api-no-x-idempotency-key`）、队列名取自 `@agentport/shared`（`queue-name-from-shared`）、日志走 `@agentport/core/logger` | 架构 + Lint + CI | `scripts/contract/rules-api.ts`（`bun run lint:contract`） |
| Worker 禁散落 `process.env`（`worker-no-process-env`）、单组合根、仅 `model-proxy` 调 `Bun.serve`（`worker-bun-serve-only-model-proxy`）、禁 `setInterval`/手写 single-flight、日志走 `@agentport/core/logger` | 架构 + Lint + CI | `scripts/contract/rules-worker.ts`（`bun run lint:contract`） |
| DB 层禁读 `process.env`（连接与 `max` 由 `createDb(url, { max })` 传入）、`schema` 汇总同步（`db-schema-index-sync`）、`typeid-js` 单点来源（`db-typeid-single-source`）、`LIKE`/`ILIKE` 转义、DB 枚举与 `CHECK` 派生自 shared | 架构 + Lint + CI | `scripts/contract/rules-db.ts`（`bun run lint:contract`） |
| UI 原语只用 `@ui-sdk/react` + shadcn/ui（禁 Radix/Base UI/@openuidev/react-ui）、`@ui-sdk/react` 子路径直连（`web-ui-sdk-subpath-only`）、禁硬编码 hex/颜色函数/`dark:`/`transition-all`/逐个传 `strokeWidth`、令牌作用域（`badge-accent`/`chart-runs`）、CSS `@layer ui-sdk` 顺序与 `prefers-reduced-motion`、统一 `storage.ts`、`useZodForm`（`web-use-zod-form`）、禁 `<form>` 嵌套（`web-no-nested-form`）、Zustand 传 selector（`web-zustand-selector-required`）、受保护扇形入口（`web-protected-create-fan`）、Markdown ID 前缀隔离（`web-markdown-clobber-prefix`） | 架构 + Lint + CI | `scripts/contract/rules-web.ts`（`bun run lint:contract`） |
| 多包共享依赖走 `workspaces.catalog`、`@ui-sdk/*` 单包精确 pin（`ui-sdk-exact-catalog-pin`）、禁装已退役/禁用依赖（`no-banned-dependencies`：`effect`/`@tanstack/react-table`/`ioredis`/`@radix-ui`/`@base-ui`/`@anthropic-ai/sdk`/`vitest`/`playwright`/`oxlint`/`oxlint-tsgolint` 等）、禁 npm/pnpm/yarn 锁文件与阻塞 hook（`no-other-lockfiles-or-hooks`）、单元测试仅允许 `packages/<pkg>/tests/**/*.test.{ts,tsx}` 且根 `tests/` 仅放 `*.e2e.ts`（`bun-unit-test-layout`，禁 `packages/*/test/`、`*.spec.*` 及 `src/`/`scripts/` 测试文件）、`skills-lock.json` ↔ `.agents/skills/` ↔ `.claude/skills/` 软链同步（`skills-lock-sync`）、Node 24.x 锁定、`trustedDependencies` 白名单、`Dockerfile` 与工作区同步、Compose `127.0.0.1` 绑定与 Redis `--requirepass`、Wren 严格只读（`wren-strict-readonly`：`strict_mode=True`/`fallback=False`/`read_only=True`） | 架构 + Lint + CI | `scripts/contract/rules-manifests.ts`（`bun run lint:contract`） |
| 焦点与边框单层契约（禁叠环、`outline-none`、slider 焦点态） | Lint + CI | `scripts/check-focus-contract.mjs`（`bun run lint:focus`） |
| Tailwind 令牌、未知类、内联样式与 `no-restyle` 棘轮 | Lint + CI | `packages/web/.oxlintrc.json`（`bun run lint:design`） |
| 每条 oRPC 过程声明 `access` 并统一鉴权 | 架构 + 运行时 | `packages/api/src/http/orpc.ts` + `packages/api/src/http/middleware.ts` |
| 单文件行数上限（src 800 / test 1500 + `file-lines.json` 棘轮 + 3000 硬顶）与抑制注释棘轮 | Lint + CI | `scripts/check-file-lines.mjs`、`scripts/check-ratchets.mjs`（`bun run ratchet:tighten`） |
| 零死代码 / 未使用导出与依赖（Knip） | Lint + CI | `knip.json`（`bun run lint:deadcode`） |
| 校验前 `dist` 含量哈希过期预检（覆盖全部 9 个后端包与 `dist/.emit-manifest.json`）、OpenUI spec 同步、DB Schema ↔ Migration 一致性 | CI | `scripts/check-dist-fresh.ts`、`scripts/check-openui.mjs`、`scripts/check-db-migrations.ts` |
| 单元测试类型检查（`typecheck:unit`）与运行（`test:unit`） | 类型 + 测试 + CI | `tsconfig.unit.json`、`bun test packages` |
| `CLAUDE.md` 软链唯一真源、根 `AGENTS.md` 模块表全覆盖、文档链接/锚点/`docs/`/`formal/` 行内路径校验、禁 `pnpm`/`npm`、`PITFALLS` 1:1 索引、`AGENTS.md` 字节上限、项目技能、`.agents/playbooks/*.md` 链接与包管理命令校验、`docs/README.md` 索引覆盖 | Lint + CI | `scripts/check-docs.mjs`（`bun run lint:docs`） |
| 禁显式 `any`、`eval`/`new Function`、`no-console`（`api`/`worker` 禁 `console.*`，`sandbox` 仅允许 `error`/`warn` 保护 stdout NDJSON）、零警告契约、格式与全仓类型检查 | 类型 + Lint + CI | `bunfig.toml` + `.oxlintrc.json`（`bun lint`） + `tsconfig*.json` + `bun check` |
| 并发/重放状态机不变量（Agent Run 生命周期、调度器 sync 单飞） | 形式化 + CI | `formal/agent-run-lifecycle/AgentRunLifecycle.tla`、`formal/scheduler-sync/SchedulerSync.tla`（`bun run verify:formal`） |
| 高危依赖安全审计（按需联网） | 安全 + CI | `bun run audit:high` / `bun run ci:security` |
