# 踩坑记录

> 跨任务反复出现的教训汇总，开工前按类别查、报错按症状查。每条固定「现象 / 原因 / 规避」，只记代码与文档里看不出的坑。

| 症状或任务类别 | 相关条目（`##` 节名） |
|---|---|
| UI、视觉与 ui-sdk | UI：全站减重压平共享卡片深度；UI：对齐间距与性能不量真实渲染；UI：ui-sdk `inert` / `hidden="until-found"` / `@layer` 与隐藏字段；UI：ui-sdk `resizable`、`aria-disabled`、`createReorder` 与虚拟焦点；UI：表单 `reset`、`useBlocker` 卸载与 CodeMirror 无障碍名；UI：`buttonVariants` 拼接、`streamdown` id 前缀与视觉验收；UI：消息延迟布局与路由 `document.title` |
| worktree、流程与构建 | 流程：worktree 起点、`.env` 残留与不要把资料写进 `.claude/worktrees/`；流程：shell 守卫、未加引号 glob 与 `gh pr merge --delete-branch`；构建：并行 `tsc -b`、陈旧 `dist`、LSP 陈旧诊断与根目录 `bun -e`；技能：`skills update` 报告最新不等于本地与上游一致 |
| 数据库与迁移 | 数据库：迁移账本漂移、重命名列与新增枚举 CHECK；数据库：Drizzle `sql` 数组、子查询列限定与 `DESC NULLS LAST` 索引；数据库：复合外键、partial index `$1` 与 `ON DELETE RESTRICT`；数据库：事务内预读漏并发新增与先删父专家外键冲突 |
| 沙盒、镜像与运行 | 沙盒：陈旧镜像、缺少真 bash 与恢复旧镜像 ID；运行：模型网关 loopback 改写、Bun 空闲超时与 Node 子进程 `close`；运行：环境变量 `RATE_LIMIT_DISABLED`、本地 CA 与运行环境基座冻结；运行：默认助手、渲染回退 live 表与追加指令 `delivered_at` |
| 并发、队列与 Redis | Redis：共享实例切库清库、主动 `close` 与写入窗口丢流头；并发：入队 503 迟到投递、幂等重放 `jobId` 与行锁竞争；并发：SSE `subscribeRun` 定时器、频道游标与 `markRead` 回退 |
| 安全、Wren 与知识库 | 安全：记忆挂载权限、`PreToolUse` 路径与原生 MCP 边界；安全：SSRF fake-IP、分享 fragment 锚点与内容策略正则；Wren：`read_only=False` 物理表绕过 RLAC/CLAC；知识库：COW 清理、Wiki 排序、ZIP 归档与 Docling/ASR 解析 |
| 记忆、OpenUI 与测试 | 记忆：`UserPromptSubmit` 10k 上限与 `MEMORY.md` 200 行/25KB；OpenUI：补丁合并丢不可达节点与 JSON Schema 反编译失真；测试：隔离库/Redis 守则、跨文件共享身份与 ESM/CJS 互操作 |

完整条目可用 `grep -n '^## ' docs/PITFALLS.md` 查看。

## UI：全站减重压平共享卡片深度

- **现象 / 原因**：统一减轻平面外观时误把业务卡片常驻投影与 hover 压平，或按「整卡可点」裁剪共享 hover。
- **规避**：中性工作面下业务卡统一按 `packages/web/DESIGN.md` 保留 `--shadow-panel` 与三态 hover（`static`/`shadow`/`lift`），`lift` 仅限整卡可点卡片；修改共享卡片后全量扫描调用方。

## UI：对齐间距与性能不量真实渲染

- **现象 / 原因**：仅凭 Tailwind 类名或截图宣称对齐/性能达标，实屏出现坐标偏差、横向溢出或帧率回退。
- **规避**：几何、溢出、单 `h1` 与焦点以真实浏览器 `getBoundingClientRect()` / 计算样式 / AX 树及 `bun run visual:shots --full` 长图为唯一判据。

## UI：ui-sdk `inert` / `hidden="until-found"` / `@layer` 与隐藏字段

- **现象 / 原因**：① ui-sdk beta.8+ 退场保留 owner 写的 `inert`，render 中按 `state.open` 写 `inert` 会导致重开仍不可聚焦；② 作者样式覆写 `content-visibility` 会破坏 `hidden="until-found"`；③ `@layer ui-sdk` 声明顺序决定覆盖优先级；④ Combobox/Select 渲染隐藏 `<textarea data-slot="combobox-form-input">`。
- **规避**：勿在 `motion-collapsible` 手写 `inert`（交给 `hidden="until-found"`）；`@layer ui-sdk` 置于 Tailwind 前；定位输入框用可访问名称而非裸 `querySelector('textarea')`。

## UI：ui-sdk `resizable`、`aria-disabled`、`createReorder` 与虚拟焦点

- **现象 / 原因**：`resizable` 数字为百分比、像素须写 `"240px"` 且不可由无布局测量反推状态；ui-sdk 禁用用 `aria-disabled` 按钮仍可聚焦；`createReorder` 的 Escape 会与弹层关闭冲突；`createListbox` 虚拟焦点须留在共享 textarea。
- **规避**：程序化收起不写宽度缓存；提及列表 textarea 保持 `textbox` + `aria-activedescendant`；拖拽中先消费 Escape 取消拖动不关弹层。

## UI：表单 `reset`、`useBlocker` 卸载与 CodeMirror 无障碍名

- **现象 / 原因**：RHF `defaultValues`/`reset` 漏键会把 `undefined` 受控字段判为脏；子组件卸载不自动结算外层 pending/blocker；CodeMirror 外层 `id` 不等于编辑区可访问名称。
- **规避**：`defaultValues`/`reset` 包含全部受控键；由拥有生命周期的父层用 `mutateAsync` + `finally` 结算 pending 与 `useFormBlocker`；`exactOptionalPropertyTypes` 可选属性在调用方条件展开。

## UI：`buttonVariants` 拼接、`streamdown` id 前缀与视觉验收

- **现象 / 原因**：直接字符串拼接 `buttonVariants()` 会丢 Tailwind 冲突合并；`streamdown` 2.8+ 默认给锚点加 `user-content-` 前缀破坏脚注回链；`visual-shots` 最小种子无频道消息，且登录未就绪会截成登录页。
- **规避**：`buttonVariants` 必经 `cn()`；静态正文 sanitize 显式 `clobberPrefix: ''`；`recharts` `strokeWidth` 非图标违例；截图后必核对真实页面非登录页。

## UI：消息延迟布局与路由 `document.title`

- **现象 / 原因**：消息内图片/代码块晚渲染会拉偏历史分页滚动锚点；仅按静态路由模板设 `document.title` 会漏掉详情实体名；会话绑定 ID 回填触发依赖变更会提前关闭 SSE。
- **规避**：URL 为筛选/tab 唯一真源；详情路由按数据更新标题；SSE 订阅依赖稳定键避免中途重连。

## 流程：worktree 起点、`.env` 残留与不要把资料写进 `.claude/worktrees/`

- **现象 / 原因**：本地 `main` 常落后于 `origin/main`；`.worktreeinclude` 拷贝的 `.env` 可能是旧残留；多个 worktree 同跑 compose 会抢端口与卷；任务资料落进 `.claude/worktrees/` 会污染工作树。
- **规避**：建树前先 `git fetch origin main` 并以 `origin/main` 为起点（ASCII slug）；以主 checkout 根 `.env` 和用户最新明确决定为准；验证隔离栈用独立随机库与端口。

## 流程：shell 守卫、未加引号 glob 与 `gh pr merge --delete-branch`

- **现象 / 原因**：zsh 中未加引号的 `*.ts` 无匹配会整条命令报错；worktree 守卫拒绝复杂复合命令与密钥拼接；主 checkout 占用 `main` 时 `gh pr merge --delete-branch` 本地删分支必报错。
- **规避**：glob 一律加引号；树内用单条普通命令、git 写 `/usr/bin/git`；合并用 `gh pr merge <n> --squash`（不加 `--delete-branch`）并用 `gh pr view` 确认 `MERGED`。

## 构建：并行 `tsc -b`、陈旧 `dist`、LSP 陈旧诊断与根目录 `bun -e`

- **现象 / 原因**：并行对多包跑 `tsc -b` 会竞争共享 `tsbuildinfo`；workspace 导出指向 `dist`，只改源码不重跑 `tsc -b` 时测试/容器仍跑旧代码；TS 7 原生实现下编辑器 LSP 诊断易陈旧；根 `node_modules` 无 `react`。
- **规避**：用根 `bun run typecheck` / `bun run build`（单一 DAG）；以 `bun run typecheck` 替代 LSP 诊断；前端探测用 `bun --cwd packages/web -e`。

## 技能：`skills update` 报告最新不等于本地与上游一致

- **现象 / 原因**：CLI 只对比 `skills-lock.json` hash，不检测本地目录文件漂移或丢失适配。
- **规避**：更新/重装后按 `docs/SKILLS.md` 逐项核对目录、补回 `Project convention`，并实测 `bunx --bun shadcn@latest info --json -c packages/web`。

## 数据库：迁移账本漂移、重命名列与新增枚举 CHECK

- **现象 / 原因**：手改 `__drizzle_migrations` 账本或删改已应用迁移会导致登录/查询 500；`drizzle-kit` 对新枚举值未更新 `CHECK` 或重命名列误选 drop+add 会丢数据。
- **规避**：改 schema 后走 `bun run db:generate` 并核对 SQL + `bun run lint:db`；枚举 `CHECK` 从 `@agentport/shared` `.options` 派生；旧库漂移需用户确认重建，不手改账本。

## 数据库：Drizzle `sql` 数组、子查询列限定与 `DESC NULLS LAST` 索引

- **现象 / 原因**：`sql` 模板内 JS 数组展开为多占位符非 PG 数组；单表 `SELECT` 子查询可能丢外层表限定名；PG 默认 `ORDER BY col DESC` 为 `NULLS FIRST`，与 `DESC NULLS LAST` 索引不匹配。
- **规避**：显式 `ARRAY[...]` 或 `inArray`；跨表/子查询显式限定别名；排序索引显式匹配实际 `NULLS FIRST/LAST` 方向。

## 数据库：复合外键、partial index `$1` 与 `ON DELETE RESTRICT`

- **现象 / 原因**：PG 复合外键只能引用 `UNIQUE` 约束不能引用 `uniqueIndex`；Drizzle partial index 用 `eq(col, val)` 会被序列化成非法 `$1`；`ON DELETE RESTRICT` 抛 PG 码 `23001` 而非 `23503`。
- **规避**：复合外键目标建 `unique()` 约束；partial index 谓词用字面量 `sql\`...\``；外键冲突判断同时覆 `23503`/`23001`；partial unique index 只保「至多一个」不保「恰好一个」。

## 数据库：事务内预读漏并发新增与先删父专家外键冲突

- **现象 / 原因**：`READ COMMITTED` 下先查集合再写会漏并发新行；清理测试数据时先删父专家触发 `agents_parent_id_agents_id_fk`。
- **规避**：并发互斥用条件更新/CAS、`FOR UPDATE` 或 `REPEATABLE READ`；清理先解绑/删子专家再删父专家。

## 沙盒：陈旧镜像、缺少真 bash 与恢复旧镜像 ID

- **现象 / 原因**：`sandboxTaskSchema` 为 strict，陈旧 `agentport/sandbox:dev` 会拒绝新字段；busybox `sh` 不满足 Claude CLI Bash 工具需求；旧镜像缺 `bun` 无法运行当前 `session-supervisor`。
- **规避**：涉及沙盒协议改动必从仓库根重建 `docker build --target sandbox -t agentport/sandbox:dev .` 并核对 `bun`/`bash`/`session-supervisor`；目录权限 0700/0600 需 uid 1000 一致（Compose）。

## 运行：模型网关 loopback 改写、Bun 空闲超时与 Node 子进程 `close`

- **现象 / 原因**：worker 在宿主直跑时不能把 `127.0.0.1` 改写为 `host.docker.internal`（仅容器内 worker 改写）；`Bun.serve` 默认空闲超时会切断长请求/SSE；Node 子进程等 `close` 会被继承 stdio 的后代阻塞。
- **规避**：仅容器内改写网关 loopback；SSE/长连接设 `idleTimeout: 0`；子进程退出按 `exit` + 进程组清理配合超时收敛。

## 运行：环境变量 `RATE_LIMIT_DISABLED`、本地 CA 与运行环境基座冻结

- **现象 / 原因**：`RATE_LIMIT_DISABLED` 在 `buildApp()` 时读取，后续改 env 无效；Portless 本地 CA 在 Node/fetch 中默认不受信任；API 入队构建时冻结 `SANDBOX_IMAGE`，api 与 worker 须一致；`/health` 只证明连通不证明 schema 匹配。
- **规避**：测试经 `startApp` 显式传参；API 与 worker 共用同一 `SANDBOX_IMAGE`；部署必须先跑 `migrate`。

## 运行：默认助手、渲染回退 live 表与追加指令 `delivered_at`

- **现象 / 原因**：默认助手未走唯一解析点会漂移；已发布运行若渲染时回退读 live 表会破坏快照不可变性；`run_instructions.delivered_at` 仅表示写入 supervisor stdin，不代表 runner 已消费。
- **规避**：默认助手与线上环境版本保持单一解析点；已发布运行按版本快照渲染；UI 文案不把 `delivered_at` 宣称为已执行。

## Redis：共享实例切库清库、主动 `close` 与写入窗口丢流头

- **现象 / 原因**：在共享 Redis 切库号执行 `FLUSHDB` 仍可能误伤共享数据；主动 `close()` 同样触发 `onclose` 易与排空重入；worker 事件写入量大于 Redis Stream MAXLEN/TTL 会令重连丢流头。
- **规避**：测试/验收一律起独享临时 Redis 容器（禁对共享实例 `FLUSHDB`）；排空与连接释放分离；流长度与客户端重连按 `shared/run-stream.ts` 单一契约对齐。

## 并发：入队 503 迟到投递、幂等重放 `jobId` 与行锁竞争

- **现象 / 原因**：入队超时返回 503 后若队列实际已入队会与清理竞态；BullMQ 终态保留期内同 `jobId` 去重会静默成功；不同路径行锁顺序不一致易死锁；非幂等操作落库后禁返可重试 5xx。
- **规避**：认领/终态严格 CAS（以 TLA+ 模型 `bun run verify:formal` 守护）；锁序固定「绑定锁 → 排序后 agent 锁 → 行锁」；终态先确认再读 canonical。

## 并发：SSE `subscribeRun` 定时器、频道游标与 `markRead` 回退

- **现象 / 原因**：`subscribeRun` 回放结束才 resolve，之后起超时保护不了长回放；频道 SSE 取乐观消息 seq 当初始游标会漏真消息；无锁 `markRead` 并发可能把已读游标写回退；频道内复用私有组件可能绕过频道授权。
- **规避**：回放超时在订阅前建立；初始游标取服务端真实 seq；`markRead` 用 SQL `GREATEST`；频道作用域显式校验频道权限。

## 安全：记忆挂载权限、`PreToolUse` 路径与原生 MCP 边界

- **现象 / 原因**：`PreToolUse` 仅约束原生文件工具与 MCP，不约束容器内 Bash；`proposal_only` 若不把记忆目录改为 `:ro`，Bash 仍可写入；原生 MCP 长期 env/headers 落入 `.mcp.json` 同容器可读；connector token 不可携带 run 身份。
- **规避**：`proposal_only` 必须挂载 `:ro`；`mcp-endpoint` 严格区分 run 短期 token 与外部 connector token；上游长期凭据遵循最小权限（D-76）。

## 安全：SSRF fake-IP、分享 fragment 锚点与内容策略正则

- **现象 / 原因**：本机代理 fake-IP DNS 易触发 SSRF 误判；公开分享 token 放 URL `#fragment`，页面内 `#anchor` 链接点击会覆写 fragment 导致刷新失效；对 `JSON.stringify` 字符串跑原始正则会被转义字符绕过或触发回溯。
- **规避**：SSRF 统一走 `net-guard.ts` `net.BlockList` + 显式部署 allowlist；分享页拦截/禁用改写 fragment 的锚点；内容策略对解码后文本做线性/有界匹配（防 V8 正则栈溢出）。

## Wren：`read_only=False` 物理表绕过 RLAC/CLAC

- **现象 / 原因**：Wren 默认 `read_only=False` 时，查询物理表全限定名可绕过 MDL 行/列级访问控制，单开 `strict_mode` 仍不足。
- **规避**：所有平台查询强制 `WrenEngine(..., config=WrenConfig(strict_mode=True), fallback=False)` + `query(read_only=True)`，properties 仅由服务端按 `businessId` 注入。

## 知识库：COW 清理、Wiki 排序、ZIP 归档与 Docling/ASR 解析

- **现象 / 原因**：COW 提交后失败清理误删共享文件会损坏已发布版；Wiki 最新版按 `created_at`/`now()` 同毫秒会并列；`fflate.zipSync` 用普通对象会吞 `__proto__` 键；ZIP 压缩/声明长度不等于真实解压大小；Docling `pageMap` 不可用整文 `indexOf`；`file-type` 会把 `FORM` 开头纯文本误判为 AIFF。
- **规避**：COW 仅清理本次未提交临时目录；Wiki 版本按单调版本号/主键排；ZIP 校验 central/local 一致、真实解压字节与 `Object.create(null)`；重试只放 worker 摄取层，不放共享 HTTP 客户端。

## 记忆：`UserPromptSubmit` 10k 上限与 `MEMORY.md` 200 行/25KB

- **现象 / 原因**：SDK `UserPromptSubmit` `additionalContext` 硬限 10,000 字符；`MEMORY.md` 启动仅加载前 200 行或 25KB。
- **规避**：个人记忆注入限制在 9,000 字符 / 36 KiB；平台对 `MEMORY.md` 写入口强制 200 行 / 25KB 校验并拒绝超限，避免静默截断。

## OpenUI：补丁合并丢不可达节点与 JSON Schema 反编译失真

- **现象 / 原因**：`mergeStatements` 会剪除从 root 不可达的语句（半个流式补丁勿提前覆盖完整 UI）；从 JSON Schema 反编译 Zod 会丢失 `default`/`min`/`refine`/`reactive()` 语义。
- **规避**：流式补丁期间保留上轮完整 UI；`packages/shared/src/openui/definitions.ts` 保持手写 Zod，升级后必跑 `bun run openui:spec && bun run openui:check`。

## 测试：隔离库/Redis 守则、跨文件共享身份与 ESM/CJS 互操作

- **现象 / 原因**：测试回落共享库/Redis 或跨文件共享测试账号/队列会在并行下随机 401/撞车；macOS `os.tmpdir()` 为 `/var` 软链会导致 `safe-fs` 拒绝；回滚语义夹具仍改变 PG 堆表物理状态污染压测；测试转译器可能掩盖原生 ESM 导入 CJS 缺具名导出。
- **规避**：后端测试一律走 `scripts/test-backend.ts` 隔离随机 PG + 独享临时 Redis；测试工作区先 `realpathSync`；压测用只读计时库 + 独立克隆库跑夹具；产物必以实际构建运行验收。
