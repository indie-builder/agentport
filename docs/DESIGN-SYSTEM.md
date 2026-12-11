# PACE 设计规范（Claude CDS 外观 · PACE 布局）

> **权威划分**：视觉令牌与组件外观（配色、字体、圆角、阴影、卡片深度）唯一权威为 [packages/web/DESIGN.md](../packages/web/DESIGN.md) 与 `packages/web/src/styles.css` `@theme`；技术栈与机械校验见 [packages/web/AGENTS.md](../packages/web/AGENTS.md) 与 [DEV-WORKFLOW.md §7](DEV-WORKFLOW.md#7-规则与机械执行手段总表)。本文定义工程规约：布局结构、侧栏与对话行为、组件交互、信息表达与动效边界。仅亮色、仅桌面端。

## 1. 整体结构

- **平铺全幅外壳**：外壳视觉边界见 [packages/web/DESIGN.md § Overview](../packages/web/DESIGN.md#overview)；普通页水平与底部 24px，聊天分支零 shell padding。
- **聊天三栏顶端平齐**：历史（默认收起 0，首次展开 240px，可拖 200–360px）、消息列（自带 56px 头部，832px 阅读轴线，含左右 24px 外容器 880px）、成果栏（固定 400px）从顶部并排，无跨三栏外顶栏。Composer 位于消息列底部正常流（距底 24px），不用 `position: fixed`。

## 2. 色彩与对比度规则

精确色值、中性工作面、动作/状态色分工、代码块样式与 `1.25:1` 已知对比度限制见 [packages/web/DESIGN.md § Colors](../packages/web/DESIGN.md#colors)、[Known Gaps](../packages/web/DESIGN.md#known-gaps) 与 `packages/web/src/styles.css` `@theme`。

## 3. 卡片深度与 hover 契约

圆角档位、三套受管阴影及共享卡片 `static` / `shadow` / `lift` 三态契约（含不为此加 `tabIndex`/点击语义）见 [packages/web/DESIGN.md § Elevation & Depth](../packages/web/DESIGN.md#elevation--depth) 与 [packages/web/AGENTS.md](../packages/web/AGENTS.md)。

## 4. 字体、图标与空态

字体栈、字号阶梯（含 `2xs` 与 Markdown 标题底线）及 `EmptyState` / `PageNote` 规范见 [packages/web/DESIGN.md § Typography & Spacing](../packages/web/DESIGN.md#typography--spacing) 与 [Empty states](../packages/web/DESIGN.md#empty-states)；图标与品牌素材补充如下：

- **图标档位**：**XS 12**（徽章/关闭/`icon-xs`）、**SM 14**（密集行/`icon-sm`/频道次级导航）、**MD 16**（标准按钮与菜单）、**LG 20**（Dialog 40px 圆底图标/`icon-lg`）、**XL 24**（≥48px 容器）。
- **品牌素材**：展开侧栏（32px）与登录页（36px）显示 `public/brand/pace-wordmark.webp`，点击以 300ms 轻推接力切换 `public/brand/scenarios/`（不导航、遵循 reduced-motion）；`BusinessIllustration` 仅用于异常态与品牌温度。

## 5. 对话页与侧栏规范

- **对话空态与对话态**：欢迎区、消息流与 Composer 共用 832px 轴线。未选专家显示木工 SVG +「今天想完成什么？」，已选专家显示头像与简介；Composer 上方 8px 放 4 个 sm outline 短任务建议（点击只填提示词不自动发送）。助手消息左对齐无气泡；每轮读数行最新常驻、更早 hover/focus 显影；运行中沿用同位置脉冲点 + 计时，停止位在发送按钮处。
- **工具调用、任务清单、成果与选择**：正常工具调用折叠入 shadcn `Trace`「执行过程」区，审批/澄清提问/失败始终区外常驻可见；原生 `TodoWrite` 独立展示于工具之后、读数之前（不改写失败态）；成果面板按真实 `mediaType` 预览（Markdown/源码/图片 Blob 解码/原生 PDF `%PDF-` 门槛，HTML·SVG 只源码）；`AgentPicker` 同一时刻唯一（历史收起在消息头部，展开移入历史头部）；历史搜索居中浮层跨全专家游标分页；会话列表用 ui-sdk `Resizable` 拖拽持久化宽度。
- **侧栏模式与窄桌面抽屉**：桌面端 `expanded`（224px 推开正文）↔ `rail`（48px 图标栏 + tooltip），`rail` 态悬停/聚焦浮出 224px `preview`（覆盖正文、不落偏好）；窄桌面（`< lg`）由 `packages/web/src/components/app-shell.tsx` 切换为左侧 `<Sheet>` 抽屉（关闭时 `finalFocus` 归还触发按钮）。外观令牌、选中态（无彩色竖条）与分组见 [packages/web/DESIGN.md § Navigation](../packages/web/DESIGN.md#navigation) 与 [PROJECT-BRIEF.md §17.2](PROJECT-BRIEF.md#172-导航)。

## 9. 组件与交互契约

| 场景 | 统一约定 |
|---|---|
| 指针反馈三层 | 卡片 `static`/`shadow`/`lift`、连续行平面换底、控件 variant 反馈与 `.cds-btn-squish` 见 [packages/web/DESIGN.md § Elevation & Depth](../packages/web/DESIGN.md#elevation--depth) |
| 焦点与边框单层契约 | 单层焦点环、`.cds-focus-glow` 与禁用叠环见 [packages/web/DESIGN.md § Components](../packages/web/DESIGN.md#components) 与 [DEV-WORKFLOW.md §7](DEV-WORKFLOW.md#7-规则与机械执行手段总表)（`bun run lint:focus`）；强制颜色模式恢复 2px `Highlight` |
| 按钮与页头动作层级 | 每屏一个主任务，`PageHeader` 最多一个 `default` 主按钮，高频次操作至多一个 `outline`，低频动作（导入/导出/归档/删除等）收进末尾 `⋮`（`EllipsisVertical`）菜单，危险项置末；列表行操作同样收进 `icon-sm` `⋮` 菜单。保存中禁用受影响字段与关闭 |
| 视图切换与抽屉 | 适合卡片的资源/列表默认 `cards` 并用 `ViewToggle` 切 `table`（`?view=` 进 URL，卡片等量展示字段与操作，`Card size="sm"`，`auto-fill minmax(min(100%,256px),1fr)`）；运行 `/runs` 与账户 `/accounts` 默认 `table`；审计与角色权限矩阵仅表格。右侧检查与次级配置统一复用 `InspectorSheet`（`sm` 480 / `md` 560 / `lg` 640px） |
| 专家卡与受保护入口 | 扇形「新建专家 / 创建数字分身」入口（需 `agents.create` 权限）受 [DEV-WORKFLOW.md §7](DEV-WORKFLOW.md#7-规则与机械执行手段总表)（`web-protected-create-fan`）与 [packages/web/AGENTS.md](../packages/web/AGENTS.md) 保护，视觉规格见 [packages/web/DESIGN.md § Components](../packages/web/DESIGN.md#components)；岗位来自 `AGENT_ROLES`、底部「开始对话」（`secondary`）+「工牌」（`ghost`），不显示 slug/计数 |
| 专家配置与资源阅读 | 专家详情 `/agents/$agentId` 含 5 任务页签（概览/配置/专家记忆/指令/文件与版本）；配置两栏（220px 5 分区 + 右侧单张 `.cds-card-surface`），短字段横向设置行、长文本纵向 `Field`，不逐字段贴落盘路径。插件/知识库/会话成果共用 `ReaderToolbar` |
| 个人、频道与定时任务 | 个人模块 7 页同宽左对齐，均仅展示本人数据；频道列表默认整卡链接 `lift` 卡片，详情三栏与聊天同构；定时任务 Dialog ≥800px 两栏（左开放编辑面 + 右 320px 执行计划，五段 cron 为唯一存储值） |
| 异步与表单状态 | 保存/删除遵守同一 pending 与 `useFormBlocker` 离开保护，409 冲突不自动重发旧草稿；键值/JSON 拒绝重复键不静默丢弃；已有缓存时后台刷新失败保留子树并提示重试；IME 组字 Enter 不触发提交；关闭弹层焦点返回原触发器；未知路由标题固定「页面不存在」 |

### 全站页面布局契约

- `AppShell` main 有界不整页滚；`Page` 纵向 flex（`gap-4`），`PageTopbar` 收纳 `PageHeader`（单行 `min-h-12`，每渲染状态恰好一个 `h1`）、资源导航与 `PageToolbar`（`gap-2`，不 sticky，搜索 224 / 筛选 144 / 排序 128），`PageBody` 承担滚动（内部区块 `gap-6`）；聊天/频道/角色矩阵/阅读器保留自身滚动容器。
- **运维与平台页**：`/operations` 以三分区 Line Tabs（总览 / SLO 与队列 / 系统健康）收口；`/runs/$runId` 执行轨迹 `xl` 起双栏（320px 时间线 + 检查器）；`/audit`、`/accounts`、`/roles`（双轴固定权限矩阵）、`/governance`、`/models`、`/security`、`/integrations` 统一配合 `DataTable`、`ActiveFilterChips` 与右侧 `InspectorSheet`。
- **信息密度底线**：每屏一个主任务；工具区单行（高频筛选项最多外置 1 个，其余收进 `FilterPopover`）；卡片至多标题 + 一句描述 + 3 行字段 + 1 主操作；同屏只用一种边界语言（卡片投影或分隔线），不重复计数与时间窗口。

## 10. 信息表达（硬性）

> **删掉标语、辅助文案和次级标签；必须靠文字解释结构时，先改布局。**

- **核心规则**：① 用分组、对齐、间距与字号层级表达结构；② 不重复标题/标签/控件已表达的信息；③ 文案只为「新信息」或「下一步动作」存在，否则删除；④ 实现细节（落盘路径等）只在文件页签/tooltip 讲一次。
- **必须保留**：表单字段标签、必填与约束提示、校验错误、危险/安全权限说明、状态结果、`aria-*`/`sr-only`/placeholder、空态下一步动作。

## 11. 动效

- 缓动曲线、关键帧与 CSS reduced-motion 兜底定义在 `packages/web/src/styles.css`（`@theme` / `@layer components`），卡片与浮层动效约定见 [packages/web/DESIGN.md](../packages/web/DESIGN.md)。
- **工程约束**：只过渡实际变化属性；侧栏宽度 160ms、Logo 切图 300ms；JS 动效必须读取 `useReducedMotion`（`packages/web/src/lib/use-reduced-motion.ts`）。

## 12. 实现技术栈（硬性）

组件原语（`@ui-sdk/react` / shadcn/ui）、状态与路由分工、类名合并及禁用依赖边界见 [packages/web/AGENTS.md](../packages/web/AGENTS.md)、[ARCHITECTURE.md §1.2](ARCHITECTURE.md#12-状态与副作用库的职责边界) 与 [DEV-WORKFLOW.md §7](DEV-WORKFLOW.md#7-规则与机械执行手段总表)；图标使用 `lucide-react`，动效使用 Web Animations API 与 CSS transition。

## 13. 禁止

- 卡片套卡片、彩色边框/左边条、emoji 当图标、大面积装饰渐变或玻璃效果；不得违背 §10 用次级说明文字弥补布局不足。
- 色表、受管阴影、令牌作用域与静态禁令由 [packages/web/DESIGN.md](../packages/web/DESIGN.md) 与 [DEV-WORKFLOW.md §7](DEV-WORKFLOW.md#7-规则与机械执行手段总表) 统一约束。
