# PACE 设计规范（Claude CDS 外观 · PACE 布局）

> **权威划分**：视觉令牌与组件外观（配色、字体、圆角、阴影、卡片深度）的唯一权威是 [packages/web/DESIGN.md](../packages/web/DESIGN.md) 与 `packages/web/src/styles.css` `@theme`；本文定义工程规约：整体结构、布局契约、侧栏与对话行为、组件交互与无障碍、信息表达、动效、实现技术栈与禁止项。仅亮色、仅桌面端。

## 1. 整体结构

- **平铺全幅外壳**：根容器 `canvas` `#FBFBFB`；左侧主导航 `sidebar` `#FAFAFA` + 右缘 1px `line` 发丝边（无外壳阴影）；主区贴边 `surface` `#FFFFFF`（无外边距、无圆角、无描边）。普通页水平 24px、底部 24px；聊天分支零 shell padding。
- **聊天三栏顶端平齐**：历史（默认收起 0，首次展开 240px，可拖 200–360px）、消息列（自带 56px 头部，832px 阅读轴线，含左右 24px 外容器 880px）、成果栏（固定 400px）从顶部并排，无跨三栏外顶栏。Composer 位于消息列底部正常流（距底 24px），不用 `position: fixed`。

## 2. 色彩与对比度规则

精确色值见 `packages/web/DESIGN.md` 与 `styles.css` `@theme`，页面/组件只引用语义令牌、禁硬编码 hex：

- **中性工作面**：`canvas` / `sidebar` / `surface` / `sunken` / `hover` / `selected`；正文 `fg`、辅助 `muted-foreground`、装饰与输入聚焦边 `subtle`。石青仅用于专家工牌实体证件装饰，品牌 Logo 与插画保留原配色。
- **动作与控件**：主操作 `default` 与显式 `solid`（发送、登录）均为白底 + 细 `line` 边 + `fg` 深色字；次操作用 `outline`/`secondary`/`ghost`/`plain`；链接与按钮键盘焦点环用中性 `fg`/`ring`；通用选中控件（checkbox/radio/switch/line 页签指示线）用墨色 `primary`。状态色（success/warning/danger）与图表数据蓝 `chart-runs` 各自独立，不借用动作色。
- **代码块**：深色面 `code-block` 配浅色语法；行内 code 用浅底 chip；CodeMirror 走浅色令牌。
- **对比度约束**：正文与辅助文字在各工作面均 ≥4.5:1，`control-boundary` 与 `input-focus`（`subtle`）≥3:1；默认输入发丝边 `input` 低于 3:1 属已记录视觉限制，**不得宣称整页 WCAG AA 达标**。

## 3. 圆角、阴影与卡片深度

- **圆角档位**（见 DESIGN.md）：卡片 12 / Composer 14 / 用户消息气泡 12 / 常规控件与图标按钮（32px `icon`、36px `icon-lg`、28px 紧凑）8 / 标签 6 / checkbox 4；外壳平铺无圆角。
- **三套受管阴影**：浮层 CDS 双环 `--shadow-overlay`；Composer 三态 `--shadow-composer` / `-hover` / `-focus`；共享内容卡 `--shadow-panel` / `--shadow-panel-hover`（定义于 [DESIGN.md](../packages/web/DESIGN.md#elevation--depth)）。
- **卡片 hover 三态**：所有业务卡复用 `Card` 或 `.cds-card-surface`——`static` 无变化（表单详情、纯阅读、OpenUI 内容）；`shadow`（`Card` 默认）只换投影不上浮；`lift` 换投影并上浮 1.5px（**仅限整卡可点链接卡**，如频道卡）。视觉反馈不赋予整卡点击语义，不为此加 `tabIndex`/点击处理；卡片网格仅留纵向 `pt-2` 绘制余量，不加横向 `px-*`。

## 4. 字体与图标

- **字体与阶梯**：`AnthropicSans → Inter → 中文回退` 与 `AnthropicMono → JetBrains Mono`；字号只取 `styles.css` `--text-*`：`2xs`（密集只读数据，禁用于控件/正文）、`xs`（元信息/徽章/表头）、`sm`（导航/控件/表格）、`base` 14/22（卡片标题/对话与 Markdown 正文/输入）、`md`（运行详情）、`lg`（普通页 h1）、`xl`（Markdown H1）、`2xl` 20/28（对话欢迎标题）、`3xl`（主统计数字）。Markdown 标题不小于正文。
- **图标**：`lucide` 由 `App.tsx` `LucideProvider` 统一 `size={16}`、`strokeWidth={1.75}`，组件内不逐个传。档位：**XS 12**（徽章/关闭/`icon-xs`）、**SM 14**（密集行/`icon-sm`/频道次级导航）、**MD 16**（标准按钮与菜单）、**LG 20**（Dialog 40px 圆底图标/`icon-lg`）、**XL 24**（≥48px 容器）。图表描边沿用 Recharts 自身数值。
- **品牌与空态**：展开侧栏（32px）与登录页（36px）显示 `public/brand/pace-wordmark.webp`，点击以 300ms 轻推接力切换 `public/brand/scenarios/`（不导航、遵循 reduced-motion）。全站空态统一用 `EmptyState`（无框纯留白 + 36px 单色图标块 + 标题 + 一句说明 + 单动作；5 变体 × 4 尺度）；`PageNote` 仅用于已有内容页的内联提示或降级说明；`BusinessIllustration` 仅用于异常态与品牌温度。

## 5. 对话页与侧栏规范

- **对话空态与对话态**：欢迎区、消息流与 Composer 共用 832px 轴线。未选专家显示木工 SVG +「今天想完成什么？」，已选专家显示头像与简介；Composer 上方 8px 放 4 个 sm outline 短任务建议（点击只填提示词不自动发送）。用户消息为右对齐 `bg-selected` 胶囊，助手消息左对齐无气泡；每轮读数行最新常驻、更早 hover/focus 显影；运行中沿用同位置脉冲点 + 计时，停止位在发送按钮处。
- **工具调用、任务清单、成果与选择**：正常工具调用折叠入 shadcn `Trace`「执行过程」区，审批/澄清提问/失败始终区外常驻可见；原生 `TodoWrite` 独立展示于工具之后、读数之前（不改写失败态）；成果面板按真实 `mediaType` 预览（Markdown/源码/图片 Blob 解码/原生 PDF `%PDF-` 门槛，HTML·SVG 只源码）；`AgentPicker` 同一时刻唯一（历史收起在消息头部，展开移入历史头部）；历史搜索居中浮层跨全专家游标分页；会话列表用 ui-sdk `Resizable` 拖拽持久化宽度。
- **侧栏两态 + 悬停预览**：`expanded`（224px 推开正文）↔ `rail`（48px 图标栏 + tooltip），`rail` 态悬停/聚焦浮出 224px `preview`（`shadow-overlay` 覆盖正文、不落偏好）。左上 32×32 `plain` 折叠按钮位置固定；选中项为 `sidebar-selected` 平面灰色胶囊（无白底、无投影、无彩色竖条）。导航分组固定为「工作 / 构建 / 底部运维独立上下文 / 底部个人七项上下文」（完整路径见 [PROJECT-BRIEF.md §17.2](PROJECT-BRIEF.md#172-导航)）。

## 9. 组件与交互契约

| 场景 | 统一约定 |
|---|---|
| 指针反馈三层 | **内容面**（卡片）：`static`/`shadow`/`lift` 三态；**连续行**（表格/列表/树/导航/菜单）：保持平面只换底色（150ms `--ease-out-soft`，表头/静态行不响应）；**控件**（Button/Tabs/Toggle）：按 variant 换底色，Button active 保留 `.cds-btn-squish`（`scale(0.975)` 60ms），输入与浮层不上浮 |
| 焦点与边框单层契约 | 每控件只许一层常驻焦点信号（`bun run lint:focus` 强检）：① **输入类**（Input/Textarea/Select/Combobox/InputGroup/SourceEditor）聚焦换 1px 中性暖灰边 `.cds-focus-glow` / `input-focus`（composer 换 `shadow-composer-focus`），**不加 2px ring**；错误态仅留单条 `danger` 边框；② **按钮/透明边类**用单层 `focus-visible:ring-2 ring-ring focus-visible:outline-none`（主按钮带 `ring-offset-2`）；③ **已选中填充控件**（checked checkbox/radio/switch）用 `data-checked:focus-visible:outline-2 outline-ring outline-offset-2`。强制颜色模式恢复 2px `Highlight` |
| 按钮与页头动作层级 | 每屏一个主任务，`PageHeader` 最多一个 `default` 主按钮，高频次操作至多一个 `outline`，低频动作（导入/导出/归档/删除等）收进末尾 `⋮`（`EllipsisVertical`）菜单，危险项置末；列表行操作同样收进 `icon-sm` `⋮` 菜单。保存中禁用受影响字段与关闭 |
| 视图切换与抽屉 | 适合卡片的资源/列表默认 `cards` 并用 `ViewToggle` 切 `table`（`?view=` 进 URL，卡片等量展示字段与操作，`Card size="sm"`，`auto-fill minmax(min(100%,256px),1fr)`）；运行 `/runs` 与账户 `/accounts` 默认 `table`；审计与角色权限矩阵仅表格。右侧检查与次级配置统一复用 `InspectorSheet`（`sm` 480 / `md` 560 / `lg` 640px） |
| 专家卡与受保护入口 | **找专家页的扇形「新建专家」卡与「创建数字分身」卡为用户明确保留入口，不得删除或合并。** 专家卡 `min-h-44`、40px 头像、岗位来自 `AGENT_ROLES`、底部「开始对话」（secondary）+「工牌」（ghost，打开透明 `DialogContent` 竖式证件，石青仅限此处装饰）；卡片不显示 slug/计数 |
| 专家配置与资源阅读 | 专家详情 `/agents/$agentId` 含 5 任务页签（概览/配置/专家记忆/指令/文件与版本）；配置两栏（220px 5 分区 + 右侧单张 `.cds-card-surface`），短字段横向设置行、长文本纵向 `Field`，不逐字段贴落盘路径。插件/知识库/会话成果共用 `ReaderToolbar` |
| 个人、频道与定时任务 | 个人模块 7 页同宽左对齐，均仅展示本人数据；频道列表默认整卡链接 `lift` 卡片，详情三栏与聊天同构；定时任务 Dialog ≥800px 两栏（左开放编辑面 + 右 320px 执行计划，五段 cron 为唯一存储值） |
| 异步与表单状态 | 保存/删除遵守同一 pending 与 `useFormBlocker` 离开保护，409 冲突不自动重发旧草稿；键值/JSON 拒绝重复键不静默丢弃；已有缓存时后台刷新失败保留子树并提示重试；IME 组字 Enter 不触发提交；关闭弹层焦点返回原触发器；未知路由标题固定「页面不存在」 |

### 全站页面布局契约

- `AppShell` main 有界不整页滚；`Page` 纵向 flex（`gap-4`），`PageTopbar` 收纳 `PageHeader`（单行 `min-h-12`，每渲染状态恰好一个 `h1`）、资源导航与 `PageToolbar`（`gap-2`，不 sticky，搜索 224 / 筛选 144 / 排序 128），`PageBody` 承担滚动（内部区块 `gap-6`、`pt-2` 留投影余量）；聊天/频道/角色矩阵/阅读器保留自身滚动容器。
- **运维与平台页**：`/operations` 以三分区 Line Tabs（总览 / SLO 与队列 / 系统健康）收口；`/runs/$runId` 执行轨迹 `xl` 起双栏（320px 时间线 + 检查器）；`/audit`、`/accounts`、`/roles`（双轴固定权限矩阵）、`/governance`、`/models`、`/security`、`/integrations` 统一配合 `DataTable`、`ActiveFilterChips` 与右侧 `InspectorSheet`。
- **信息密度底线**：每屏一个主任务；工具区单行（高频筛选项最多外置 1 个，其余收进 `FilterPopover`）；卡片至多标题 + 一句描述 + 3 行字段 + 1 主操作；同屏只用一种边界语言（卡片投影或分隔线），不重复计数与时间窗口。

## 10. 信息表达（硬性）

> **删掉标语、辅助文案和次级标签；必须靠文字解释结构时，先改布局。**

- **核心规则**：① 用分组、对齐、间距与字号层级表达结构；② 不重复标题/标签/控件已表达的信息；③ 文案只为「新信息」或「下一步动作」存在，否则删除；④ 实现细节（落盘路径等）只在文件页签/tooltip 讲一次。
- **必须保留**：表单字段标签、必填与约束提示、校验错误、危险/安全权限说明、状态结果、`aria-*`/`sr-only`/placeholder、空态下一步动作。

## 11. 动效

- `@theme` 曲线：`--ease-out-soft`（主交互 150–200ms）、`--ease-out`（浮层 `.cds-overlay-enter` `opacity+scale(.96→1)` 200ms）、`--ease-overshoot`（消息入场 `.message-fade-up` 0.4s）、`--ease-pulse`（等待点/呼吸点）；按钮按压 `.cds-btn-squish` 用 15 阶弹簧 `--btn-spring`。只过渡实际变化属性，**禁止 `transition-all`**。
- 侧栏宽度 160ms、Logo 切图 300ms、卡片 `lift` 200ms（仅 `hover:hover` 且 `pointer:fine`）；`prefers-reduced-motion: reduce` 全局收敛至 0.01ms，JS Motion 读 `useReducedMotion`。

## 12. 实现技术栈（硬性）

| 需求 | 唯一实现 | 约束 |
|---|---|---|
| 控件、表单、浮层、分栏、Toast、排序、提及、工具栏 | shadcn/ui（`ui-sdk-nova`）+ `@ui-sdk/react/*` / `@ui-sdk/core` | 直连原生 API，禁 `@radix-ui` / `@base-ui`；`components/ui/` 为原语层，改源码保留 `aria-*` 与键盘行为 |
| 图标 / 类名 / 动效 | `lucide-react` / `lib/cn.ts` / `motion/react` + CSS transition | `LucideProvider` 全局配 16px/1.75；不引入第二套类名合并 |
| 状态与路由 | TanStack Query / TanStack Router / TanStack Table / Zustand / RHF | 各守单一职责（见 [ARCHITECTURE §1.2](ARCHITECTURE.md#12-状态与副作用库的职责边界)） |
| 生成式 UI | `@openuidev/react-lang` `<Renderer>` | 组件映射到 shadcn/ui-sdk，业务不加载 `@openuidev/react-ui` |

## 13. 禁止

- 卡片套卡片、彩色边框/左边条、emoji 当图标、一页多个同等 `h1`、硬编码 hex/`rgba`/`dark:` 或第二套色表。
- 把 Logo 颜色或石青/数据蓝扩到普通图标、按钮、焦点或整片工作面（石青仅限工牌装饰，数据蓝仅限 `chart-runs`）。
- 用次级说明文字弥补布局不足（违 §10）；在受管三套阴影外另造阴影、彩色光晕、大面积装饰渐变或玻璃效果。
