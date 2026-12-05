# packages/web — 前端规则

> 根规则见 [../../AGENTS.md](../../AGENTS.md)，流程与门禁见 [../../docs/DEV-WORKFLOW.md](../../docs/DEV-WORKFLOW.md)，踩坑见 [../../docs/PITFALLS.md](../../docs/PITFALLS.md)。

## 视觉、布局与组件栈

- **仅桌面端、仅亮色**，不做移动端断点或触摸适配，保留窗口缩放与无障碍。
- **视觉权威**：[DESIGN.md](DESIGN.md)（Claude CDS 视觉与共享卡片深度）+ `src/styles.css` `@theme`；**布局/交互/无障碍/信息表达/动效规约**：[docs/DESIGN-SYSTEM.md](../../docs/DESIGN-SYSTEM.md)（改 UI 前必读 §9、§10、§11）。中性工作面 + 侧栏 `#FAFAFA` + 发丝边；石青仅限工牌装饰，主操作为白底中性按钮，链接/选区/焦点环用中性色，`chart-runs` 仅用于图表；禁硬编码 hex 与 `dark:`。
- **布局优先（§10）**：删掉标语、解释结构的辅助文案与重复标签；保留字段标签、格式约束、错误/风险与无障碍说明。
- **图标与骨架**：`lucide` 16px / `strokeWidth={1.75}` 由 `App.tsx` `LucideProvider` 统一设定，组件内不逐个传；页面骨架统一用 `src/components/page.tsx`（`Page`/`PageHeader`/`PageToolbar`/`PageSection`，每渲染状态恰好一个 `h1`）。
- **受保护入口**：**找专家页的扇形「新建专家」卡与「创建数字分身」卡为用户刻意保留，不得删除或合并到页头。**
- **共享卡片深度**：业务卡复用共享 `Card` 或 `.cds-card-surface`（常驻 `--shadow-panel`，hover 三态：`static` 无变化 / `shadow` 默认只换投影 / `lift` 换投影并上浮 1.5px 仅限整卡可点卡），不为视觉反馈加点击/焦点；卡片网格仅留纵向 `pt-2`。
- **组件栈（硬性）**：只用 shadcn/ui + `@ui-sdk/react`（子路径原生直连，不套封装层），禁 `@radix-ui` / `@base-ui`；`@ui-sdk/*` 版本只在根 `catalog` 精确 pin，使用前查阅 `packages/web/node_modules/@ui-sdk/react/docs/llms.txt`，升级按 [docs/SKILLS.md](../../docs/SKILLS.md#必须保留的项目适配) 执行；前端探测脚本用 `bun --cwd packages/web -e`。

## 表单、状态与层边界

- **表单**：平台多字段表单用 `src/lib/use-zod-form.ts`（`useZodForm` + RHF），约束从 `@agentport/shared` 派生，`defaultValues`/`reset` 含全部受控键；提交中禁用受影响字段与冲突操作，失败保留草稿，离开保护用 `useFormBlocker` 并由父层 `mutateAsync` + `finally` 结算；禁 `<form>` 嵌套。OpenUI 生成式表单走 `@openuidev/react-lang` 官方运行时，不接 RHF。
- **状态分工**：服务端 JSON 走 TanStack Query（集中在 `src/lib/api.ts` 与 `src/lib/queries.ts`）；URL 筛选/分页/tab 走 TanStack Router `validateSearch`（`routeTree.gen.ts` 自动生成勿手改）；跨组件非服务端交互状态走 Zustand（复用 `src/lib/chat-store.ts`，原子 selector + `useShallow`）；类名合并只用 `src/lib/cn.ts`；本地存储走 `src/lib/storage.ts`。
- **层边界**：禁 import `@agentport/{db,api,worker}` 与 `@agentport/core` 根入口；只用 `@agentport/shared`、`@agentport/contract` 与 `@agentport/core/{workspace,plugin-display,record}`。

## 验证

- 按改动面跑：`bun run --filter @agentport/web typecheck`、`build`、`lint:focus`、`lint:design`、`lint:contract`；OpenUI 改动加 `bun run openui:check`。

## UI 验收（硬性）

- 触及页面、组件、样式或令牌的改动，交付前必须用 `bun run visual:shots --full --route <路径>` 完成真实渲染多视口长图验收（跨多页重构先出单页确认），逐页核对无白屏/报错/横向溢出、单 `h1`、焦点键盘可达、视觉与 `DESIGN.md` + `styles.css` 一致；交付附验收记录（代码根、commit、路由、视口、截图目录；未截图明写原因）。
