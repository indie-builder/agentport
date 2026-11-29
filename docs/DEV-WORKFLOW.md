# 研发流程规范

> 本文件是**执行流程**的唯一来源；`AGENTS.md` 只放指针和最高优先级约束。所有任务统一按本流程执行。
> 个人项目取向：**不加阻塞式门禁**（不装 pre-commit 跑 typecheck/test）。日常开发默认用 `bun run ci:changed` 验收，每次代码交付守住 `bun run ci:fast` 防腐底线，公共底座与发版前跑本地 `bun run ci`，提交和合并不等待 CI。

## 1. 文档体系（单一真相，不建副本）

「每个关切一个权威文件」，缺什么先看现有，不并排再造：

| 关切 | 权威文件 | 谁读 |
|---|---|---|
| 要建什么、为谁 | `PRODUCT.md` + `docs/PROJECT-BRIEF.md` + `docs/USER-STORIES.md` | 需求澄清时 |
| 技术栈、目录、数据流 | `docs/ARCHITECTURE.md` | 设计时 |
| 颜色、字体、圆角、组件外观（视觉权威） | `packages/web/DESIGN.md`（impeccable，token 见 `packages/web/src/styles.css`）；布局/交互/无障碍/信息表达工程规约见 `docs/DESIGN-SYSTEM.md` | 做 UI 时 |
| 编码规则与 AI 禁止事项 | 根 `AGENTS.md`（始终加载）+ `packages/<pkg>/AGENTS.md`（进入该包时按需加载，入口见根「模块规则」） | 每会话自动加载根；进入/编辑包文件前读对应模块规则 |
| 项目级待办 | `docs/REMAINING-TODOS.md` | 规划时 |
| 变更历史 | `CHANGELOG.md` | 追溯时 |
| 依赖与版本升级 | 根 `package.json` + `bun.lock` + 本文 §6「依赖升级」 | 升级依赖时 |
| **单个任务的跟踪** | 当前对话 + 运行时原生待办（暂停/交接时用原生 checkpoint） | 任务期间 |
| **跨任务踩坑汇总** | `docs/PITFALLS.md` | 开工前按任务类别查、报错时按症状查 |

> 参照的「6 文件法」（PRD/ARCHITECTURE/DESIGN/RULES/TASKS/PROGRESS）解决的是从零起项目的「无据可依」；本项目已有上述分层文档，**不再新建 6 个根文件，也不设强制任务文档**。单任务进度用运行时原生待办和当前对话跟踪；只有用户明确要求暂停、交接或长期任务时才按 pstack 原生机制留恢复信息。

> `docs/REMAINING-TODOS.md` 是**项目级待办的唯一来源**；单任务进度不写进该文件，也不另建固定任务目录。

## 2. 任务生命周期

1. **需求澄清（主 checkout，不隔离）**
   在项目根目录讨论：目标、边界、涉及文件、验收方式。此阶段不建 worktree、不改代码。
   **完成判据**：用户明确确认「按这个做」。

2. **建隔离环境**
   **每个独立新开发任务首次写入前建专属 worktree；续做同一未完成任务时复用原树与当前恢复上下文，不重新建树、不重置基线。** 任务按独立目标与验收划分，同一目标内的步骤与子任务共用该树，不各自建树。
   新建任务时先 `git fetch origin main`。worktree 位置固定为主 checkout 的 `.claude/worktrees/<任务 slug>`（绝对路径 `<主 checkout>/.claude/worktrees/<slug>`）；Claude Code 默认用 `EnterWorktree`，Antigravity CLI 用 `git worktree add <主 checkout>/.claude/worktrees/<slug> -b <branch> origin/main`（需额外子代理隔离时可用 `Workspace: "share"`），起点均为刚 fetch 的 `origin/main`（用 `EnterWorktree` 时同样核对其起点）。主 checkout 指仓库主目录本身，**不是当前任务 worktree**；新树不建在仓库同级，也不建在当前或其他任何已有**任务 worktree** 内部——现有旧位置属历史，不重构也不照抄。本地 main 不是最新，旧 worktree 也不是，二者都不作对齐依据。名字用 ASCII slug（如 `log-to-file`），工具不接受中文名。
   主 checkout 默认不改动、保持干净，任务产出只在 worktree。
   **主会话先进入目标任务树再派发代码执行**；子代理额外隔离（Claude Code `isolation: worktree` / Antigravity `Workspace: "share"`）不能替代这一步，且额外隔离树同样落在固定位置、禁止套娃。
   树内尽量用单条普通命令：不用 `eval`，不把 heredoc 或脚本并进复合命令；git 一律写 `/usr/bin/git <args>`。被拒绝时按 `docs/PITFALLS.md`「worktree 里两类命令会被拒绝」处理。
   进树后记录一次绝对路径、`git rev-parse HEAD` 与 `git status`：已有未提交差异原地写明归属（他人/未完成），不顺手提交、还原或覆盖。这是开工时的一次性记录，后续不反复查全局 status，也不为核对额外加流程；所有动手只在本 worktree 内，子代理保持并行。
   **完成判据**：主会话已位于目标 worktree（`<主 checkout>/.claude/worktrees/<slug>`）；新建时 HEAD 与声明的起点一致（默认刚 fetch 的 `origin/main`，偏离时已注明原因），续做时保留原基线与恢复上下文、HEAD 可包含本任务后续提交；初始差异归属已记入当前对话或原生待办，产出不落到主 checkout。

3. **轻量任务跟踪**
   用运行时原生待办工具维护目标、步骤、基线与验证结果；工具不可用时在当前对话维护简短清单。不建任务文档、不设文件门槛；范围或用户决定变化时直接更新清单并在对话中说明。
   **完成判据**：当前对话或原生待办能看出目标、变更边界、基线（起点 commit、初始未提交差异归属）、当前步骤与最新用户决定；没有为此新增任务文件。

4. **实现（子代理并行）**
   主会话和执行子代理开工前按任务类别查 `docs/PITFALLS.md` 相关条目、报错时按症状查，将与当前任务相关的规避方式落实到方案、操作和验证中；任务范围变化时重新核对相关条目。不能只在报错后查阅，或只追加记录而不使用。
   涉及参考 UI 时，实现前实际操作目标控件，确认区域、数据与状态并写进当前对话或原生待办；无法操作时标为缺口，不凭截图或记忆猜测。参考维度分开：配色与控件外观以 `packages/web/DESIGN.md`（impeccable，Claude Design System，参考 open-claude-ui，仅亮色；token 见 `packages/web/src/styles.css`）为准，布局、尺寸与结构以 `docs/DESIGN-SYSTEM.md` 当前规范为准（含用户批准的布局契约），OpenUI 桌面基准仅保留为历史参考；任一维度不扩到另一维度。
   按任务性质与模型分工派发；主会话只编排。派发时写明目标模块规则路径；跨包或改根目录 `scripts/`、`tests/`、`Dockerfile` 等共享文件时，先读所有相关 `packages/<pkg>/AGENTS.md`。子代理默认共享当前任务树，按文件边界并行，不各自建树。扫描或审计 ≥ 20 个文件时，优先写短脚本批量采集或用工作流分片，避免单个子代理串行 `read_file` 上百次拖垮耗时与上下文。所有产出只写进 worktree。
   工程纪律唯一来源是本文件：阶段固定为「先实现目标 → 完善实现 → 按规范交付」。第一阶段就要求正确且可验证，不把正确性推后；验证方式按改动范围选择，测试策略按根 `AGENTS.md`「测试」执行，不要求每次都必须新增测试。
   模块设计按 `codebase-design`：Interface 写清不变量、调用顺序、失败模式与配置，调用方不重复承担同一事实；模块按 leverage / locality 取舍深度；单文件硬上限 3000 行（`bun run lint:lines` 强制，按物理行计，覆盖受管 TS/TSX/JS/MJS/JSON，排除生成文件与 drizzle 迁移快照），超过上限时必须按领域/业务边界重构，可用 `codebase-design` / `domain-modeling`，不按行数机械均分；只在已有真实变化处放 Seam，不为单个 Adapter 预造抽象；调用方与测试经过同一 Seam，通过同一 Interface 验证行为。
   文件资源的路径语法、保留入口与文件/目录集合冲突在各独立入口调用同一共享校验判定，入口内不重复校验，表单、导入、导出复用同一规则；唯一性按实际目录命名空间比较（大小写规则见 `docs/ARCHITECTURE.md`），写入成功必须能整棵投影出对应文件。
   独立单元并行；单元内按「红 → 绿 → 整理 → 验证」走完再开下一个。共享同一可变状态或同一文件的改动保持单一写入者，只有真实依赖的步骤才串行并说明依赖。
   获准新增或维护行为测试时，先让它失败（确认失败原因符合预期），再做最小改动使其通过；测试不切实际时，具体记录不适用的理由与采用的验证方式，不得以「编译通过」宣称行为正确，也不造坏测试或机械重写已有实现来凑红绿。
   保持最小完整改动；第一性重构只在目标需要时发生，不能借它无限扩大范围。
   **主会话不写代码**：任何代码变更（源码、测试、配置、脚本、迁移）都派给 Subagent；主会话只读代码、定契约、派发、审查、跑验证与提交。用户本轮明确要求主会话直接改、或用户已同意的单行配置修正除外，并需在回复中说明。
   **完成判据**：契约固定、子代理产出在各自边界内、产出不落到主 checkout、主会话未亲自编辑代码文件。

5. **Review**
   每轮固定基线（commit/diff 范围）、文件清单和审查重点，按风险分级交给独立评审子代理；固定的是范围与重点，不是问题上限，独立评审仍可报清单外的新问题。评审同时检查改动是否遵循对应模块规则，规则放错层时先调整归属再改代码。新增发现或范围变化时先扩展基线与清单再继续，不压掉新问题；后续轮次只复核已修复项与新增影响，不重扫已通过部分。涉及合并时先核用户最新明确决定，不以 main 的提交顺序推断哪条有效。
   机械检查交给 `bun run ci:fast`（或按需单跑 `bun run lint:focus`、`bunx biome check`），审前先过，不把机器能判的格式与规则占进评审上下文。评审按风险分两级执行：
   - **轻量聚焦评审**：适用于低风险局部改动，包括文档、纯测试、样式微调与单模块局部修复，且不涉及跨包契约、DB schema 或迁移、鉴权与安全、并发或状态机、大范围重构。在 `bun run ci:fast` 与受影响测试全绿（或 `bun run ci:changed` 通过）后，交给只读轻量评审子代理聚焦 diff 与契约即可，不扫全仓。
   - **深度独立终审**：凡涉及跨包契约、DB schema 或迁移、鉴权与安全、并发或状态机、核心架构重构或大 diff 的高风险改动，必须保留独立高能力只读评审子代理终审，按固定 diff、契约与验证证据判断，必要时扩读关联代码；后续轮次只复核修复与新增影响。
   **官方集成或新 lint 规则审计**：默认对照官方文档或规则全集产出完整缺口清单（含零豁免、零 warning 方案与成本），不以保守豁免截断审计范围。
   实现完成后、提交 review 前，可选跑一次 `/simplify` 简化本任务 diff 的代码（去冗余、降复杂度、提复用）；只作用于本次改动，不扩到全库；超过 3000 行的文件按上一条重构，未超限不因体量或注释扩大重构。
   **完成判据**：对应风险等级的独立评审子代理明确给出通过结论，评审发现的问题已修复并复核；未返回结论的项不视为通过。

6. **验证与交付**
   按 **三档 AX 验证契约**（完整阶段定义见 §5）选择验收命令，不用单文件或局部通过冒充全套：
   - **Tier 0 · 防腐底线（`bun run ci:fast`，暖缓存 ~0.06s / 冷 ~1.9s）**：全量静态、架构、类型、死代码、棘轮、设计令牌、DB 漂移与文档护栏，**每次代码交付必跑**。
   - **Tier 1 · 日常默认验收（`bun run ci:changed`，约 0.1-4s）**：包含 Tier 0 全部护栏，并按改动包与依赖图运行受影响后端功能测试；**日常功能开发与缺陷修复默认以此验收交付，无需每次等待全量 `bun run ci`**。
   - **Tier 2 · 全量兜底（`bun run ci`，暖缓存 ~3.3s / 冷 ~11s，其中 `test` 约 3.2s，支持 `--no-cache` 绕过缓存，按需加 `--security` / `--e2e`）**：在改动公共底座（`shared`/`core`/`db`/`sandbox`、根构建或依赖配置）、依赖升级、发版前或定期巡检时运行，不阻塞常规单任务。
   同一任务内相关代码未再变化时，可复用该阶段已产生的真实证据；代码有变动、出现失败或新疑点则重跑对应范围。失败、跳过与证据覆盖范围如实报告。可移植产物（专家包、目录包）必须把成功产物真实导回并核对正文；正文大小限额按正文 UTF-8 字节计算，不以压缩后大小或解压库返回长度代替；ZIP 的 `max(original, compressed)` 安全统计另行保留。
   用户已批准的开发任务默认包括提交、推送、PR 与合并，无需逐步再问；只读分析或审查不因此授权代码或发布。用户明确限定只实现不提交、仅草稿 PR、暂停等更窄范围时，以该范围优先。
   合并统一用 `gh pr merge <n> --squash`，不加 `--delete-branch`：main 固定在主 checkout，gh 切回 main 删本地分支会报 worktree 占用，此时远端通常已合并。需要删远端分支时单独 `git push origin --delete <branch>`，且只在已获准删除分支时执行；默认按 §2-7 保留本地与远程分支。合并后用 `gh pr view <n> --json state,mergeCommit` 核对 `MERGED`，不把 `--delete-branch` 的本地报错当成合并失败。
   默认任务遇验证失败、评审未过、权限或工具阻塞，必须报告未完成及分支、未提交或未推送状态与下一步；WIP 本地 commit 不称交付。最终 PR 覆盖本任务全部成果且真实 `MERGED` 才报告「开发交付完成」；不为让任务显示完成而扩大范围或合入其他任务。工具确实需要确认时照实说明。
   把验证结果与剩余项留在当前对话或原生待办，只有用户明确要求保存时才写入指定路径；切回 main 时说明成果是否已合入。
   **完成判据**：对应档位验证通过、对应风险等级独立评审通过、记录已更新；默认开发任务的最终 PR 覆盖本任务全部成果且真实 `MERGED`。用户明确限定更窄范围时，只报告该范围的完成状态，不称「开发交付完成」。失败或受阻时报告具体状态与下一步，不满足默认开发交付完成判据。

7. **工作区收尾**
   开发交付后默认执行本任务的资源清理：清理本任务已交付的 worktree、退出回主 checkout、把主 checkout 的 main 更新到最新，不等待另一次「收尾工作区」口令；只处理本任务，不做全局清扫。清理前停掉本任务自己的后台子任务、服务与监听端口（用户明确要求继续运行或其他任务共享的服务不停，保留其依赖的 worktree、配置与数据），只清本任务自己的可重建临时产物；用户明确保留、共享基础设施、未交付成果与受保护数据不删。清理不改变本任务的合并状态与授权范围。

   **清理前核对**，满足下列条件才删：
   - 本分支改动已全部提交，且已合入 main；以 PR 的真实合并状态为准（squash 合并后本地祖先关系不再成立），不能只用 `git merge-base --is-ancestor` 判断。**或**用户已明确授权废弃本任务/分支，且已核对清理对象与独有成果（含 Git 忽略的有效文件）；纯调研未产生变更、从未建 PR 的也走此路径，不为清理补发 PR。
   - `git status --porcelain` 为空。
   - 没有其他会话正在使用该 worktree。

   满足后先退出目标 worktree（Claude Code 用 `ExitWorktree`，有改动就 keep 保留分支；Antigravity 直接退出子路径回到主 checkout），再执行 `git worktree remove`；本地与远程分支都保留，删树不丢代码。只有 `node_modules` 等可重建依赖挡住时用 `--force`；未提交、未合并且未获准废弃、或被占用时一律保留并报告，不删。

   确认无复用价值或已被替代的调研、候选与临时验证资料可直接清理，不自动生成归档、快照、备份或清理报告；用户明确保留或属于业务/受保护数据的不在此列，未经确认不清除。已授权废弃且仍有值得未来提取的已提交代码时，可移除其工作树，前提是本地或远程分支完整保存提交；报告尚未合入的内容与具体剩余价值，不把保留 ref 说成任务已交付或缺口已解决。无需为收尾提交未评审变更。
   回到主 checkout 后确认身处 main 且工作区干净，再 `git fetch origin` 与 `git merge --ff-only origin/main`。不在 main、有本地差异或不能快进时保留现状并报告原因，不 reset、不 stash。
   当前会话无法退出或树被占用时，如实报告任务实际交付或废弃状态与「工作区未收尾」、具体路径与解除方式，不假称全部完成，也不为收尾危险关闭当前会话自身或强制解锁强删。
   **完成判据**：应停的服务、后台进程与监听端口已停止，获准保留项及原因明确；报告每个 worktree 删除或保留的原因、主 checkout 的绝对路径，以及 main 更新到的 commit 或未更新原因。

### 配置与启动

`.env` 不受 Git 管理。`.worktreeinclude` 只在建树时复制一次，来源可能是发起建树的那棵树，**复制结果不等于最新配置**。按以下单一规则：

- **默认来源是主 checkout 的 `.env`（绝对路径）**：api/worker 的 `dev`、worker 的 `maintenance` 与 db 的 `migrate` 显式读取工作树内的 `../../.env`（`bun --env-file=../../.env`）；api `start` 与 db `dev` 不加载 env，web 的 Vite 只读包内 `.env*` 且当前没有 env 用法，因此仓库根 `.env` 是唯一实际入口。`cp` 或显式注入都取自该来源；`.env.local` 只有出现真实加载需要时才另议，不作为第二优先级预先引入。主 checkout 的 `.env` 本身也可能是旧残留。
- **用户最新明确决定优先于磁盘残留**：冲突时以用户最近一次明确说的为准，不以某份 `.env` 的内容反推决定；不能把「来自 main 的 `.env`」等同于用户决定。
- **启动前核对改动过的关键项**（如 `ADMIN_USER`/`ADMIN_PASSWORD`/`ALLOW_WEAK_ADMIN_PASSWORD`、`CORS_ORIGINS`、镜像变量）；日志、回复与恢复信息不输出明文密码。
- **服务可共用，登录态不能动**：各树代码/配置可以不同，但共用同一数据库。启动初始化只在 `platform_bootstrap` marker 不存在时执行一次：创建随机技术 ID、业务 ID 为 `bootstrap-admin` 的管理员；`ADMIN_PASSWORD` 不是账号实时密码，不会覆盖已有账户。调试、测试、样式验收不得改掉用户正在用的登录，需要时用独立库或显式临时配置，结束后不留在默认路径。
- **运行源**：旧 worktree 或遗留镜像不是默认运行源。已合并的验收跑最新 `origin/main`；未合并功能只能显式在该功能树预览，并在结果里标注代码根目录与分支。
- **每次启动只记四件事**：代码根目录、commit、配置路径（`.env` 绝对路径）、访问 URL；不为此新增 preflight 脚本、框架或门禁（§5）。
- 权限不允许修改主配置时，明确说明「未同步」，不声称已修好，也不反复请求批准；任务内可用用户已确认的临时配置恢复服务。
- **本地 web 启动只走 portless**：整栈用 `bun run dev`，只前端用 `bun run --filter @agentport/web dev`；访问地址取 portless 输出（`https://<name>.localhost`，worktree 下为 `<branch>.<name>.localhost`），不用 `vite --port <n>` 或写死 5173，api 仍固定 3000。仅三类刻意例外：`scripts/visual-shots.mjs`（visual-check 隔离验收栈，固定 3000/5173）、E2E（`e2e.config.ts` 用 `localhost:5173`，CI 非 TTY 起不了 portless 代理）、显式 `PORTLESS=0` 的持久数据集栈。除此之外不得绕过 portless。

### 撤销与恢复

- 撤销前先按本轮上下文确认改动归属，并对照实际 `git status` / `git diff` 判断；不依赖旧任务文档。
- 混合文件只撤自己的 patch；只有确认整文件没有其他修改时才 `git restore` 整文件。
- 不使用共享的裸 `git stash`（多个 worktree 共用栈）；需要暂存时用带唯一标签的 `git stash push -u -m`，并记录 SHA 后以 `apply` 恢复。

### 会话恢复（clear/重开）

指代不明（「继续」「按刚才的撤销」）时先确认目标，不靠翻历史猜测要撤销什么；确认期间继续做不依赖该答案的工作。有原生 checkpoint 时先读它，再核对工作树实际状态与用户最新决定。

## 3. 任务跟踪与按需恢复

- 普通任务的跟踪只放运行时原生待办或当前对话：目标、方案、基线（起点 commit、初始未提交差异归属）、允许改动的边界、当前步骤、验证证据与剩余项。不强制写文件，也不要求固定模板或目录。
- 用户的最新明确决定以当前会话为准；撤销、复用与恢复同时核对实际 `git status` / `git diff` / HEAD，不依赖历史任务文档。
- 只有用户明确要求暂停、交接或长期任务时，才按 pstack 原生机制（如 `pause-safely` 及原生 checkpoint/resume）留下必要恢复信息；恢复时先核对工作树实际状态与最新决定。

## 4. 踩坑流程

- 开工前按任务类别查相关条目，遇到报错时按症状查。
- 遇到值得留存、能避免重复犯错的教训，及时在 `docs/PITFALLS.md` 追加；不限类别，运行、实现、沟通、测试只是例子。
- 只写代码和文档里看不出来的东西。

## 5. 门禁策略（个人项目）

- **不加 blocking 钩子**：不装 pre-commit 跑 typecheck/build/test。
- **三档 AX 验证契约**：
  - **Tier 0 · 防腐底线（`bun run ci:fast`，暖缓存 ~0.06s / 冷 ~1.9s）**：全量静态、架构、类型、死代码、棘轮、设计令牌、DB 漂移与文档护栏（`--fast` 跳过 `build:web`、`openui:check`、`formal`、`test`、`e2e`）。**每次代码交付必跑**。
  - **Tier 1 · 日常默认验收（`bun run ci:changed`，约 0.1-4s）**：包含 Tier 0 全部护栏，并按 git diff 与包依赖图裁剪受影响阶段，按受影响包运行后端功能测试分片。**日常功能开发与缺陷修复默认以此验收交付，无需每次等待全量 `bun run ci`**。
  - **Tier 2 · 全量兜底（`bun run ci`，暖缓存 ~3.3s / 冷 ~11s，其中 `test` 约 3.2s，支持 `--no-cache` 绕过缓存，按需加 `--security` / `--e2e`）**：全仓护栏与全量功能测试（7 个后端功能测试文件、42 个用例）。在改动公共底座（`shared`/`core`/`db`/`sandbox`、根构建或依赖配置）、依赖升级、发版前或定期巡检时运行，不阻塞常规单任务。
- **本地 CI 编排机制（`scripts/ci.ts`）**：
  - **DAG 并行、直连执行与自适应并发**：先并行跑各项 `lint:*`（含 `lint:biome`、`lint:focus`、`lint:design`、`lint:contract`、`lint:docs` 文档链接/路径/索引与 `AGENTS.md` 字节上限校验、`lint:deadcode`、`lint:ratchet`、`lint:lines`）、`formal` 与后端 `typecheck:backend`（`tsc -b tsconfig.json` 检查并增量构建后端 7 包 `dist`）。`typecheck:backend` 通过后并行跑 `typecheck:web`（`tsc -b packages/web`，启用 web 增量 `tsbuildinfo`）、`typecheck:scripts`、`typecheck:e2e`、`typecheck:tests`（后三者启用独立 `.cache/tsc/*.tsbuildinfo` 增量检查）、`lint:db`（离线校验 Drizzle schema 与迁移文件一致性，在 `--fast` 下同样保留）、web 构建（`vite build`）、`openui:check`（同轮 `test` 已覆盖 `core` 测试时自动附带 `--no-tests` 去重，单独执行 `bun run openui:check` 时运行 `packages/core/test/workspace-and-security.test.ts`）与 `test:sharded`；上述已启用上游检查（含 `typecheck:web`）全部通过后才运行 `e2e`（`e2e:suite`，仅在开启 `--e2e` 时调度）。各阶段优先直连脚本与本地二进制（消除重复 `bun run` 壳进程），sidecar 阶段按自适应优先级信号量（默认 `clamp(floor(cores / 2), 4, 6)`，可用 `CI_SIDECAR_CONCURRENCY` 覆盖）限流。
  - **内容寻址阶段缓存（`scripts/ci-cache.ts`）**：落盘于 `.cache/ci/v1/`，覆盖 17 个确定性 `lint:*` / `typecheck:*` / `formal` / `openui:check` / `build:web` 阶段，并校验后端与 web `dist` 产物完整性；`test`、`e2e`、`audit:high` 始终活跑；`--no-cache` 或 `CI_NO_CACHE=1` 强制绕过缓存读取并全量重跑。
  - **`--changed [base]` 路由与后端分片（`scripts/ci-planner.ts`、`scripts/test-backend-sharded.ts`）**：按细粒度根配置路由与包依赖图识别改动影响面（而非根配置一变就强制全量），并按受影响包裁剪后端测试集合。`test:sharded` 将纯本地单测（`core`/`sandbox`/`shared`）零容器直跑，集成测试全轮共享 1 个独享临时 Redis 容器（按库号隔离）并并行创建隔离 PG 库（已移除 #876 删测后失效的 Docker/backup 分片过滤）；worktree 缺少本地 `tmp/ci-test-timings.json` 时回落读取主 checkout 计时文件做 LPT 分片，独立直跑前经 `scripts/check-dist-fresh.ts` 做毫秒级 `dist` 过期预检（`--auto-build` 时增量补齐后端产物）。
  - **Formal 验证（`scripts/verify-formal.ts`）**：`AgentRunLifecycle` 启用 `Workers` 对称约简并隔离各 TLC 进程 `java.io.tmpdir`。
  - **其他选项**：支持 `bun run ci:e2e`（`--e2e`，追加 `e2e:suite`）、`bun run ci:security`（`--security`，在默认离线 CI 之外显式追加 `audit:high` 高危依赖安全审计），以及 `--json` / `--verbose`。不使用 GitHub CI（`ci.yml` 已删除），push 与 PR 不触发远端检查；发布工作流 `release.yml` 独立保留。
- **合并不等待 CI**：用户要求提交或合并时直接执行，不自动开启 PR 监控、冷却等待或远端检查门禁。只有用户明确要求时才监控 CI。
- **局部与专项检查按三档契约执行**：日常功能开发与缺陷修复默认跑 `bun run ci:changed`，每次代码交付守住 `bun run ci:fast`，公共底座、依赖升级、发版与定期巡检跑 `bun run ci`；保留独立测试、类型检查与构建命令用于局部快速反馈。`lint:docs`、`lint:focus`、`lint:design`、`lint:contract`（规则实现在 `scripts/contract/`，支持 `-- --list-rules` 与 `-- --rule <id>` 过滤单条规则）、`lint:db`、`lint:lines`、`lint:deadcode`、`lint:ratchet`、`bun run lint`、`bun run audit:high`、`openui:check` 这类秒级或按需脚本可在开发或 review 阶段按需单跑；收紧行数或抑制注释基线用 `bun run ratchet:tighten`。
- **判断类标准按 §2-5 分级评审**：低风险局部改动在 `bun run ci:fast` 与受影响测试全绿后交轻量聚焦评审子代理；跨包契约、DB schema 或迁移、鉴权与安全、并发或状态机、核心架构重构或大 diff 交独立高能力只读评审子代理终审；规则不写进常驻上下文。

## 6. 依赖升级

- 版本唯一来源是根 `package.json`、`bun.lock` 与镜像配置，文档不复制当前版本号。
- 查过期用 `bun outdated --filter '*'`。
- Node.js 与 `@types/node` 永久锁定 24.x，查过期与升级时忽略 26+。
- 升级后按改动面跑 typecheck/build/相关测试，UI 改动加视觉验收；结果写进 PR 或 `CHANGELOG.md`。

## 7. 规则与机械执行手段总表

按「先架构、再类型、再 Lint/CI、再测试、最后文档」维护下表；每次纠偏后补齐机械执行入口，已由结构彻底消除的规则可精简散文。

| 规则 / 错误类别 | 执行层级 | 唯一执行入口 |
|---|---|---|
| UI 原语只用 `@ui-sdk/react` + shadcn/ui，禁 `@radix-ui` / `@base-ui` | 架构 + Lint + CI | `packages/web/src/components/ui/` + `scripts/check-project-contract.mjs` → `scripts/contract/`（`bun run lint:contract`） |
| 禁硬编码 hex、禁 `dark:` 变体类、禁逐个传 `strokeWidth`/`size`、禁直接拼接 `buttonVariants` | 架构 + Lint + CI | `packages/web/src/styles.css`、`packages/web/src/App.tsx`、`packages/web/src/components/ui/button.tsx` + `scripts/check-project-contract.mjs` → `scripts/contract/`（`bun run lint:contract`） |
| 前端本地存储走统一封装，禁直接访问 `localStorage` | 架构 + Lint + CI | `packages/web/src/lib/storage.ts` + `scripts/check-project-contract.mjs` → `scripts/contract/`（`bun run lint:contract`） |
| 焦点与边框单层契约（禁叠环、`outline-none`、slider 焦点态） | Lint + CI | `scripts/check-focus-contract.mjs`（`bun run lint:focus`） |
| Tailwind 设计令牌、类名有效性、内联样式与组件样式契约（禁原始调色板与黑白字面色、未知类、非布局任意值、非 CSS 变量内联样式与 `<style>`、`no-restyle` 严格错误门禁） | Lint + CI | `packages/web/.oxlintrc.json`（`bun run lint:design`，已接入 `scripts/ci.ts`） |
| 8 包跨包分层边界（`shared` / `contract` / `core` / `db` / `api` / `worker` / `web` / `sandbox` 单向依赖与纯子路径白名单） | 架构 + Lint + CI | `package.json`、`packages/*/package.json` + `scripts/check-project-contract.mjs` → `scripts/contract/`（`bun run lint:contract`） |
| 文件级、API 模块级与 Worker 子域级循环依赖禁止 | 架构 + Lint + CI | `packages/api/src/modules/`、`packages/worker/src/` + `scripts/check-project-contract.mjs` → `scripts/contract/`（`bun run lint:contract`） |
| API 内部单向分层（`http`/`lib`/`queue` 不反向依赖 `modules/*`、禁跨模块 `router` 导入、禁散落 `process.env` 与裸 `bodyLimit`） | 架构 + Lint + CI | `packages/api/src/config.ts`、`packages/api/src/http/body-limit.ts` + `scripts/check-project-contract.mjs` → `scripts/contract/`（`bun run lint:contract`） |
| DB 层禁读 `process.env`（连接与池上限由调用方经 `createDb(url, { max })` 传入） | 架构 + Lint + CI | `packages/db/src/client.ts`、`packages/shared/src/config.ts` + `scripts/check-project-contract.mjs` → `scripts/contract/`（`bun run lint:contract`） |
| Worker 单组合根（`createDb` 与 `DockerSandboxProvider` 收口于主入口，独立 CLI 脚本除外） | 架构 + Lint + CI | `packages/worker/src/index.ts` + `scripts/check-project-contract.mjs` → `scripts/contract/`（`bun run lint:contract`） |
| 多包共享第三方依赖强制走 `workspaces.catalog` 单一版本源 | 架构 + Lint + CI | `package.json` + `scripts/check-project-contract.mjs` → `scripts/contract/`（`bun run lint:contract`） |
| 请求校验只在 oRPC 契约完成，handler/router 禁 `safeParse` | 架构 + Lint + CI | `packages/api/src/http/orpc.ts` + `scripts/check-project-contract.mjs` → `scripts/contract/`（`bun run lint:contract`） |
| API 业务模块禁直接抛 `new ORPCError()` / `new z.ZodError()`，统一走 `AppError` / `fail()` 与 `http/orpc.ts` 错误管道（`api-no-orpc-zod-throw`） | 架构 + Lint + CI | `packages/api/src/http/orpc.ts`、`packages/core/src/errors.ts` + `scripts/check-project-contract.mjs` → `scripts/contract/`（`bun run lint:contract`） |
| API 层禁直接 Drizzle 表 DML（`.insert`/`.update`/`.delete`）及 `sql` 模板写操作，收口至 `packages/db/src/repo/`（`api-no-raw-dml`） | 架构 + Lint + CI | `packages/db/src/repo/` + `scripts/check-project-contract.mjs` → `scripts/contract/`（`bun run lint:contract`） |
| 每条 oRPC 过程必须声明 `access` 元数据并经统一鉴权 | 架构 + 运行时 | `packages/api/src/http/orpc.ts`（`traverseContractProcedures`）+ `packages/api/src/http/middleware.ts`（`enforceAccess`） |
| DB `LIKE`/`ILIKE` 必须转义通配符 | 架构 + Lint + CI | `packages/db/src/repo/like.ts` + `scripts/check-project-contract.mjs` → `scripts/contract/`（`bun run lint:contract`） |
| DB 枚举列与 `CHECK` 约束从 `@agentport/shared` schema `.options` 派生 | 架构 + 类型 + Lint + CI | `packages/db/src/schema/` + `scripts/check-project-contract.mjs` → `scripts/contract/`（`bun run lint:contract`） |
| 业务日志统一走 `@agentport/core/logger`，禁直接值导入 `pino` | 架构 + Lint + CI | `packages/core/src/logger.ts` + `scripts/check-project-contract.mjs` → `scripts/contract/`（`bun run lint:contract`） |
| 单文件物理行数上限（源码 800 / 测试 1500 默认上限 + `file-lines.json` 单向棘轮 + 3000 行硬顶） | Lint + CI | `scripts/check-file-lines.mjs`（`bun run lint:lines`，收紧用 `bun run ratchet:tighten`，已接入 `scripts/ci.ts`） |
| 零死代码 / 未使用导出 / 未使用依赖（Knip 门禁） | Lint + CI | `knip.json`（`bun run lint:deadcode`，已接入 `scripts/ci.ts`） |
| 抑制注释理由校验与单向棘轮（`suppressions.json` 基线） | Lint + CI | `bun run lint:ratchet`（收紧用 `bun run ratchet:tighten`，已接入 `scripts/ci.ts`） |
| 测试前 workspace `dist` 过期毫秒级预检 | CI + 测试入口 | `scripts/check-dist-fresh.ts` + `scripts/test-backend.ts` / `scripts/test-backend-sharded.ts` |
| OpenUI 生成物 `openui.spec.json` 与组件库保持同步 | CI | `scripts/check-openui.mjs`（`bun run openui:check`，已接入 `scripts/ci.ts`） |
| 核心文档链接/锚点/行内路径有效、禁 `pnpm`/`npm` 命令、`PITFALLS` 索引一致、`AGENTS.md`（≤ 16 KB）与 `packages/*/AGENTS.md`（≤ 12 KB）字节上限校验 | Lint + CI | `scripts/check-docs.mjs`（`bun run lint:docs`，已接入 `scripts/ci.ts`） |
| 禁止显式 `any`、生产代码零警告契约（禁非空断言与缺失 hook 依赖等）、格式与 import 排序、全仓类型检查 | 类型 + Lint + CI | `biome.json`（`bun run lint`）+ `tsconfig.json` / `tsconfig.base.json` / `tsconfig.scripts.json` / `tsconfig.e2e.json` / `tsconfig.tests.json`（`bun run typecheck` 等）+ `scripts/ci.ts`（`bun run ci` / `ci:fast` / `ci:changed`） |
| 并发/重放状态机不变量（Agent Run 生命周期、调度器 sync 单飞） | 形式化模型 + CI | `formal/agent-run-lifecycle/AgentRunLifecycle.tla`、`formal/scheduler-sync/SchedulerSync.tla`（`bun run verify:formal`，已接入 `scripts/ci.ts`） |
| Node.js 与 `@types/node` 永久锁定 24.x（`node-version-lock`） | 架构 + Lint + CI | `package.json`、`Dockerfile` + `scripts/check-project-contract.mjs` → `scripts/contract/`（`bun run lint:contract`） |
| `Dockerfile` 与工作区 `package.json` / manifest 复制列表同步（`dockerfile-workspace-sync`） | 架构 + Lint + CI | `Dockerfile`、`package.json`、`packages/*/package.json` + `scripts/contract/rules-manifests.ts`（`bun run lint:contract`） |
| DB Schema ↔ Migration 一致性校验（防止只改 schema 漏跑 `db:generate`） | 架构 + Lint + CI | `packages/db/src/schema/`、`packages/db/migrations/` + `scripts/check-db-migrations.ts`（`bun run lint:db`，已接入 `scripts/ci.ts`） |
| 依赖高危安全漏洞按需审计（离线 CI 默认不联网，显式 `--security` 触发） | 安全 + CI | `package.json`、`bun.lock` + `bun run audit:high` / `bun run ci --security`（`bun run ci:security`） |
