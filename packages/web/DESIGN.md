---
name: PACE
description: 中性亮色外观：中性侧栏、白底中性主操作、纯白内容面，工牌点缀石青，沿用 CDS 字体、圆角、发丝边与双环浮层。
fonts:
  sans: &sans '"anthropic-sans", "AnthropicSans", "Inter Variable", Inter, system-ui, -apple-system, "Segoe UI", "PingFang SC", "PingFang TC", "Hiragino Sans", sans-serif'
  mono: &mono '"anthropic-mono", "JetBrains Mono Variable", "JetBrains Mono", ui-monospace, "SF Mono", Menlo, monospace'
colors:
  canvas: "#FBFBFB"
  surface: "#FFFFFF"
  panel: "#FFFFFF"
  sunken: "#F7F7F7"
  chip: "#F2F2F2"
  hover: "#F0F0F0"
  selected: "#E6E6E6"
  sidebar: "#FAFAFA"
  sidebar-hover: "rgba(0, 0, 0, 0.05)"
  sidebar-selected: "rgba(0, 0, 0, 0.10)"
  badge-accent: "#3A7578"
  badge-accent-soft: "#EDF4F4"
  avatar-1: "#A0472F"
  avatar-2: "#9E3F6B"
  avatar-3: "#45597F"
  avatar-4: "#566B3A"
  avatar-5: "#8A5A2E"
  avatar-6: "#3F6563"
  accent: "#E6E6E6"
  accent-foreground: "#202B2E"
  selected-foreground: "#202B2E"
  secondary: "#F0F0F0"
  secondary-foreground: "#202B2E"
  line: "rgba(0, 0, 0, 0.10)"
  line-strong: "rgba(0, 0, 0, 0.20)"
  control-boundary: "rgba(0, 0, 0, 0.48)"
  input: "rgba(0, 0, 0, 0.10)"
  input-focus: "#898781"
  link: "#202B2E"
  fg: "#202B2E"
  muted-foreground: "#505F63"
  subtle: "#898781"
  primary: "#0B0B0B"
  primary-hover: "#0B0B0B"
  primary-foreground: "#FFFFFF"
  ring: "#202B2E"
  success: "#187646"
  success-soft: "#E9F3EC"
  warning: "#8A5600"
  warning-soft: "#FBF3E4"
  danger: "#B42318"
  danger-soft: "#FCEBE9"
  chart-runs: "#2A78D6"
  code: "#F6F6F6"
  code-block: "#0D0D0C"
  code-block-fg: "#E6E6E4"
  code-syntax-accent: "#ACCAD0"
  scrim: "rgb(0 0 0 / 0.4)"
typography:
  display: { fontFamily: *sans, fontSize: "20px", fontWeight: 500, lineHeight: "28px", letterSpacing: "-0.02em" }
  title: { fontFamily: *sans, fontSize: "16px", fontWeight: 500, lineHeight: "24px", letterSpacing: "-0.01em" }
  subheading: { fontFamily: *sans, fontSize: "14px", fontWeight: 500, lineHeight: "22px", letterSpacing: "0em" }
  body: { fontFamily: *sans, fontSize: "14px", fontWeight: 400, lineHeight: "22px", letterSpacing: "0em" }
  md: { fontFamily: *sans, fontSize: "15px", fontWeight: 400, lineHeight: "26px", letterSpacing: "0em" }
  label: { fontFamily: *sans, fontSize: "13px", fontWeight: 400, lineHeight: "20px", letterSpacing: "0em" }
  label-strong: { fontFamily: *sans, fontSize: "13px", fontWeight: 500, lineHeight: "20px", letterSpacing: "0em" }
  meta: { fontFamily: *sans, fontSize: "12px", fontWeight: 400, lineHeight: "16px", letterSpacing: "0em" }
  meta-strong: { fontFamily: *sans, fontSize: "12px", fontWeight: 500, lineHeight: "16px", letterSpacing: "0em" }
  mono: { fontFamily: *mono, fontSize: "12px", fontWeight: 400, lineHeight: "20px", letterSpacing: "0em" }
rounded: { card: "12px", item: "8px", icon: "8px", tag: "6px", pill: "9999px", composer: "14px", bubble: "12px", dialog: "16px", popover: "10px" }
spacing: { xs: "4px", sm: "8px", md: "12px", lg: "16px", xl: "20px", 2xl: "24px" }
components:
  button-default: { backgroundColor: "{colors.surface}", textColor: "{colors.fg}", borderColor: "{colors.line}", typography: "{typography.label-strong}", rounded: "{rounded.item}", padding: "0 10px", height: "32px" }
  button-solid: { backgroundColor: "{colors.surface}", textColor: "{colors.fg}", borderColor: "{colors.line}", typography: "{typography.label-strong}", rounded: "{rounded.item}", padding: "0 10px", height: "32px" }
  button-outline: { backgroundColor: "{colors.surface}", textColor: "{colors.fg}", typography: "{typography.label-strong}", rounded: "{rounded.item}", padding: "0 10px", height: "32px" }
  button-ghost: { backgroundColor: "transparent", textColor: "{colors.fg}", typography: "{typography.label-strong}", rounded: "{rounded.icon}", height: "32px" }
  input: { backgroundColor: "{colors.surface}", textColor: "{colors.fg}", typography: "{typography.label}", rounded: "{rounded.item}", padding: "0 10px", height: "32px" }
  tab-list: { backgroundColor: "{colors.hover}", typography: "{typography.label-strong}", rounded: "{rounded.item}", height: "32px" }
  tab-active: { backgroundColor: "{colors.selected}", textColor: "{colors.fg}", typography: "{typography.label-strong}", rounded: "{rounded.icon}" }
  badge-default: { backgroundColor: "{colors.sunken}", textColor: "{colors.fg}", typography: "{typography.meta-strong}", rounded: "{rounded.tag}", padding: "0 8px", height: "20px" }
  menu-item: { backgroundColor: "transparent", textColor: "{colors.fg}", typography: "{typography.label}", rounded: "{rounded.icon}", padding: "4px 6px" }
  menu-item-highlight: { backgroundColor: "{colors.accent}", textColor: "{colors.accent-foreground}" }
  sidebar: { backgroundColor: "{colors.sidebar}", textColor: "{colors.fg}" }
  sidebar-item-hover: { backgroundColor: "{colors.sidebar-hover}", textColor: "{colors.fg}" }
  sidebar-item: { backgroundColor: "{colors.sidebar-selected}", textColor: "{colors.selected-foreground}", typography: "{typography.label-strong}", rounded: "{rounded.item}", height: "32px" }
  card: { backgroundColor: "{colors.surface}", textColor: "{colors.fg}", rounded: "{rounded.card}", padding: "16px 0" }
  dialog: { backgroundColor: "{colors.surface}", textColor: "{colors.fg}", typography: "{typography.label}", rounded: "{rounded.dialog}", padding: "16px" }
  user-message: { backgroundColor: "{colors.selected}", textColor: "{colors.fg}", typography: "{typography.body}", rounded: "{rounded.bubble}", padding: "12px 16px" }
---

# Design System: PACE

## Overview

**North Star: The Quiet Workbench（静默工作台）。** 本文是视觉与组件外观权威（frontmatter 为机器可读 token），布局/交互/无障碍工程规约见 [DESIGN-SYSTEM](../../docs/DESIGN-SYSTEM.md)。仅亮色、仅桌面端，沿用 CDS 字体/圆角/阴影/动效。

- **Flat-Shell Rule：** 根容器 `canvas #FBFBFB`，主侧栏不透明 `sidebar #FAFAFA` + 右缘 1px `line` 发丝边，主区贴边 `surface #FFFFFF`；无渐变、外边距、外框圆角或外壳阴影（悬停预览除外）。
- **Neutral-Action Rule：** `default`/`solid` 主操作共用白底、1px `line`、`fg #202B2E` 深字、hover `#F0F0F0` 与轻阴影；链接 `link` 与按钮焦点 `ring` 映射 `fg #202B2E`，文本选区中性色；`primary #0B0B0B` 仅用于复选框/开关/Slider 活跃态与 line 页签指示线。
- **Color Exceptions：** 石青 `badge-accent #3A7578` / `badge-accent-soft #EDF4F4` 仅用于工牌实体证件装饰；6 色头像 `avatar-1..6` 按用户名稳定哈希配 `text-surface` 首字母，仅表达身份；`chart-runs #2A78D6` 仅用于运行图表首系列（失败用 `danger`）；品牌 Logo 与插画保留原配色。

## Colors

### Primary
- **Neutral Action / Link：** `default`/`solid` 白底细边 `fg` 字（对白 14.52:1）；正文链接与 `link` 变体用 `fg`（对白 14.52:1、对 `selected` 11.63:1）并保留下划线；按钮键盘焦点环用 `ring`（`#202B2E`）+ 2px offset。

### Secondary
- **Surface Layers：** `sunken #F7F7F7`（禁用底/骨架/资源胶囊轨道）、`chip #F2F2F2`、`hover`/`secondary #F0F0F0`（悬停与分段页签底）、`selected`/`accent #E6E6E6`（选中页签、菜单键盘高亮、用户气泡，前景 `selected-foreground`/`accent-foreground #202B2E`）。
- **Sidebar：** 独立中性面 `sidebar #FAFAFA` + 右缘 1px `line`，hover `sidebar-hover rgba(0,0,0,.05)`，选中项为 `sidebar-selected rgba(0,0,0,.10)` 平面灰色胶囊（8px 圆角，无白底无投影），前景 `selected-foreground`。
- **Boundaries & Focus：** `line`/`input rgba(0,0,0,.10)`（默认发丝边，对白 1.25:1 为已知限制）、`line-strong rgba(0,0,0,.20)`、`control-boundary rgba(0,0,0,.48)`（未选中 checkbox/radio/off 开关，对白 3.67:1、对 `#E6E6E6` 3.05:1，满足 SC 1.4.11 3:1）；输入族聚焦用 `.cds-focus-glow` 1px 暖灰边 `subtle #898781`（对白 3.59:1，无光晕），SourceEditor/CodeMirror 搜索用 `input-focus #898781`，composer 用 `shadow-composer-focus`。
- **Ink / Semantic / Code：** `fg #202B2E` 正文/标题/图标，`muted-foreground #505F63` 辅助可读文字，`subtle #898781` 仅装饰与禁用；状态 `success #187646`/`#E9F3EC`、`warning #8A5600`/`#FBF3E4`、`danger #B42318`/`#FCEBE9`（运行中 `StatusBadge brand` 用 `selected` 底 + `fg` 字与圆点）；代码块 `code-block #0D0D0C`/`code-block-fg #E6E6E4`/`code-syntax-accent #ACCAD0`，行内 `code #F6F6F6`；模态遮罩 `scrim rgb(0 0 0 / 0.4)`。

## Typography & Spacing

- **Font Stack：** 无衬线 AnthropicSans → Inter → 中文回退；等宽 AnthropicMono → JetBrains Mono。不全局 rem 缩放；`body` 15px/1.5 仅兜底（`text-wrap: pretty`），`h1`–`h3` `text-wrap: balance` + `-0.01em`。
- **Type Scale：** `display` 20/28 500（对话欢迎）、`title` 16/24 500（页面 h1）、`subheading` 14/22 500（卡/区标题）、`body` 14/22 400（对话/Markdown/OpenUI，**One Reading Size Rule**：MD h1 18/26、h2 16/24、h3–h6 14/22 600，不小于正文）、`md` 15/26（运行/评估/记忆/插件详情既有正文）、`label` 13/20 400/500（**13/20 UI Rule**，默认控件与界面档）、`meta` 12/16（徽章/时间戳/表头；11px 仅高密度只读）、`mono` 12/20。
- **Spacing & Icons：** 节奏 `4/8/12/16/20/24px`；lucide 默认 16px / `strokeWidth 1.75`（`App.tsx` 统一设置）；1px 边框、2px 页签线与焦点轮廓，不借新增 border 改尺寸。圆角：card/bubble 12、dialog 16、popover/menu/select 10、composer 14、button/input/item/icon 8、tag/badge 6、checkbox 4、pill 9999。

## Layout & Gridlines

- **Page Shell：** 非 chat 内容区 `px-6 pb-6`（24px 内容轴），`Page` 纵向 flex（gap 16）含常驻 `PageTopbar`（gap 12、`PageHeader` 最小高 48px、单 `h1`、`PageToolbar` gap 8）+ 滚动 `PageBody`（区块间距 24、卡片网格只留 `pt-2` 不加横向 `px-*`）。每屏一主任务，页头至多一主操作 + 一高频次操作，其余进「更多」；窄桌面表格只在自身容器横滚。
- **Gridlines：** 展开侧栏盒 8 / 标题 16 / 图标中心 24 / 标签 42（`CommandPalette` 同轴）；Line 页签首字 0、`gap-4`；`DialogShell` 左右轴 20；`Card`/`PageSection`/`PageHeader`/`HistoryHeader` 末尾透明 `ghost`/`link` 按尺寸容器层回拉（`icon -mr-2`、`icon-sm/xs -mr-1.5`、`default/sm -mr-2.5`）。
- **Workspaces：** 对话阅读轴 832px（外容器 880px），三栏从顶部并排（56px 头、成果栏 400px、历史 200–360px 记忆宽度），唯一 `AgentPicker` 随历史开合位于 `HistoryHeader` 或 `ChatTopBar`；资源中心两行工具区、默认 `cards` 视图（`ViewToggle` `cards|table` 进 URL）；运维/平台速览与次级配置统一入右侧 `InspectorSheet`（`sm 480`/`md 560`/`lg 640`）；角色权限矩阵保持双轴固定 + RHF/TanStack Table（受保护）；找专家页扇形「新建专家」与「创建数字分身」入口卡受保护（筛选空态时隐藏）。

## Elevation & Depth

- **One-Shadow Rule：** 浮层唯一双环 `shadow-overlay`（`0 0 0 1px rgba(0,0,0,.10), 0 8px 24px rgba(0,0,0,.12), 0 2px 6px rgba(0,0,0,.08)`，`shadow-md`/`shadow-lg` 映射此值）；Composer 三态阴影（默认/hover/聚焦 `shadow-composer-focus`）；内容卡两态 `--shadow-panel`（`0 0 0 1px rgba(0,0,0,.10), var(--shadow-sm)`）/ `--shadow-panel-hover`（`0 0 0 1px rgba(0,0,0,.20), 0 4px 16px -2px rgba(0,0,0,.09)`）；外壳展开/窄边与导航选中项无阴影。
- **共享卡片深度：** 所有业务卡片经共享 `Card` 或 `.cds-card-surface` 常驻纯白 `surface` + `--shadow-panel`（不叠额外边框/ring），hover 按三态契约（200ms `--ease-out-soft`）：`static` 无变化（表单详情/纯阅读/OpenUI）、`shadow` 默认只换 `--shadow-panel-hover` 不上浮、`lift` 换投影并 `translateY(-1.5px)` 仅用于整卡可点链接卡（如频道卡）。视觉反馈不赋予整卡点击/焦点语义；父容器留足 `pt-2` 绘制余量。
- **共享交互状态契约：** 连续行（表格/列表/树/导航/菜单）保持平面，hover 只换底色（`hover`/`sidebar-hover`/`accent`，150ms `--ease-out-soft`，菜单键盘高亮即时），表头/空态/无操作表关闭 hover；控件（Button/Toggle/TabsTrigger）只换底色/前景（Button 保留 `.cds-btn-squish` `scale(0.975)` 60ms）；输入与浮层不响应 hover 抬升。

## Components

- **Buttons / Tabs：** 按钮 32px（`sm 28`/`lg 36`），`default`/`solid` 白底细边 `fg` 字、`outline`/`secondary`/`ghost`/`plain`/`destructive` 各司其职；单层 2px 中性 `ring` + 2px offset。Segmented 页签 `#F0F0F0` 底 + `#E6E6E6` 当前项；资源胶囊轨道 `sunken` + 白 thumb；Line 页签透明底 + 2px `primary` 指示线。
- **Inputs / Overlays：** 输入白底 1px `input` 边、32px、13/20（composer 14/22）；聚焦单层暖灰边 `.cds-focus-glow`（不叠 2px ring）；invalid 单条 `danger` 边不叠第二层；仅真实禁用用 `sunken` 底 + `opacity 0.35`；checkbox/radio/switch 选中态聚焦 2px outline + 2px offset。Overlay（Menu/Select/Combobox/Popover/Dialog/Sheet/Toast）用 `shadow-overlay` + `.cds-overlay-enter`；Tooltip 反色 `fg` 底白字；Toast 焦点单层 2px `ring` outline。
- **Cards / Tables / Metrics：** 卡片 `Card`（`py-4`、子块 `px-4`、`CardTitle` 14/22，`sm` 13/20）；专家卡 `min-h-44`、40px 头像、无 CardFooter、工牌为透明 `DialogContent` 竖式证件（唯一石青装饰例外）。指标统一 `MetricCard`/`MetricGrid`（数值 24/32 500 `tabular-nums`）；卡片字段行统一 `RecordRows`。表格白底 1px `line`、表头 12px、单元格 13/20。消息用户气泡右对齐 `selected` 12px 胶囊（`.message-fade-up` 0.4s）；图表白底禁动画，首系列 `chart-runs`，其余灰阶+虚线，失败 `danger`。

### Empty states
- 全站空态统一用 `EmptyState`（Linear 极简流：无框居中留白 + 36px 细边图标块 + 14/22 标题 + 13/20 一句说明 + 单动作）；`PageNote` 仅用于已有内容页的内联提示/降级/刷新失败。
- **5 变体：** `stage`（首次无数据）、`filter`（筛选归零 + 可移除 `bg-chip` 条件 + 一键清除）、`clear`（正向清空 `success-soft`）、`permission`（权限门禁 `Lock`）、`idle`（待命态）。**4 尺度：** `page`、`section`、`panel`、`inline`（不画 36px 图标块）。页头已有同动作时空态降为 `outline sm`。

### Navigation
- 主侧栏 `sidebar #FAFAFA` + 右缘 1px `line`，展开 224px / 窄边 48px（悬停浮出 224px 预览带 `shadow-overlay`）+ 窄桌面 Sheet，详见 [DESIGN-SYSTEM §7](../../docs/DESIGN-SYSTEM.md#7-侧栏)。左上 32×32 `PanelLeftClose` 折叠按钮（`plain`）；展开条目 32px / 8px 圆角，窄边 32×32 `rounded-tag` 图标块；当前项 `sidebar-selected` 平面灰色胶囊（无白底无投影、`aria-current`）。
- 上下文切换：工作区（工作/构建）、个人中心（与专家协作/工作记录/账号三组七项）、运维（运维 4 项/平台 6 项）；「新建会话」仅在会话历史头，不在侧栏。底部独立通栏 1px `line` 之上依次为运维/返回工作区、通知（未读计数/角标）、独立退出登录（个人态），之下为 6 色头像账户 pill（工作区打开账户菜单 Popover，个人态直达资料）。

## Do's, Don'ts & Known Gaps

- **Do：** 平铺外壳、中性主操作、输入暖灰单层聚焦边、卡片 `surface` + `--shadow-panel` 三态 hover、连续行平面换底、`chart-runs` 仅图表、13/20 UI 与 14/22 阅读档。
- **Don't：** 禁止把 `chart-runs` 或石青用于普通 UI 动作/状态；禁止外壳渐变/圆角/阴影；禁止给输入叠 2px ring 或给非整卡可点元素套卡片上浮；禁止深色主题、硬编码色值、Markdown 标题小于正文或私改布局几何。
- **Known Gaps：** 输入默认发丝边 `rgba(0,0,0,.10)` 对白 1.25:1 低于 WCAG 2.2 SC 1.4.11 3:1（已接受限制，不宣称整页 WCAG AA 达标）；`control-boundary`（3.67:1 / 3.05:1）、聚焦暖灰边（3.59:1）、主按钮文字（14.52:1）与 `ring` 均满足对应对比度。
