# Agentport · 智能体平台 · 项目简报

> 状态：需求、选型与 M0–M6 落地记录。当前实现状态以 [ARCHITECTURE.md](ARCHITECTURE.md) 为准；本文保留历史结论与选型理由，早期「下一轮」项多数已在循环 1–9 完成。
> 最后更新：2026-11-20 按实际 manifest / lockfile 核对 §3、§10 的技术栈与运行版本；精确版本以 `package.json`、`bun.lock` 与镜像配置为准。原始诉求与历史决策保持原样。
> 项目名：**Agentport**（仓库与包名保持 `agentport`；对外展示名 **PACE**，见 [USER-STORIES.md](USER-STORIES.md)）
> 包前缀：`@agentport/*`
> 本文是该项目的唯一需求基线。项目改名后，本文继续有效；改名只影响仓库名与包名，不影响任何结论。

---

## 目录

| 章节 | 主题 |
|---|---|
| [0. 工作原则](#0-工作原则) | 并行、契约先行与整合验证 |
| [1. 原始诉求（逐条记录）](#1-原始诉求逐条记录) | 最初的项目诉求与后续修正 |
| [2. MCP 概念澄清](#2-mcp-概念澄清回答-14-的疑问) | Server / Client / Host 的分工 |
| [3. 技术栈](#3-技术栈) | 选型、用途与理由（版本指向唯一来源） |
| [4. 架构](#4-架构) | 仓库布局、运行时拓扑与 MCP 实现 |
| [5. 数据模型](#5-数据模型) | 核心表、频道、知识库与治理表 |
| [6. 智能体、文件定义与沙盒](#6-智能体文件定义与沙盒) | `.claude` 文件定义、沙盒与镜像 |
| [7. Redis 与 BullMQ](#7-redis-与-bullmq) | 队列设计、Redis 与 Valkey |
| [8. 安全基线](#8-安全基线) | 主要风险与措施 |
| [9. 日志与可观测性](#9-日志与可观测性) | pino、关联字段、审计与健康检查 |
| [10. 部署与本地运行](#10-部署与本地运行) | compose、本地开发与镜像构建 |
| [11. 里程碑](#11-里程碑) | M0–M7 交付记录 |
| [12. 待确认项](#12-待确认项) | 尚未闭环的产品与运行问题 |
| [13. 已核实事实与修正记录](#13-已核实事实与修正记录) | 被推翻的结论与正确做法 |
| [14. 会话连续性](#14-会话连续性) | 改名后的上下文恢复 |
| [15. M0 落地记录](#15-m0-落地记录2026-10-20) | 2026-10-20 的验证与踩坑 |
| [16. M1–M4 落地记录](#16-m1m4-落地记录2026-10-20) | 链路实测、ID 约定与踩坑 |
| [17. 信息架构与业务任务](#17-信息架构与业务任务2026-10-29) | 当前导航与页面行为契约 |
| [18. 账户、业务身份与权限矩阵](#18-账户业务身份与权限矩阵2026-10-31本工作树已实现未合入-main) | 业务身份、角色与隔离 |
| [附：参考链接](#附参考链接) | 官方文档与依赖站点 |

---

## 0. 工作原则

**并行处理是项目的工作原则。** 任何多步骤交付都先识别可并行部分，再按「接口契约先行 → 多条独立线并行 → 主会话统一整合」执行。

- 开始并行前由主会话固定接口契约（文件域、导出名、URL、Redis 键名），写入当轮任务记录（模板见 `docs/DEV-WORKFLOW.md` §3）；当前结构与数据流以 `docs/ARCHITECTURE.md` 为准。`docs/archive/IMPL-CONTRACTS.md` 是 M1–M4 的历史约定，不再约束当前代码。
- 并行单元使用独立子 agent；**不使用 Workflow 编排**。
- 每条线只改自己的文件；共享代码文件同样交给指定的单一写入子代理，主会话只定契约、整合与验证，不亲自编辑代码。
- 并行结束后由主会话跑 typecheck / build / lint / 真实运行，再逐条关闭 todo。

---

## 1. 原始诉求（逐条记录）

以下是用户在不同轮次中提出的原始要求，按提出顺序记录，不做删减。

### 1.1 项目定位

- 项目最初叫 `mcp-learn`，目的是学习 MCP 的完整链路。
- **后续修正**：不再定位为学习项目，而是**生产可用的智能体平台**。项目名待改。

### 1.2 MCP 相关

- 需要一个可以**把 HTTP 接口转成 MCP Server** 的能力。
- 也需要支持**来自配置的 MCP Server**（即用户填写已有的 stdio 命令或远程 URL）。
- 配置好之后，智能体页面可以使用这些 MCP Server。
- 需要**自建 MCP Client**，并把它引进智能体里。
- 智能体绑定 MCP Server 之后，可以直接调用其工具。
- MCP 相关配置最终**都以 `.mcp.json` 的形式落地**，适配 Claude Code 的规范。

### 1.3 三端划分

1. **前端**：Shadcn + Tailwind CSS，全部使用最新版本。
2. **后端**：Fastify + Zod。（后续已调整为 Bun + Hono + oRPC，见 §3）
3. **智能体**：Claude Agent SDK（Anthropic 官方）。
4. **数据层**：需要 ORM，要求轻量、当前热门。
5. **完整度**：技术栈要补齐，包括日志等，不能是临时项目。

### 1.4 页面

- 至少有一个**页面用来配置 MCP Server**。
- 用户不确定「该配 MCP Server 还是还要配 MCP Client」，需要项目给出明确答案。
- 后续追加（D-9）：知识库作为与专家/技能/连接器/插件并列的资源页签（`/knowledge`）。

### 1.5 智能体定义方式

- 使用 Claude Code 那种**文件定义**的方式：放在项目目录下的 `.claude` 相关配置中。
- 智能体定义需要支持**多个智能体**。
- `.mcp.json` 是智能体与 MCP Server 绑定的落盘形式。

### 1.6 沙盒

- 智能体运行需要 **Sandbox**。
- 每个 session 过来时，智能体在一个沙盒里跑。
- 需要确认 **microsandbox** 是否适合集成。
- 疑问：智能体定义和 Claude Agent SDK 是否需要放进沙盒里跑？是否需要打镜像？
- 疑问：多个智能体共用同一个镜像时，智能体定义文件如何**动态传导**进沙盒？

### 1.7 基础设施

- 平台会涉及 **Redis**、**BullMQ**。
- 本地要能跑起来，因此涉及 **Docker / Docker Compose**。

### 1.8 版本约束

- **严禁使用过时的老版本**。必须使用当前的新稳定版本（stable，不含 beta/rc）。

### 1.9 本轮的元需求

- 把以上全部原始诉求整理成文档放入项目，以免项目改名后丢失上下文。

---

## 2. MCP 概念澄清（回答 §1.4 的疑问）

MCP 生态只有三个角色，**用户只需要配置其中两个**：

| 角色 | 是什么 | 是否需要用户配置 |
|---|---|---|
| **MCP Server** | 提供 tools / resources / prompts 的进程或端点 | ✅ 需要 |
| **MCP Client** | 与某一个 server 建立的一条连接 | ❌ 不需要，是运行时对象 |
| **Host**（智能体） | 决定模型能看到哪些 server 的工具，并负责调用 | ✅ 需要（绑定关系） |

因此：

- 前端**只需**有 MCP Server 配置页 + 智能体绑定页。
- 但后端**必须**有一个自建 MCP Client，用途是：
  1. 「测试连接」：连接用户配置的 server，执行 `listTools()`，可选做一次 `callTool()`。
  2. 校验：把结果回显到页面，让用户立即知道配置是否正确。
- 没有这一步，用户无从判断自己填的命令/URL 是否正确，这在生产环境是不可接受的。

**结论：配置页面配 Server，不配 Client；Client 是后端的一个能力。**

---

## 3. 技术栈

本节只记录技术、用途与选型理由，不复制当前版本号；精确版本以根 `package.json`、各包 `package.json`、workspace catalog 与 `bun.lock` 的实际解析结果为准，镜像 tag/digest 以 `Dockerfile`、`docker-compose.yml` 与 CI 的实际引用为准。

### 3.1 语言与工程

| 用途 | 选型 | 备注 |
|---|---|---|
| 语言 | TypeScript | 当前 stable |
| 运行时 | Bun | `packageManager` 与 `engines.bun` 固定；api/worker/sandbox 都用 `bun` 启动 |
| 运行时基座 | Node.js（LTS） | 要求最新补丁版本，`engines` 约束以根 `package.json` 为准；容器镜像只作基座并复制 Bun 二进制 |
| 包管理 | Bun workspaces | 锁文件 `bun.lock`；脚本用 `bun run <script>` |
| Lint + 格式化 | Biome | 替代 ESLint + Prettier |
| 开发运行 | nodemon（由 Bun 执行） | api/worker 的 watch 包装；Bun 原生 watch 不等待 async 清理，故保留 nodemon，仅开发依赖 |
| 生产构建 | tsc | Bun 直接运行 `dist`，不引入打包器 |

### 3.2 前端

| 用途 | 选型 | 备注 |
|---|---|---|
| 构建 | Vite | — |
| 框架 | React | — |
| 样式 | Tailwind CSS（`@tailwindcss/vite`，无需 config 文件） | — |
| 组件 | shadcn/ui（`components.json` 已配，`style: ui-sdk-nova`；源码在 `components/ui`） | — |
| 交互原语 | ui-sdk（`@ui-sdk/react`） | 项目不直接依赖 Base UI / Radix |
| 消息滚动容器 | `@shadcn/react`（`message-scroller`） | 仅 `components/ui/message-scroller.tsx` 使用 |
| 路由 | TanStack Router（`@tanstack/router-plugin` 生成路由） | — |
| 服务端状态 | TanStack Query | — |
| 数据表格 | TanStack Table | 列顺序/显隐状态由 Table 持有，拖拽排序用 ui-sdk `createReorder` |
| 提及列表 | ui-sdk `createListbox` | `focus: 'virtual'` |
| 工具栏 | ui-sdk `@ui-sdk/react/toolbar` | — |
| 表单 | react-hook-form + `@hookform/resolvers` | — |
| 校验 | zod（与后端共享） | — |
| 客户端状态 | Zustand | — |
| 动效 | Motion | — |
| 图表 | Recharts | — |
| 源码编辑 | CodeMirror 6（按需加载） | `@codemirror/view` 等子包 |
| 智能体输出渲染 | Streamdown（含 `@streamdown/code`） | — |
| 生成式 UI | OpenUI：`@openuidev/lang-core`（后端）、`@openuidev/react-lang`（前端）、`@openuidev/cli`（生成 spec） | `@openuidev/react-ui` 仅作开发期契约对照（测试用） |
| 提示 | ui-sdk toast（`@ui-sdk/react/toast`） | — |
| 图标 | lucide-react | — |
| 流式 | 原生 `EventSource` | 无需额外库 |
| 本地访问 | Portless（开发期 `bun run dev` 分配域名） | — |

### 3.3 后端

| 用途 | 选型 | 备注 |
|---|---|---|
| HTTP 框架 | Hono（入口 `Bun.serve`） | — |
| RPC 契约 | oRPC contract-first | `@orpc/contract` / server / openapi / zod |
| Schema 校验 + 类型推导 | zod 4 + oRPC contract input | — |
| ORM | Drizzle ORM（`drizzle-orm/bun-sql`） | — |
| 迁移工具 | drizzle-kit | — |
| 数据库 | PostgreSQL | 镜像 `pgvector/pgvector:pg18`（基于 PostgreSQL 18，内置 vector 扩展） |
| PG 驱动 | Bun 原生 `SQL`（`createDb()` 返回 `{ db, client }`） | Bun 内置 |
| 连接上限 | Bun SQL `max`（`DB_POOL_MAX`，默认 10） | — |
| 日志 | pino | — |
| 日志美化（dev） | pino-pretty | — |
| 日志落文件 | 未引入（stdout + 容器日志） | — |
| 安全头 | `hono/secure-headers` | — |
| CORS | `hono/cors` | — |
| 限流 | `hono-rate-limiter` + RedisStore | — |
| 压缩 | `hono/compress` | — |
| 静态托管 | `hono/bun` 的 `serveStatic` | — |
| 鉴权 | Better Auth（`better-auth` + Drizzle adapter，会话存库，httpOnly cookie） | — |
| API 文档 | oRPC OpenAPI 3.1.1 + `@scalar/hono-api-reference`（`/api/openapi.json`、`/api/docs`，需登录） | — |
| 过载保护 | 未接入；`/health/live`、`/health/ready` 由 `http/health.ts` 自行实现 | — |
| Redis 客户端 | Bun 原生 `RedisClient`；BullMQ 用官方 `createBunRedisClient` | Bun 内置 |
| 队列 | BullMQ | — |
| 队列面板 | Bull Board（只读；`/api/ops/queues`，需 `operations.read`） | — |
| 队列遥测 | 不接 | — |
| 并发控制 | p-limit | — |
| ID | typeid-js | — |
| 副作用运行时 | effect | — |
| 进程内缓存 | lru-cache | — |
| HTML 解析 | Bun HTMLRewriter | — |

**为什么从 SQLite 改为 PostgreSQL**：上一轮建议 SQLite 是按「单机学习项目」判断的。引入 BullMQ worker 后，API 进程与 worker 进程会并发写同一份数据，SQLite 的单写者限制会成为真实瓶颈，而且队列本身又要求 Redis，基础设施复杂度已经上去了。PostgreSQL 18 与 Redis 8 都通过 compose 起，运维成本相当。Drizzle 的 schema 写法在两者间基本一致，但迁移文件不通用，越早切换成本越低。

**Drizzle 版本说明**：版本以 lockfile 为准；当时选 0.45.x 的理由见 §13 修正记录。

### 3.4 智能体与 MCP

| 用途 | 选型 | 备注 |
|---|---|---|
| Agent SDK | @anthropic-ai/claude-agent-sdk | — |
| MCP Server 实现 | @modelcontextprotocol/server | — |
| MCP Node 适配 | @modelcontextprotocol/node | — |
| MCP Client | @modelcontextprotocol/client | — |

> **包线警告**：MCP TS SDK 已经分化为 v2 包线（`@modelcontextprotocol/server` / `client`，实现 2026-07-28 规范）与旧的 v1 单包 `@modelcontextprotocol/sdk`。Agent SDK 内部 peer-depend 的是 v1。**两套不要混用**，项目里统一使用 v2；Agent SDK 与我们的 server 之间通过 stdio 进程边界通信，不存在类型冲突。

### 3.5 沙盒

| 用途 | 选型 | 说明 |
|---|---|---|
| 起步方案 | Docker Engine + Docker Compose | 以本机安装为准；本机由 Docker Desktop 提供，版本随其升级变动，不在文档里固定快照 |
| 容器控制 | 宿主 `docker` CLI（`spawn` argv） | — |
| 强隔离方案（未接入） | microsandbox（仅评估） | Apache-2.0，libkrun microVM，提供 TS SDK |
| Agent SDK 内置沙箱 | `options.sandbox` | SDK 自带；**不能**替代容器（见 §6.4） |

### 3.6 测试与交付

| 用途 | 选型 | 备注 |
|---|---|---|
| 后端功能测试 | `bun:test`（`bun run test` / `bun run test:sharded` → `scripts/test-backend.ts`，`--isolate`，7 文件、42 用例） | Bun 内置 |
| 前端验证 | `typecheck`、`build`、`visual:shots` 与 E2E（已移除 Vitest/jsdom 单测） | — |
| 覆盖率 | 未配置 | — |
| E2E | e2e（`e2e` + `@e2e-dev/web`，8 核心功能文件、15 用例；另保留 `tests/dev-data/*.e2e.ts`） | — |
| 集成测试 | 本地/CI service containers（未用 testcontainers）；每轮随机 PostgreSQL 库 + 临时 Redis 容器 | — |
| 容器化 | Dockerfile（多阶段）+ docker-compose.yml | — |
| CI | 本地 `bun run ci`（~30s，lint/typecheck/build/formal/openui:check/test，`ci:e2e` 追加 `e2e:suite`）；GitHub CI 已删除 | — |

> 精确版本以 `package.json`、`bun.lock` 与镜像配置为准；刷新用 `bun outdated --filter '*'`，升级流程见 [DEV-WORKFLOW §6](DEV-WORKFLOW.md#6-依赖升级)。

---

## 4. 架构

### 4.1 仓库布局

**包管理：Bun workspaces（`bun.lock`）。** 分层原则：**代码按依赖方向分层，进程按部署单元拆分**。层只能向下依赖，不能反向；进程之间只通过 PostgreSQL / Redis / HTTP 通信，不共享内存对象。

```
<repo>/
├─ package.json  bun.lock  biome.json  tsconfig.base.json
├─ .env.example  Dockerfile  docker-compose.yml
├─ docs/PROJECT-BRIEF.md           # 本文件
├─ data/                            # gitignore
└─ packages/
   ├─ shared/     @agentport/shared      # L0 纯类型与 zod schema，无运行时依赖
   ├─ core/       @agentport/core        # L1 领域逻辑：渲染工作区、MCP 定义、任务模型
   ├─ db/         @agentport/db          # L2 Drizzle schema + 迁移 + repo
   ├─ web/        @agentport/web         # L3 React SPA
   ├─ api/        @agentport/api         # L3 Bun.serve + Hono + oRPC 主进程
   ├─ worker/     @agentport/worker      # L3 BullMQ 消费者 + 沙盒生命周期
   └─ sandbox/    @agentport/sandbox     # L3 沙盒 runner/supervisor（镜像由根 Dockerfile 的 sandbox target 产出）
```

**依赖方向（强制）**：

```
shared  ◀── core ◀── db ◀── api
                     ◀── worker
shared  ◀── web
```

- `shared` 不能 import 任何东西（zod 除外）。
- `core` 只能 import `shared`。
- `db` 可以 import `core`、`shared`。
- `api` / `worker` / `web` 可以 import 下层，**彼此不 import**。
- `sandbox` 是独立产物，不参与 workspace 依赖（镜像内自包含）。

**为什么单独抽 `core` 和 `db`**：API 和 Worker 都要读 agent 配置、渲染工作区、写 run 状态。如果不抽出来，两边会各写一份，最后行为不一致。这两层是「多进程共享逻辑」的唯一入口。

**进程与层的对应关系**：

| 部署单元 | 对应包 | 职责 | 是否常驻 |
|---|---|---|---|
| `api` | `api` + `core` + `db` | HTTP、SSE、MCP 端点、配置 CRUD、入队 | 是 |
| `worker` | `worker` + `core` + `db` | 消费队列、创建/销毁沙盒、转发事件 | 是 |
| `web` | `web` | SPA，构建产物由 api 托管 | 否（静态） |
| `sandbox runner` | `sandbox` | 容器内常驻 supervisor + 每轮新 runner 执行 Agent SDK；容器按会话短期复用 | 是（同一会话容器，空闲 5 分钟回收） |

**MQ 的层定位**：BullMQ 是 `worker` 与 `api` 之间的**传输层**，不是业务层。业务层只定义「任务是什么」（`core` 里的 `AgentRunJob` 类型），`api` 负责生产、`worker` 负责消费。两边共享的只有 `shared` 里的 job schema，避免 producer/consumer 字段漂移。

**不引入的东西（明确记录）**：
- 不引入 monorepo 构建编排工具（Turborepo / Nx）。包只有 8 个，依赖方向是线性的，`bun run --filter './packages/*'` 足够。等构建时间成为问题时再评估。
- 不做独立的消息总线抽象层。BullMQ 直接用在 worker 里，换队列实现是极小概率事件。


### 4.2 运行时拓扑

```
浏览器 ──HTTP/SSE──▶ api (Bun.serve + Hono + oRPC)
                       │
                       ├─▶ PostgreSQL      配置、会话、消息、审计、知识索引（pgvector）
                       ├─▶ Redis           BullMQ 队列、限流、缓存
                       ├─▶ /mcp/:serverId  动态 MCP 端点（HTTP→MCP 的产物；含内置知识连接）
                       └─▶ /knowledge      知识原件与解析产物（api 写入、worker 读取的持久卷）

worker ──消费 agent-runs / knowledge-jobs──▶ Sandbox (容器/microVM)
   │                              │
   ├─▶ 知识任务：解析 → 分块 → embedding → 切版本（不进入沙盒）
   └─▶ 渲染工作区到宿主机卷 ──────┘ 挂载进沙盒
                                  └─▶ 容器内 runner → Agent SDK → claude CLI
                                        └─▶ MCP 工具调用 ──▶ api /mcp/:serverId
```

### 4.3 「HTTP 接口转 MCP Server」的实现方式

**不做代码生成，做运行时挂载。**

1. 用户在页面定义工具：`name`、`description`、HTTP method、URL 模板、参数 schema、鉴权方式。
2. 存进 `api_tools` 表。
3. API 侧用 `createMcpHandler(factory)` 暴露 `/mcp/:serverId`，factory 每次按 DB 定义构造 `McpServer` 实例并注册工具。
4. 工具执行时，`mcp/proxy.ts` 发出真实 HTTP 请求，把响应转成 `CallToolResult`。
5. 在 `.mcp.json` 里，这个 server 就是一个普通条目：

```json
{ "type": "http", "url": "http://host.docker.internal:3000/mcp/<serverId>" }
```

优点：

- 改工具定义立即生效，无需重新生成、无需重启子进程。
- 「测试连接」和智能体调用走**完全相同**的端点，因此测通即调通。
- 生成的是标准 MCP 端点，其他 host（Claude Code、其他客户端）也能直接连。

### 4.4 MCP Server 在 `.mcp.json` 中的统一表达

```jsonc
{
  "mcpServers": {
    "stdio-demo": { "command": "npx", "args": ["-y", "some-server"], "env": { "TOKEN": "…" } },
    "remote-api": { "type": "http", "url": "https://api.example.com/mcp", "headers": { "Authorization": "Bearer …" } },
    "crm-api":    { "type": "http", "url": "http://host.docker.internal:3000/mcp/<serverId>" }
  }
}
```

> 沙盒内访问平台用 `SANDBOX_API_URL`（默认 `http://host.docker.internal:3000`）；compose 已把它显式设为该值（见 §6.5）。

知识库也遵循同一官方表达：平台为每个知识库自动生成一个 `servers.kind='knowledge'` 的内部连接，运行时在 `.mcp.json` 里写成标准 `http` 条目（`/mcp/<serverId>` + run 短期 token）。这个 kind 只存在于数据库与读路径，**不进入用户可提交的 `serverInputSchema`**，因此不能通过创建/导入伪造，也不出现在 `/api/servers` 列表。知识正文、索引和 Wiki 都是平台内容资源，不写进 `.claude/` 目录。

---

## 5. 数据模型

```sql
servers(
  id text pk                 -- TypeID，如 srv_/agt_/run_,
  name text unique,
  kind text check (kind in ('stdio','http','generated','knowledge')),  -- knowledge 仅平台内部写
  config jsonb,              -- command/args/url/headers 等非敏感字段
  secrets_encrypted text,    -- AES-256-GCM：env、Authorization 等
  created_at timestamptz,
  updated_at timestamptz
)

api_tools(
  id text pk                 -- TypeID，如 srv_/agt_/run_,
  server_id text fk          -- TypeID,
  name text,
  description text,
  method text,
  path_template text,
  input_schema jsonb,        -- JSON Schema（由 zod 生成）
  unique (server_id, name)
)

agents(
  id text pk                 -- TypeID，如 srv_/agt_/run_,
  slug text unique,          -- 目录名，用于 workspaces/<slug>/；'assistant' 为平台默认助手保留
  name text,
  is_default boolean not null default false,  -- 平台默认助手「通用助手」
  model text,
  system_prompt_md text,     -- 渲染为 CLAUDE.md
  allowed_tools jsonb,       -- 例如 ["mcp__crm-api__*"]
  disallowed_tools jsonb,    -- 显式拒绝的工具名，默认空；平台默认在代码中
  visibility text not null default 'private',  -- private | organization；organization 只对已发布、启用、未归档、未软删除的专家生效
  tags jsonb not null default '[]',            -- 字符串数组，用于发现与筛选
  archived_at timestamptz,   -- 归档：不删除数据，仅从默认列表与搜索隐藏
  deleted_at timestamptz,    -- 软删除：保留会话、消息、绑定与工作区目录，可恢复
  max_turns int,
  max_budget_usd numeric,
  monthly_budget_usd numeric,  -- 可空；null 表示不限，当月花费达上限拦截 chat/频道/平台 MCP/定时/记忆审核（eval 不拦截但花费计入）
  budget_alert_ratio numeric not null default 0.800,  -- 当月花费达上限的该比例时向负责人投递站内预算通知
  timeout_ms int,
  published_version int,     -- 线上指针：run 准入时固定的 agent_versions.version；null 表示按 live 表执行
  published_at timestamptz,
  created_at timestamptz,
  updated_at timestamptz
)
-- partial unique index agents_single_default_idx on (is_default) where is_default = true
-- 只保证至多一个默认；恰好一个由 buildApp 启动时独立执行的幂等播种 ensureDefaultAssistant 保证
-- index agents_visibility_idx (visibility)；partial index agents_archived_idx (archived_at) where archived_at is not null
-- CHECK：visibility in ('private','organization')；tags 为字符串数组

agent_versions(
  id text pk,                -- TypeID（av_）
  agent_id text fk cascade,
  version int,
  snapshot jsonb,            -- Agent 配置（含 serverIds / skillIds）
  definition jsonb,          -- 完整 AgentDefinition：配置、规则、输出风格、工作流、Hooks、记忆策略，及服务器配置/技能正文与文件/插件文件/子智能体 publishedVersion/运行环境 versionId 的完整快照；旧快照可空
  note text,
  created_at timestamptz,
  unique (agent_id, version)
)

agent_servers(agent_id text, server_id text, primary key (agent_id, server_id))

agent_favorites(
  business_id text,          -- 收藏按业务身份隔离
  agent_id text fk cascade,
  created_at timestamptz default now(),
  primary key (business_id, agent_id)
)
-- index agent_favorites_business_idx (business_id)

skills(
  id text pk,
  slug text unique,
  name text, description text, body text, metadata jsonb,
  license text, compatibility text,  -- SKILL.md frontmatter 原样保留
  source_id text unique,     -- 市场来源 owner/repo/skill；内部技能为 null
  owner_business_id text,
  status text not null default 'published',  -- draft | pending | published | rejected
  submitted_at timestamptz,  -- 提交审核时间
  reviewed_at timestamptz,
  reviewed_by text,
  review_note text,          -- 驳回原因
  created_at timestamptz, updated_at timestamptz
)
-- index skills_status_updated_idx (status, updated_at)；CHECK status in ('draft','pending','published','rejected')

conversations(
  id text pk,
  agent_id text fk,
  title text,
  created_at timestamptz,
  data_domain_restricted boolean not null default false,
  provider_destination text nullable
)

messages(
  id text pk                 -- TypeID，如 srv_/agt_/run_,
  conversation_id text fk    -- TypeID,
  role text,
  content jsonb,             -- 原始 assistant/user 消息块
  run_id text,               -- 关联同一次 agent run
  created_at timestamptz
)

agent_runs(
  id text pk                 -- TypeID，如 srv_/agt_/run_,
  conversation_id text,
  agent_id text,
  status text,               -- queued|running|succeeded|failed|cancelled|timeout
  session_id text,           -- Agent SDK session id
  sandbox_id text,
  eval_run_id text,          -- 评估用例运行的父 eval_runs.id；外部触发为 null
  schedule_id text,          -- 定时触发的来源 agent_schedules.id；普通与频道运行为 null
  retry_of_run_id text,      -- 手工重试来源 run id；非重试为 null（唯一）
  agent_version int,         -- 准入时固定的线上版本；null 表示按 live 表执行的历史行或夹具
  definition_snapshot jsonb, -- 该次 run 使用的完整 AgentDefinition
  server_ids jsonb,          -- 准入时固定本轮可访问的 MCP server id 集合；null 为旧行回退 live 绑定；worker 按实际渲染并集覆盖
  started_at timestamptz,
  ended_at timestamptz,
  error text,
  cost_usd numeric,
  turns int
)

agent_schedules(
  id text pk,
  agent_id text not null fk cascade,
  name text not null,
  created_by text not null,
  execute_as_business_id text not null,
  cron text not null,
  timezone text not null default 'Asia/Shanghai',
  missed_policy text not null default 'skip',
  prompt text not null,
  enabled boolean not null default true,
  last_run_at timestamptz,
  next_due_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
)

run_feedback(
  id text pk,                -- TypeID（rfb_）
  conversation_id text not null, -- 外键 conversations，级联删除
  run_id text not null,      -- 外键 agent_runs，级联删除
  message_id text,           -- assistant 消息锚点，可空；消息删除时置 null
  output_path text,          -- 成果固定版本锚点；与 output_sha256 同时为空或同时有值
  output_sha256 text,        -- 提交时实际读取该版成果的 sha256
  decision text not null check (decision in ('accepted','rejected')),
  rating smallint check (rating is null or (rating >= 1 and rating <= 5)),
  comment text not null default '',
  reason text not null default '', -- 退回原因
  eval_case_id text,         -- 转评测用例后回写，可空；用例删除时置 null
  created_by text not null,
  created_at timestamptz not null default now()
)

eval_runs(
  id text pk,
  agent_id text fk cascade,
  status text,                  -- running|succeeded|failed|cancelled
  agent_version int,            -- 评测固定使用的版本
  definition_snapshot jsonb,    -- 批次内每条 case 共用的完整定义
  resource_versions jsonb,      -- 绑定资源的 id/name/updatedAt 指纹
  created_by text not null,
  created_at timestamptz not null default now()
)

audit_log(
  id text pk                 -- TypeID，如 srv_/agt_/run_,
  actor text,
  action text,               -- mcp.test | mcp.call | agent.run | config.update
  target text,
  input_digest text,         -- 只存摘要，不存原文
  detail jsonb,              -- 可读结构化明细（策略 from→to 等），可空并入链
  status text,
  duration_ms int,
  request_id text,
  created_at timestamptz,
  chain_seq bigserial,       -- 链顺序
  prev_hash text,            -- 上一条 hash，首条为 null
  hash text                  -- 本条内容与 prev_hash 的 SHA-256
)

notifications(
  id text pk                 -- TypeID（ntf_）
  business_id text not null, -- 接收人业务身份，只按本人隔离
  kind text check (kind in ('approval','question','run_failed','schedule_failed','budget_alert')),
  title text not null,
  body text not null,
  link text not null,        -- 站内跳转路径
  source_id text not null,   -- 生产者的幂等来源键
  read_at timestamptz,       -- null = 未读，即页面「待办」
  created_at timestamptz not null default now()
)
-- unique (business_id, kind, source_id)：同一接收人的同一事件只投递一次
-- index (business_id, created_at, id)；partial index (business_id, created_at) where read_at is null
```

`agent_schedules.timezone` 为有效 IANA 时区，cron 按任务时区解析；`missed_policy` 取 `skip`（跳过错过计划）或 `run_once`（恢复时至多补一次）。API 返回可读 `description` 与 BullMQ 的真实下一次计划时间；库中 `next_due_at` 不参与调度计算。`agent_runs.schedule_id` 同时用于任务执行历史、重试归属与失败通知。历史默认最近 20 条、最多 50 条，包含状态、时间、耗时、错误分类与费用；仅 failed/timeout 可重试，重试重新经过启用、预算与去重准入，并写 `schedule.retried` 审计。补跑认领比较原计划时间，记录当前时间，防止周期同步重复补跑；停机扫描与补跑由 worker 对账执行，同一错过计划至多补一次。

专家区分编辑态与发布态：`agents` 及子表保存当前编辑态，保存仍生成 `agent_versions` 快照；`agents.published_version` / `published_at` 是线上指针，为空表示历史行或夹具按 live 表执行。所有 run（聊天、频道、定时、平台 MCP、记忆审核）在准入时固定发布版本，worker 按该版本的 `definition` 渲染与执行；版本详情返回完整定义，回滚据此恢复子表。评测 run 固定 `agent_version` 与 `resource_versions`，`target` 为 `published` 或 `draft`，草稿目标使用当次编辑态快照做发布前回归。

频道模式 M1 的四张表与 M2 的可空来源关联（已有私有对话行不改写）：

```sql
channels(id text pk, name text, description text nullable, created_by text,
         archived_at timestamptz nullable, created_at timestamptz, updated_at timestamptz)

channel_members(channel_id text fk cascade, business_id text,
                role text check in (owner,admin,member,viewer) default member,
                last_read_seq bigint default 0, created_at timestamptz,
                primary key (channel_id, business_id))

channel_agent_bindings(channel_id text fk cascade, agent_id text fk agents cascade,
                       conversation_id text fk conversations set null,
                       status text check in (active,disconnected) default active,
                       context_seq bigint not null default 0,
                       auto_wake_on_all boolean default false, added_by text,
                       created_at timestamptz, unique (channel_id, agent_id))

channel_messages(id text pk, channel_id text fk cascade, seq bigserial,
                 kind text check in (human,agent,system),
                 author_business_id text nullable, agent_id text nullable, run_id text nullable,
                 body text, client_message_id text nullable, source_message_id text nullable,
                 attachments jsonb nullable,  -- [{id, filename, mimeType, size, sha256}]
                 created_at timestamptz)
-- 索引 (channel_id, seq)；partial unique (channel_id, client_message_id) where client_message_id is not null
-- partial unique (source_message_id) where source_message_id is not null

channel_wakes(id text pk,  -- 派生 ID：channel_message_id:agent_id
              channel_id text fk cascade, channel_message_id text fk cascade,
              agent_id text fk cascade,
              status text check in (pending,dispatching,enqueued,skipped,failed) default pending,
              attempts int not null default 0, next_attempt_at timestamptz not null default now(),
              claimed_at timestamptz nullable, last_error text nullable,
              created_at timestamptz not null default now(), updated_at timestamptz not null default now()
              )
-- 索引 (channel_message_id, agent_id) 普通索引、去重由派生主键承担；(status, next_attempt_at)；agent_runs partial unique
-- (channel_id, channel_trigger_message_id, agent_id) where channel_id is not null

run_instructions(id text pk,  -- rin_
                 run_id text fk agent_runs cascade,
                 channel_message_id text fk channel_messages cascade,
                 body text not null, created_by text not null,
                 created_at timestamptz not null default now(),
                 delivered_at timestamptz nullable)
-- unique (run_id, channel_message_id)；index (run_id, delivered_at)

-- M2：只新增可空列，私有对话 channel_id 保持 null
conversations.channel_id text nullable fk channels(id) on delete cascade
-- partial unique (channel_id, agent_id) where channel_id is not null
messages.channel_message_id text nullable
agent_runs.channel_id text nullable
agent_runs.channel_trigger_message_id text nullable
-- agent_runs.trigger CHECK 加入 channel

-- M3：审批挂频道与批准人；关闭复用 channels.archived_at
approval_requests.channel_id text nullable fk channels(id) on delete cascade
approval_requests.approved_by_business_id text nullable
approval_requests.denied_at timestamptz nullable
approval_requests.denied_by_business_id text nullable
approval_requests.arguments_summary jsonb nullable
approval_requests.authorization_expires_at timestamptz nullable
approval_requests.expired_at timestamptz nullable
approval_requests.decision_hash text nullable -- run 与 OpenUI 审批判定；历史旧行可为 NULL
approval_requests.superseded_at timestamptz nullable -- 已被新判定或新请求替代，不再可决策
-- 未作废 run 审批唯一 (run_id, server_id, tool_name, decision_hash)；OpenUI 审批唯一 approval_requests_openui_idx (conversation_id, server_id, tool_name, decision_hash) where run_id is null
```

人发消息只写一条频道时间线；显式 `mentions` 与 opt-in `mentionAll` 才唤醒 agent，`mentionAll` 只命中 `auto_wake_on_all=true`、active 且专家已启用的绑定，解析后合计最多唤醒 5 个（`CHANNEL_MAX_WAKE_AGENTS`），超限整条消息拒绝且不落库；频道设置可逐个绑定开关「响应 @all」，频道输入区「通知全部（N）」发送前确认并显示影响人数，未开启的绑定不会被 @all 唤醒；频道消息列表首屏取最新一页，`before` 游标加载更早消息。每个 `(channel_id, agent_id)` 复用一个 lane，lane 内的 user message 指向来源频道消息，run 也记录频道与触发消息。准入按绑定的 `context_seq` 增量拼入频道上下文：只取游标之后、触发消息之前的 human/agent/system 消息，最多最新 20 条，前缀（含分隔与省略提示，不含当前消息）不超过 8000 字符，超限从最早整条丢弃并标注「更早的消息已省略」；准入只读取游标，不推进。没有新消息时保持原 content 不变，不新增频道消息。游标只在 run 被确认执行后（消息持久化事务内）推进到触发消息 seq，旧消息重放不回退，queued 取消与入队失败不吞上下文。频道 run 不投影也不注入触发者的个人记忆。助手回复与 `channel_messages` 投影同事务写入，可重试中间尝试不投影到频道；最终回复投影由 `source_message_id` 唯一索引去重。lane 首次创建者仅供溯源，频道成员角色与 active 绑定决定执行准入；私有会话列表和搜索排除 lane。频道关闭后 `postMessage` 与 `admitChatRun` 在频道行锁内拒绝新消息与新 run。审批行以 `approved_at` 或 `denied_at` 记录终态（二者互斥，不设 `expired` 持久状态机）；私有 run 的批准与拒绝经 `POST /api/runs/:id/approve|deny`、`runs.approve` 权限并按 `approvalId` 提交；频道审批已支持批准与拒绝，经 `POST /api/channels/:id/approvals/:approvalId/approve|deny`，由频道 owner/admin 或触发该 run 的 member 操作，viewer 不可。

频道附件与私聊附件共用同一套入口校验（扩展名映射、规范 base64、大小、文件签名、文本 UTF-8），字节存 `WORKSPACES_DIR/_channel-inputs/<channelId>/<messageId>/`，消息只保存元数据；落库失败、幂等重放或任何非 ok 结果都会删除本次目录。下载入口按频道成员与消息归属一次校验，不存在统一 404。wake 新建 run 时把附件元数据写进 lane 用户消息，并在入队前复制字节到该 lane 的 `conversation-inputs`（不硬链），使 `/mnt/inputs` 与附件清单生效；复制失败按入队失败处理。消息保留期删除频道消息后，worker 同步清理宿主附件目录，失败只告警。

运行中追加指令：同一 agent 在频道已有 queued/running run 时，新的无附件 @ 消息写入 `run_instructions` 并把唤醒标记为 enqueued，不新建 run、不写忙碌提示；worker 每 500ms 把未送达指令经 supervisor 写入 runner，runner 把它们作为 `priority:'now'` 的用户消息继续送入同一个 SDK 会话，发送成功才标记 `delivered_at`。带附件的新消息仍按忙碌 lane 跳过。run 终态时未送达的指令会把对应 wake 重新置为 pending，由 sweeper 重新建立 run；基础设施重试前清空 `delivered_at` 以重新投递。

人工交接：`POST /api/channels/{id}/handoffs` 由成员显式发起（viewer 不可），要求目标为频道内 active 且已启用的绑定、来源 run 为调用者可读的任意频道 run 或私有会话 run（服务端支持跨频道/跨会话交接，频道 UI 仅在当前频道 run 详情提供入口）且已结束。服务端生成一条 @ 目标智能体的 `human` 消息，包含来源智能体、run ID、来源 run 的频道触发消息正文（私有 run 取首条用户消息）、最近回复、成果路径与可选备注；可识别且不超限的最多 5 个成果文件转为频道附件，其余仅列路径。目标智能体有活跃 run 时交接直接拒绝，不写消息也不写附件。交接必须由用户点击确认，agent 不能自动触发。

模型供应商与安全运营（迁移 0093 至 0097）：

```sql
model_providers(
  id text pk, name text unique not null, protocol text not null default 'anthropic'
    check (protocol = 'anthropic'), base_url text not null,
  credential_encrypted text not null, models jsonb not null default '[]',
  priority int not null default 100 check (priority >= 0),
  enabled boolean not null default true,
  monthly_budget_usd numeric(14,4) check (monthly_budget_usd is null or monthly_budget_usd >= 0),
  alert_ratio numeric(4,3) not null default 0.800 check (alert_ratio between 0 and 1),
  last_error text, last_error_at timestamptz, last_success_at timestamptz,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
)
-- index (enabled, priority)

provider_request_logs(
  id text pk, run_id text, provider_id text not null fk model_providers restrict,
  model text, status_code int, error_kind text
    check in ('network','timeout','rate_limit','auth','upstream','content_blocked'),
  duration_ms int not null, upstream_request_id text, failover_from_provider_id text,
  created_at timestamptz not null default now()
)
-- index (provider_id, created_at)、(run_id)、(created_at)

content_policies(
  id text pk, name text not null, description text not null default '',
  direction text check in ('inbound','outbound'),
  action text check in ('block','redact','require_approval'),
  match_type text check in ('keyword','regex','secret','pii'), pattern text not null,
  case_sensitive boolean not null default false, agent_id text nullable,
  priority int not null default 100 check (priority >= 0),
  enabled boolean not null default true, version int not null default 1 check (version >= 1),
  created_by text not null, created_at timestamptz, updated_at timestamptz
)
-- index (direction, enabled, priority)
-- action=require_approval 仅用于入站；出站策略只允许 block/redact

policy_events(
  id text pk, policy_id text nullable fk content_policies set null,
  policy_name text not null, policy_version int not null,
  direction/action/source_kind text check, source_id text not null,
  run_id text, channel_id text, actor text, match_digest text not null,
  snippet text not null, destination text, created_at timestamptz
)
-- index (created_at)、(run_id)、(policy_id, created_at)

policy_approvals(
  id text pk, policy_id text nullable fk content_policies set null,
  policy_name text not null, policy_version int not null, source_kind text check,
  source_id text not null, run_id text, channel_id text, payload_hash text not null,
  destination text, status text not null default 'pending'
    check in ('pending','approved','rejected','expired'),
  requested_by text not null, requested_at timestamptz not null default now(),
  decided_by text, decided_at timestamptz, expires_at timestamptz not null,
  note text, consumed_at timestamptz
)
-- index (status, expires_at)、(requested_by, payload_hash)

violation_cases(
  id text pk, policy_id text nullable fk content_policies set null,
  policy_name text not null, event_id text, run_id text,
  subject_kind text check in ('user','agent','channel'), subject_id text not null,
  severity text check in ('low','medium','high'),
  status text not null default 'open' check in ('open','investigating','resolved','dismissed'),
  assignee_business_id text, summary text not null, resolution text,
  created_at timestamptz, updated_at timestamptz
)
-- index (status, created_at)、(assignee_business_id)

tool_approval_policies(
  id text pk, agent_id text nullable fk agents cascade,
  server_id text nullable fk servers cascade, tool_id text nullable fk api_tools cascade,
  role text nullable check (null 或 platform:<role id>|agent:owner|agent:maintainer
    |agent:user|channel:owner|channel:admin|channel:member|channel:viewer
    |service:system|service:mcp),
  http_method text nullable,
  path_template text nullable,
  approval_mode text not null check in ('allow','ask','deny'),
  enabled boolean not null default true, version int not null default 1,
  created_by text not null, created_at timestamptz not null default now(),
  updated_by text not null, updated_at timestamptz not null default now()
)
-- index (enabled, server_id, agent_id)；选择器为空表示该维度不限制

agent_runs.provider_id text nullable fk model_providers set null
agent_runs.served_provider_id text nullable fk model_providers set null
agent_runs.provider_failovers int not null default 0 check (provider_failovers >= 0)
platform_settings.slo_enabled boolean not null default true
platform_settings.slo_window_minutes int not null default 60 check (between 5 and 1440)
platform_settings.slo_run_success_target numeric(4,3) not null default 0.950 check (between 0 and 1)
platform_settings.slo_run_p95_latency_ms int not null default 120000 check (> 0)
platform_settings.slo_queue_oldest_wait_ms int not null default 60000 check (> 0)
platform_settings.slo_provider_error_rate_target numeric(4,3) not null default 0.050 check (between 0 and 1)
-- 新增权限：models.read/manage、security.read/manage（platform）；错误码 CONTENT_BLOCKED 403、CONTENT_APPROVAL_REQUIRED 409
```

知识库是一组独立的内容表，不挂在专家定义下（字段契约见 [ARCHITECTURE.md §6.1](ARCHITECTURE.md#61-存储与数据模型)）：

```sql
knowledge_bases      (id, slug unique, name, description, status, server_id unique fk,
                      embedding_profile_id fk, rerank_profile_id fk, asr_profile_id fk nullable,
                      settings jsonb)
knowledge_folders    (id, base_id fk, parent_id fk, name, path)          -- 物化路径 /a/b
knowledge_tags / knowledge_document_tags (origin manual|auto)          -- 文档标签
knowledge_base_pins  (business_id, base_id fk on delete cascade, pinned_at) -- 按用户维度的列表置顶
knowledge_documents  (id, base_id, folder_id, title,
                      source_type check in (upload,url,feishu_wiki,feishu_drive,gitlab,github,feed,manual,
                        lark_wiki,lark_drive,notion,confluence,yuque,dingtalk,ima,seafile,nextcloud),
                      content_kind document|faq|wiki, source_id, source_connection_id,
                      source_url, source_path, mime_type, size_bytes, status,
                      disabled_reason check (manual,source,range,remote), current_version_id,
                      summary, summary_status none|pending|generating|ready|failed,
                      summary_version_id, summary_generated_at, summary_error,
                      content_hash, metadata, last_synced_at)
knowledge_document_versions (id, document_id, version, blob_sha256, markdown_sha256,
                      original_filename, mime_type, size_bytes, source_revision,
                      origin source|manual|faq|wiki, parent_version_id, metadata, faq,
                      parse_status, page_map, images, embedding_profile_id)
knowledge_chunks     (id, base_id, document_id, version_id, folder_id, ordinal, parent_ordinal,
                      index_role leaf|parent, kind text|table|image, heading,
                      content, search_text, search_vector generated, embedding vector(1024),
                      enabled, edited_by_user, page_from, page_to, locator, token_count, metadata)
knowledge_sources    (id, base_id, type check in (feishu_wiki,feishu_drive,gitlab,github,feed,
                        lark_wiki,lark_drive,notion,confluence,yuque,dingtalk,ima,seafile,nextcloud),
                      name, config, secrets_encrypted, status, sync_cron, cursor,
                      last_sync_at, last_sync_status, last_error)
knowledge_source_ranges (id, source_id, kind check in (wiki_space,wiki_node,drive_folder,gitlab_project,
                      github_repo,feed,notion_page,notion_database,notion_data_source,
                      confluence_space,confluence_page,yuque_repo,dingtalk_workspace,dingtalk_node,
                      ima_kb,seafile_repo,nextcloud_path), external_id, ref, paths, enabled)
knowledge_document_source_ranges (document_id fk, range_id fk, pk(document_id, range_id))
knowledge_sync_runs  (id, source_id, status, started_at, ended_at, cursor_before, cursor_after, stats, error)
knowledge_sync_items (id, sync_run_id fk, source_id fk, range_id fk, external_id, document_id fk,
                      status failed|skipped, code, message, retryable)
knowledge_jobs       (id, type check in (ingest,reindex,sync,source_probe,wiki_generate,summary,tag_generate,cleanup),
                      base_id, document_id, source_id, status, step, progress, attempts,
                      error, result, payload)     -- BullMQ jobId = id
knowledge_model_profiles (id, kind embedding|rerank|asr, name, endpoint_url, model, dimensions,
                      embedding_protocol openai|cohere_v2, image_input_enabled,
                      secrets_encrypted, enabled)
knowledge_wiki_pages / knowledge_wiki_versions / knowledge_wiki_sources
                      -- pages 含 parent_id/position 主题目录；versions 记录生成来源；sources 关联页面引用
```

`source_id` 是外部条目的稳定 ID（worker 写入时形如 `<来源连接 ID>:<源端 ID>`，源端 ID 按类型使用飞书 token、GitLab/GitHub `project:ref:path`、`feedURL:itemId`、Notion page、Confluence page、语雀 doc ID、钉钉 node ID、IMA kb/media、Seafile repo+路径哈希、Nextcloud `oc:id`）；`upload`/`manual` 为空，身份只按 ID 匹配而不是标题。来源归属以 `source_connection_id` 与 `knowledge_document_source_ranges` 为准；`disabled_reason` 区分 manual/source/range/remote，source/range/remote 只能由后续成功同步重新证明权限后恢复。飞书/Lark 的 `appId` 放在 `knowledge_sources.config`，`appSecret` 只在 `secrets_encrypted`。

`search_vector` 是 `to_tsvector('simple', search_text)` 的生成列（应用只写 `search_text`）；embedding 固定 1024 维且只对 `kind='embedding'` 生效，`rerank`/`asr` 的 `dimensions` 必须为 null，ASR profile 固定 openai 协议且不允许图片输入。业务实体主键同样用 TypeID（`kb_`、`kdoc_`、`kdv_`、`kchk_`、`ksrc_`、`kjob_` 等）；`knowledge_document_tags`、`knowledge_document_source_ranges` 与 `knowledge_wiki_sources` 是纯关联表，不单独生成 ID。

---

## 6. 智能体、文件定义与沙盒

### 6.1 文件定义方式

每个智能体在宿主机有一个工作区：

```
workspaces/<agent-slug>/
├─ .mcp.json                    # 绑定关系 + server 配置
├─ CLAUDE.md                    # 由 agents.system_prompt_md 渲染
└─ .claude/
   ├─ agents/<agent-slug>.md    # YAML frontmatter: name/description/tools/model
   └─ settings.json             # 可选：项目级权限
```

渲染流程：DB 是编辑来源 → 每次运行前由 `packages/core/src/workspace.ts` 渲染 → 文件是交给 Agent SDK 加载的唯一运行投影。

以下为早期受限运行示例，不代表当前全部能力；其中内置工具禁用尤其不代表当前默认，Bash 默认启用。当前工具路径、原生记忆、成果与澄清接入以 `packages/sandbox/src/runner.ts`、`docs/ARCHITECTURE.md` §3 为准。新建智能体默认 `default`，显式 `dontAsk` 保留其拒绝交互语义。

调用方式：

```ts
query({
  prompt,
  options: {
    cwd: workspaceDir,
    settingSources: ['project'],           // 必须含 project，.mcp.json 才会被加载
    // strictMcpConfig 保持默认 false：设为 true 会忽略 .mcp.json
    env: { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
    abortController,
    maxTurns,
    maxBudgetUsd,
    permissionMode: 'dontAsk',
    disallowedTools: ['Bash','Read','Write','Edit','Glob','Grep','NotebookEdit','WebFetch','WebSearch','Agent','TaskStop'],
    allowedTools: ['mcp__*'],
    includePartialMessages: true,
  },
})
```

**权限要点**：
- `allowedTools` 只是「自动批准」，不限制。
- 真正的限制来自 `disallowedTools` 里的裸工具名，它会把这些工具从上下文里移除。
- `permissionMode: 'dontAsk'` 下 `canUseTool` 不会被调用；要逐次拦截必须用 `PreToolUse` hook。

### 6.2 是否把 Agent SDK 放进沙盒

**是。整个 runner（含 Agent SDK 与内置 claude CLI）都在沙盒内运行。**

原因：

1. Agent SDK 的 `options.sandbox` **只隔离 shell 命令**，MCP server、文件工具、hook 都在沙箱外运行。对「用户可配置任意 stdio server」的平台来说，这个边界不够。
2. 若只把 shell 放进沙盒而 SDK 在宿主，那么 MCP server 仍在宿主拥有完整权限，等于没有隔离。

### 6.3 镜像策略：基座镜像 + 命名环境，定义动态挂载

**镜像只包含运行时，不包含任何智能体定义。**

镜像内容（根 `Dockerfile` 的 `sandbox` target）：

- 固定为 `node:24-alpine`（Dockerfile 中锁定 digest；没有 debian slim 分支）
- `runner` 构建产物（含 `@anthropic-ai/claude-agent-sdk` 及其平台原生 binary、MCP client）
- `git`（官方插件市场安装）、`poppler-utils`（长 PDF 分页读取）与 `bash`（官方 CLI 执行 Bash 工具所需的真实 shell）
- 固定的非 root 用户（uid 1000）

**不**包含：任何 `.mcp.json`、`CLAUDE.md`、`.claude/agents/*.md`、任何 API key。

运行时传导方式：**宿主目录绑定挂载**（已确认，单机方案）。

| 维度 | 决定 |
|---|---|
| 工作区来源 | 宿主 `workspaces/<slug>/` |
| 挂载方式 | 只读挂载到容器 `/workspace` |
| 多机部署 | **暂不支持，也不做抽象** |
| 对象存储 | 不引入 |

> **每次运行都重新渲染并挂载**，因此「改配置 → 下次对话生效」成立，不需要重建镜像。智能体默认共用基座镜像，需要额外依赖时绑定各自的命名运行环境；定义仍各自挂各自的目录。
>
> 单机意味着 workspace 目录与 worker 必须同机。这是当前明确的取舍：少一层存储抽象，代码更少。将来要多机时，把 `SandboxProvider.create()` 的 `workspaceDir` 参数换成「准备一个工作区」的异步函数即可，改动集中在一个方法内。

**按命名运行环境定制，不把镜像写进智能体。** `SANDBOX_IMAGE` 是平台基座：worker 首次启动时若本地缺失会先拉取，再用真实本地 image ID 登记「默认环境」的首个线上版本（`base_image_id` 也是该 image ID），并作为之后所有环境构建的基座；默认环境已存在时不再 inspect/pull，也不会随环境变量变化自动发布。需要额外依赖时新建命名运行环境、编辑 Dockerfile、构建并发布版本；编辑态绑定环境；已发布定义固定运行环境 `versionId`，新建容器按该固定版本解析镜像（历史行才用当时的线上版本），存活容器继续用创建时版本，运行环境发布/回退不替换它。环境是平台基础设施，不写入官方 `.claude/` 定义；专家包只在 sidecar 记录环境名称。

### 6.4 沙盒选型评估

| 方案 | 隔离级别 | 是否沙箱 MCP | 成熟度 | 结论 |
|---|---|---|---|---|
| Agent SDK `options.sandbox` | 共享内核（Seatbelt / bwrap） | ❌ | 稳定 | 可作为**纵深防御的一层**，不能作为主边界 |
| Docker 容器 | 共享内核 + namespace | ✅（整个进程都在容器内） | 非常成熟 | **起步方案** |
| microsandbox | 独立内核（libkrun microVM） | ✅ | 0.7.x，pre-1.0，Apache-2.0 | **推荐作为强隔离升级路径** |
| gVisor / Firecracker | 独立内核 / syscall 拦截 | ✅ | 运维复杂 | 规模化后再考虑 |

**microsandbox 是否适合集成：适合，但不要第一天就上。**

已核实的事实：

- npm 包 `microsandbox@0.7.8`，`engines.node >= 22`，Apache-2.0。
- 提供 TypeScript SDK，按平台分发 optionalDependencies：darwin-arm64、linux-x64/arm64-gnu、win32-x64/arm64-msvc。
- 兼容 OCI/Docker 镜像，本地模式无需 root、无需 daemon。
- 支持 macOS / Linux / Windows。
- 启动约 200–320ms（官方宣称，未实测）。

风险：

- 仍是 0.7.x，API 可能变动；云服务仍在私有 beta。
- 依赖各平台原生二进制，CI 矩阵要覆盖。
- 本机 macOS 是 arm64，容器镜像架构要匹配。

**因此设计一个 `SandboxProvider` 接口**：

```ts
interface SandboxProvider {
  create(opts: { image: string; workspaceDir: string; env: Record<string,string>; mounts?: Mount[] }): Promise<Sandbox>;
  exec(sb: Sandbox, cmd: string, args: string[]): AsyncIterable<Event>;
  destroy(sb: Sandbox): Promise<void>;
}
```

先实现 `DockerSandboxProvider`，接口稳定后再加 `MicrosandboxProvider`。业务代码只依赖接口。

### 6.5 沙盒内的网络与凭证

- 沙盒访问 API：用 `SANDBOX_API_URL`，默认 `http://host.docker.internal:3000`，由 worker 的 `--add-host` 解析；其他网络模式改用宿主可达地址。
- **不要把 model API key 写进挂载文件。** 默认由 worker 的模型凭证代理（D-17）持有真实凭证：worker 启动代理，并从 `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN` 或供应商目录取得上游；沙盒只注入代理地址与按 run 签发的短期 `ANTHROPIC_AUTH_TOKEN`，容器内进程看不到明文密钥。环境凭证与可用供应商目录都没有时，代理仍会启动，但请求因没有可用上游而失败，沙盒不会拿到真实密钥。
- 出站由 `SANDBOX_EGRESS` 控制：默认 `open`，容器走 bridge 直连，**不隔离出站**；`proxy` 为 bridge + 容器内 `HTTPS_PROXY`（未配置代理时启动失败，不降级为 open）；`none` 才使用 `--network none`。
- 挂载一律只读；需要写的工作区单独给一个可写子目录。

---

## 7. Redis 与 BullMQ

### 7.1 为什么需要

- **运行隔离**：agent run 可能持续数分钟，不能占着 HTTP 请求。
- **并发控制**：限制同时运行的沙盒数量（`AGENT_MAX_CONCURRENT`）。
- **重试与可观测**：失败重试、进度查询、取消。
- **定时任务**：按业务时区触发专家运行，支持执行历史与失败重试；停机错过计划按 `skip` / `run_once` 策略由 worker 对账时处理，过期沙盒清理由维护任务承担。

### 7.2 队列设计

| 队列 | 用途 | 并发 | 重试 |
|---|---|---|---|
| `agent-runs` | 一次对话运行 | `AGENT_MAX_CONCURRENT`（默认 2） | `attempts: 2` + 指数退避；业务失败不重试 |
| `eval-runs` | 评估跑批 | 1 | 不自动重试 |
| `knowledge-jobs` | 知识摄取、同步、清理与重建 | 2 | `attempts: 3` + 指数退避 |
| `knowledge-sync-triggers` | 定时同步轻触发（只带 sourceId） | 1 | `attempts: 3` + 指数退避 |
| `schedule-triggers` | 定时任务触发 | 1 | `attempts: 3` + 指数退避 |
| `runtime-environment-builds` | 命名运行环境构建 | 1 | 不自动重试 |
| `sandbox-probes` | stdio MCP server 连接测试 | `AGENT_MAX_CONCURRENT`（默认 2） | 不自动重试 |
| `native-plugins` | 原生插件安装与读取 | 1 | 不自动重试 |
| `maintenance` | 版本/运行/孤立消息/频道消息清理与运维告警 | 1 | 每日与周期 repeatable job |
| `data-domain-builds` | 数据域版本构建 | 1 | 不自动重试 |
| `data-domain-enrichments` | 数据域 enrich 提案 | 1 | 不自动重试 |

stdio MCP server 的「测试连接」由 API 投递到 `sandbox-probes` 队列、worker 在一次性沙盒内执行：5 秒超时按单个 MCP 请求计，`connect()` 先启动 transport 再完成初始化握手；`listTools()` 不带 cursor 时自动翻页聚合，每一页各有自己的 5 秒，因此整个调用可能超过 5 秒。worker 侧另有两个预算：最多等 10 秒让沙盒启动，再最多等 10 秒拿回执行结果。API 最多等待 25 秒拿队列结果，这是队列等待预算；拿到结果或超时后关闭队列与 Redis 连接，完成资源清理。http / generated 连接仍在 API 进程内执行。

要点：

- `agent-runs` 的 job id 使用 `runId`；同一队列内相同 `jobId` 只在对应 job 仍存在时去重，job 被移除后同一 ID 可以再次入队。`eval-runs` 的 payload 与 job id 都使用 `evalRunId`。
- `agent-runs` 的每个 job 带 `agentId / conversationId / runId`，日志与审计统一按 `runId` 关联；`eval-runs` 只带 `evalRunId`。
- `agent-runs` 的 worker 与 API 分开部署（同一镜像、不同入口），可以独立扩缩容。
- 取消用 `job.remove()` + 通过 Redis pub/sub 通知 worker 终止子进程（SDK 的 `abortController`）。

### 7.3 关于 Redis 与 Valkey

- BullMQ 6.x 要求 Redis ≥ 5；Redis 8 已开源（AGPLv3）。
- 基础设施版本：Redis 8（tag/digest 见 `docker-compose.yml` 与 CI）。
- 如镜像源受限可换 `valkey/valkey:9-alpine`（协议兼容，BullMQ 可用）。

---

## 8. 安全基线

| 风险 | 措施 |
|---|---|
| stdio server = 任意代码执行 | 命令白名单；或仅管理员可配置；沙盒内运行 |
| HTTP server URL = SSRF | 仅允许 http/https；禁止重定向；默认拒绝私有网段与 link-local |
| 密钥泄露 | AES-256-GCM 加密入库（主密钥 `APP_SECRET_KEY`）；接口返回脱敏为 `••••`；日志 `redact` |
| 工具输出注入 | 不放任文本直接进 system prompt；限制 `MAX_MCP_OUTPUT_TOKENS`；出站 allowlist |
| Agent 越权 | 内置工具默认禁用（Bash 例外）；Bash 在容器内运行且受只读挂载约束；`maxTurns` / `maxBudgetUsd` / 自建超时；沙盒只读挂载 |
| 沙盒逃逸 | Docker 起步；需要更强隔离时切换 microsandbox |
| 依赖供应链 | `bun.lock`；镜像固定 digest；CI 不自动跑依赖审计 |

---

## 9. 日志与可观测性

### 9.1 pino 配置要点

服务日志的配置只有一处：`@agentport/core/logger` 的 `createServiceLogger` 注入基字段 `service/env/version` 并应用 `LOG_REDACT_PATHS` 脱敏，api/worker 业务代码不直接构造 pino。契约见 [OBSERVABILITY.md](OBSERVABILITY.md#日志契约规范)，不要另写第二份 pino 配置或脱敏清单。

- 生产：纯 JSON 到 stdout（容器标准）。
- 开发：api 用 `pino-pretty` transport（`createServiceLogger({ pretty: true })`）。
- 需要落文件时用 `pino-roll` 按大小/时间滚动（部署侧）。

### 9.2 关联字段

- 每个请求：`requestId`（Hono `requestId()` 中间件生成），日志中带 `requestId`。
- 每次 agent 运行：`runId`、`sessionId`、`agentId`、`turn`、`toolName`、`durationMs`。
- 追溯一轮对话：按 `runId` 过滤即可。

### 9.3 审计

`audit_log` 表独立于日志：日志会滚动删除，审计长期保留。写入时机：

- MCP server 配置变更
- MCP 连接测试
- 每一次 MCP tool 调用（含 digest，不存原文）
- 每次 agent run（状态、耗时、成本）
- 频道写操作（创建、更新、成员与智能体绑定、发消息）
- 登录与鉴权失败

`audit_log.actor_kind` 取 `user` / `service` / `anonymous` / `agent`；频道内 agent 投影消息以 `agent` 记录，actor 为 agentId。

### 9.4 健康与保护

- `GET /health/live`：进程存活。
- `GET /health/ready`：DB 查询 + Redis ping；不校验迁移是否已应用。
- 过载保护：未接入（无 under-pressure 依赖）；过载由容器内存上限与队列并发控制约束。
- BullMQ 面板：已接入**只读** Bull Board（`/api/ops/queues`，需 `operations.read`，见 [OBSERVABILITY.md](OBSERVABILITY.md#队列面板-apiopsqueues)）；队列状态也可看 `/health/metrics` 与 `/api/runs`。（D-15 原文「不接」已被此实现取代。）

### 9.5 OpenTelemetry

- 现在不接 OTEL collector。`bullmq-otel` 的版本已记录，将来需要跨服务链路时再启用。
- 前提是 `CLAUDE_CODE_ENABLE_TELEMETRY=1` 与 OTEL 环境变量，属于后续阶段。

---

## 10. 部署与本地运行

### 10.1 docker-compose 服务

| 服务 | 镜像 | 端口 | 说明 |
|---|---|---|---|
| `api` | 本仓库 Dockerfile | 3000 | Bun.serve + Hono + oRPC，含 `/mcp/:serverId` |
| `worker` | 同一镜像，入口不同 | — | BullMQ 消费者 + 沙盒管理 |
| `postgres` | `pgvector/pgvector:pg18` | 5432 | 持久卷；PG18 + vector 扩展，知识检索依赖 |
| `redis` | tag/digest 见 `docker-compose.yml` 与 CI | 6379（仅绑定 127.0.0.1） | AOF 持久化 + 密码 |
| `docling` | 镜像 tag/digest 见 `docker-compose.yml`（`docling` profile，默认不启动） | 5001 | 复杂格式解析；未启动时 PDF/Office/OCR 明确报错 |
| `web` | 开发时 Vite dev server | 5173 | 生产由 `api` 静态托管 |

### 10.2 本地开发

- `bun run dev`：并发启动 api（nodemon 由 Bun 执行）、worker、web（Vite）。
- 数据库与 Redis 用 `docker compose up -d postgres redis`。
- 迁移：改 schema 后 `bun run db:generate`；应用迁移用 `bun run db:migrate`，**启动时不会自动执行**。

### 10.3 镜像构建注意

- Agent SDK 通过 optionalDependencies 分发平台原生 CLI。Docker 构建时**不能** `--omit=optional`，否则运行时报 `Native CLI binary for <platform> not found`。
- 多平台构建（arm64 / amd64）要在对应架构上分别安装依赖，或在 CI 用 buildx + 目标平台执行 `bun install --frozen-lockfile`。
- 沙盒镜像与主应用镜像**分别构建**：主应用镜像不含沙盒运行时，沙盒镜像不含业务代码。

---

## 11. 里程碑

| 阶段 | 交付 | 验收 |
|---|---|---|
| M0 | 仓库骨架、compose、DB/Redis、日志、健康检查、CI | ✅ 已完成：`/health/ready` 返回 ok，worker 已连通 Redis，DB 迁移已应用 |
| M1 | MCP Server CRUD + 测试连接 | ✅ 已完成：stdio / http / generated 三种；测试按钮返回真实 `listTools()` 结果 |
| M2 | HTTP→MCP 动态挂载 | ✅ 已完成：`/mcp/:serverId` + Bearer token；工具真实转发上游 HTTP |
| M3 | 智能体文件定义 + 单机运行 | ✅ 已完成：DB → `.mcp.json` / `CLAUDE.md` / `.claude/agents/*.md`，页面可预览 |
| M4 | 队列 + 沙盒 | ✅ 已完成：BullMQ → Docker 容器 → Agent SDK → SSE 回传 text/tool 事件 |
| M5 | 生产化 | ✅ 审计、E2E、CI、限流、CSP、会话吊销、乐观锁、外键、备份恢复、Runbook、状态页均已落地（缺少持久化 HITL；模型凭证代理已按 [SECURITY.md](SECURITY.md) M12a 落地） |
| M6 | 强隔离（可选） | ⬜ 未开始（`SandboxProvider` 接口已就位；D-12 决定暂不接入） |
| M7 | HTTP→MCP 完整化 | ✅ 已完成：generated 连接器支持 OpenAPI 3.x / Swagger 2.0 批量导入工具；`GENERATED_PRIVATE_HOST_ALLOWLIST` 放行显式内网主机，创建/保存/测试/运行/对话/专家包导入全链路生效 |

---

## 12. 待确认项

1. ~~**项目名称**~~ 已定：**Agentport**（包前缀 `@agentport/*`）。重名检查结果：npm `agentport` 已被占用（0.1.1，非知名项目），GitHub 有 `yakkomajuri/agentport`（30 stars）。因此：
   - **npm 使用 scope**：`@agentport/api`、`@agentport/web`、`@agentport/shared`、`@agentport/worker`（scope 需在 npm 注册，若不用公开 npm 则直接使用）。
   - **Docker 镜像名**：`agentport/api`、`agentport/worker`、`agentport/sandbox`。
   - **展示名**：PACE（仓库与包名仍为 `agentport`）。
2. **登录方式**：Better Auth（username/密码 + Drizzle adapter，会话写 PostgreSQL，httpOnly Cookie `agentport_token`），不使用 JWT，也不在 Redis 校验会话。多账户/RBAC 已在本工作树实现、未合入 main、已通过最终 review、准备发布：稳定 `businessId`、默认四角色、DB 可配置的角色·功能矩阵与对象范围、私有会话/个人记忆隔离；见 §18 与任务记录。
3. ~~**HTTP→MCP 的输入方式**~~ 已实现：手动建工具保留，generated 连接器另支持 OpenAPI 3.x / Swagger 2.0（JSON/YAML）批量导入，先预览勾选再整批写入；企业内网目标由 `GENERATED_PRIVATE_HOST_ALLOWLIST` 显式放行。范围与流水线见 [ARCHITECTURE §4](ARCHITECTURE.md#4-http--mcp平台--mcp-与内置知识-mcp)，不引入聚合网关。
4. **智能体是否允许非 MCP 工具**：Bash 默认启用；原生 Read/Write/Edit 仅限记忆、产出、附件与技能参考；其余内置工具默认禁止。
5. ~~**Redis 镜像标签**~~ 已确认 `redis:8-alpine` 可用（§15.2）；当前镜像 tag/digest 见 §10.1。
6. **沙盒默认后端**：Docker（起步）→ microsandbox（升级）。是否接受先 Docker？
7. ~~**多机部署**~~ 已决定：**只做单机，暂不做多机设计**。见 §6.3。

---

## 13. 已核实事实与修正记录

这一节记录探索过程中**被推翻或修正**的结论，避免以后重复犯错。

| 主题 | 曾经的错误结论 | 正确结论 | 依据 |
|---|---|---|---|
| `strictMcpConfig` | 设为 `true` 以隔离外部 MCP | `true` 会**忽略**项目 `.mcp.json`；要使用文件配置必须保持 `false`，并让 `settingSources` 含 `project` | Claude Code MCP 文档 |
| `allowedTools` | 可以限制工具 | 只是「自动批准」；限制需 `disallowedTools` 裸名或 `tools` | Agent SDK 权限文档 |
| MCP TS SDK | 只有 `@modelcontextprotocol/sdk` | 已分 v1 / v2 两条包线，v2 为 `@modelcontextprotocol/server` + `client` | npm 实际包与类型定义 |
| Agent SDK 与 CLI | 依赖本机 `claude` | SDK 自带平台原生 CLI 二进制（optionalDependencies） | npm 包元数据 |
| Agent SDK 沙盒 | 可以隔离整个 agent | 只隔离 shell；MCP server、文件工具在沙箱外 | sandboxing 文档 |
| `.mcp.json` 加载位置 | 相对 `process.cwd()` | 相对 `options.cwd`，且 `project` 源不回退父目录 | Agent SDK 配置文档 |
| `ANTHROPIC_AUTH_TOKEN` | 不确定是否支持 | 支持，作为 `Authorization: Bearer` 发送 | 环境变量文档 |
| 数据库 | SQLite 足够 | 引入 worker 后改 PostgreSQL | 并发写入模型 |
| Drizzle 版本 | 直接用 latest 标签 | `latest = 0.45.4` 是 stable；1.0 仍是 rc | npm dist-tags |

---

## 14. 会话连续性

项目改名为 **Agentport** 后如何继续：

1. 本文档随仓库移动，位置保持在 `<repo>/docs/PROJECT-BRIEF.md`。
2. 新会话开始时，先读本文档，再读 [CAPABILITY-GAP.md](CAPABILITY-GAP.md)、[DECISIONS-PENDING.md](DECISIONS-PENDING.md)、[SECURITY.md](SECURITY.md)。
3. 如果 Claude Code 的会话上下文丢失，本文档 + 仓库代码即为唯一真相源。
4. 改名记录（已完成，保留作历史）：

```bash
# 1. 仓库目录改名（关闭本会话后执行，或在新路径重新打开）
mv ~/Documents/myself/mcp-learn ~/Documents/myself/agentport

# 2. 进入新目录
cd ~/Documents/myself/agentport

# 3. 同步修改
#    - package.json: name → @agentport/api | web | worker | shared | core | db
#    - bun.lock: 无需改（workspace 使用 packages/*）
#    - docker-compose.yml: name: agentport；服务名 postgres / redis / api / worker
#    - Dockerfile: 镜像 tag agentport/api:dev；沙盒镜像 agentport/sandbox:dev
#    - docs/PROJECT-BRIEF.md: 已更新
```

5. Claude Code 的长期记忆按**项目路径**存储，目录改名后旧路径下的记忆不会被自动读取。新路径下需要重新记录一次关键上下文（文档本身已覆盖主要内容，所以影响有限）。


---

## 15. M0 落地记录（2026-10-20）

以下是在实际搭建中**验证过的事实**与**踩到的坑**，保留当次记录；其中包管理、Redis 客户端与开发运行已迁移到 Bun，现行事实见 §3 与 [OPERATIONS](OPERATIONS.md)。

### 15.1 已验证可用

- `docker compose up -d postgres redis` → 两个容器均 healthy。
- 当时用 pnpm 的等价入口跑过 `typecheck` / `build` / `biome ci`；现行命令为 `bun run typecheck` / `bun run build` / `biome ci`。
- `GET /health/live` → `{"status":"ok"}`；`GET /health/ready` → `{"status":"ok","db":"ok"}`。
- Worker 启动后成功连接 Redis 并注册 `agent-runs` 队列。
- Drizzle 生成了 8 张表的首个迁移并成功应用。

### 15.2 必须记住的修正

| 问题 | 实际行为 | 处理 |
|---|---|---|
| PostgreSQL 18 镜像的数据目录 | 挂载 `/var/lib/postgresql/data` 会导致容器无限重启；18+ 要求挂载 `/var/lib/postgresql` | compose 已改为后者 |
| `redis:8-alpine` | 实际可用（`docker pull` 成功，容器 healthy）；此前 `docker manifest inspect` 因网络超时误判 | 当时维持该标签；当前 tag/digest 见 §10.1 |
| npm 官方源 | 本机经代理访问 registry.npmjs.org 极慢（15s+），导致安装长时间无输出 | 根目录 `.npmrc` 固定 `registry=https://registry.npmmirror.com` |
| 安装脚本审批 | 当次 pnpm 用 `allowBuilds` 管理生命周期脚本 | 迁移后由 Bun 的 `trustedDependencies` 放行 `esbuild` 与 `msgpackr-extract`（见 OPERATIONS §2.1） |
| BullMQ 6 在 ESM 下 | 当时不自动加载 ioredis，报 "could not load the optional 'ioredis' package" | 迁移后队列连接用官方 `createBunRedisClient`，生产不再依赖 ioredis |
| TypeScript `-b --noEmit` | 与 project references 冲突（TS6310） | 各包 typecheck 统一为 `tsc -b`，无 `--noEmit` |
| 开发运行与 env | 当时 `--env-file-if-exists` 在 tsx 下不生效 | 现由 nodemon 调用 Bun 并透传 `--env-file`；migrate 脚本用 Bun `--env-file` |
| Biome 2.5（历史记录） | `linter.rules.recommended` 已废弃 | 改用 `preset: "recommended"`（已 `biome migrate`），当前版本 2.6.8 |

### 15.3 现行起步命令

```bash
bun install
bun run build          # db:migrate 读取 packages/db/dist
docker compose up -d postgres redis
cp .env.example .env   # 填写 APP_SECRET_KEY / JWT_SECRET / ADMIN_PASSWORD
bun run db:migrate
bun run dev
```

> `.env` 中的 `ANTHROPIC_API_KEY` 与 `ANTHROPIC_AUTH_TOKEN` 二选一；本机当前使用 `ANTHROPIC_AUTH_TOKEN`，Agent SDK 会作为 Bearer token 发送。

---

## 16. M1–M4 落地记录（2026-10-20）

### 16.1 已真实验证的链路

```
浏览器/curl ──会话 cookie（Better Auth）──▶ api
                             ├─ servers CRUD（secrets AES-256-GCM 加密，返回脱敏 ••••）
                             ├─ /api/servers/:id/test ── MCP client ──▶ 真实 MCP 端点
                             ├─ /mcp/:serverId ── createMcpHandler ──▶ 上游 HTTP API
                             └─ /api/chat ── BullMQ ──▶ worker
                                                          └─ docker run ──▶ sandbox runner
                                                                               └─ Agent SDK
                                                                                    └─ mcp__jsonplaceholder__get_user
                                                                                         └─ https://jsonplaceholder.typicode.com/users/1
```

实测结果：模型在容器内调用 MCP 工具，拿到真实用户数据，文本流与 `tool_start` / `tool_input` / `tool_result` 事件都经 SSE 到达客户端。

### 16.2 ID 约定

常规业务实体主键统一通过 `@agentport/db` 导出的 `newId(entity)` 在应用层生成 TypeID，格式为 `<prefix>_<uuidv7 base32>`，前缀以 `packages/db/src/id.ts` 为准。下表为部分示例：

| 实体 | 前缀 | 示例 |
|---|---|---|
| server | `srv` | `srv_01m5afqxxhe4ebscs66w0d9kq8` |
| api tool | `tool` | `tool_01m5afqxzwe4ebscs8b6cqh021` |
| agent | `agt` | `agt_01m5afshq0exxsn0sc47th80fh` |
| conversation | `conv` | `conv_01m5ag6528eh7bw80fjkysa3vp` |
| message | `msg` | — |
| channel | `chn` | — |
| channel message | `chm` | — |
| run | `run` | `run_01m5ag7sq6eh7bw81dxdrhkvec` |
| notification | `ntf` | — |
| run feedback | `rfb` | — |
| api token | `atk` | — |
| webhook endpoint | `whe` | — |
| webhook delivery | `whd` | — |
| external request | `xrq` | — |
| runtime environment | `rte` | — |
| runtime environment version | `rtev` | — |
| agent workflow | `awf` | — |
| audit | `aud` | — |
| knowledge base | `kb` | `kb_01m6k4s2n8x7…` |
| knowledge folder | `kfd` | — |
| knowledge document | `kdoc` | — |
| knowledge version | `kdv` | — |
| knowledge chunk | `kchk` | — |
| knowledge tag | `ktag` | — |
| knowledge job | `kjob` | — |
| knowledge source | `ksrc` | — |
| knowledge source range | `krng` | — |
| knowledge sync run | `ksyn` | — |
| knowledge sync item | `ksit` | — |
| knowledge wiki page | `kwp` | — |
| knowledge wiki version | `kwv` | — |
| knowledge model profile | `kmp` | — |

TypeID 由 uuidv7 编码而来，按时间排序，便于按创建顺序扫描与分页；前缀让日志、URL 和跨表引用自解释。

例外：

- `agent_skills`、`agent_servers`、`knowledge_document_tags`、`knowledge_document_source_ranges`、`knowledge_wiki_sources`：关联表只有复合唯一索引，没有独立 `id`。
- `channel_members`、`channel_agent_bindings`：频道关联表，不单独生成 ID；前者用 `(channel_id, business_id)` 复合主键，后者用 `unique(channel_id, agent_id)`。
- `user_preferences`：个人偏好表用用户维度的自然键 `business_id` 作主键，不生成独立 TypeID。
- `memory_reviews`：一次审核对应一条运行，主键复用该运行的 `run_id`（本身是 run 的 TypeID），不另外生成 ID。
- `platform_bootstrap`：单行初始化标记表，主键为固定常量 `'initial'`。
- `platform_settings`：平台级参数单行表，主键为固定常量 `'singleton'`；保存数据保留策略（运行天数、消息天数、专家版本个数）。
- `channel_wakes`：主键是 `${channel_message_id}:${agent_id}` 形式的幂等派生标识，用于去重插入；唯一性由主键承担，`channel_wakes_message_agent_idx` 为普通索引仅辅助查询。
- Better Auth 的用户与账号技术 ID 随机生成（bootstrap 也是随机 ID）；`session` / `verification` 默认随机 ID。
- 认证账户的技术 ID 只作登录载体，可删除并重建；业务记录不引用它，统一直接保存稳定 `businessId`（创建人、负责人、会话创建人、用户消息发送人、运行发起人、角色/成员授权、个人记忆）。`session` 属于认证载体，账户重建时不恢复旧会话。字段与接口见 §18 及配套契约文件；实现只在本工作树，未合入 main、已通过最终 review、准备发布。
- `audit_log` 默认用 `newId('audit')`；调用方提供 `dedupeKey` 时直接以其作为主键。
- 市场资源沿用上游的 owner/repo/skill 标识。

UI 实体列表复用实体主键；DataTable 通过 `rowKey` 提供行标识，聚合行可用 `agentId`，消息块可用组合 ID。行标识只要求在对应列表内唯一、在同一项更新期间稳定，无需统一为 TypeID。数据库目前不强制 TypeID 格式约束，沿用应用层生成与各类标识约定，保留已有 ID。

### 16.3 本轮踩到的坑（重要）

| 问题 | 表现 | 修复 |
|---|---|---|
| `.mcp.json` 里的 `mcp__*` 通配无效 | 模型调用 MCP 工具被拒：`Permission ... denied because ... don't ask mode` | allow 规则只支持 `mcp__<server>__` 之后通配。runner 从任务载荷的 `mcpServers` 逐个生成 `mcp__<name>__*` |
| `permissionMode: 'dontAsk'` 会拒绝未预批准的一切 | 仅靠 `allowedTools` 不够 | 用精确 allow 规则 + `disallowedTools` 移除内置工具；显式dontAsk保持拒绝语义。原生提问接入采用default与专用canUseTool，进展及验收见D-68 |
| 容器内 `127.0.0.1` 指向容器自身 | 本机代理 `ANTHROPIC_BASE_URL=http://127.0.0.1:3425` 在容器里 ECONNREFUSED | worker 把 loopback 改写成 `host.docker.internal`，并加 `--add-host host.docker.internal:host-gateway`（Linux 必需） |
| generated server 的测试连错地址 | 测试按钮连上游 baseUrl，返回 `Error POSTing to endpoint` | 改为连平台自己的 `/mcp/:id` 并带 `mcpToken`；新增 `SELF_URL` 配置 |
| 改了 schema 忘记重新生成迁移 | `column "path_template" does not exist` | 改 `schema.ts` 后必须 `bun run db:generate`；SQLite/Postgres 迁移文件不通用 |
| 对话 ID 前缀写错 | conversation 用成了 `msg_` | 修成 `conv_`；`newId()` 的实体参数现在受类型约束 |
| `biome check` 在并行 lane 之后失败 | 格式不一致 | 统一跑 `biome check --write .` 一次 |

### 16.4 当时未完成、后续循环已补齐

1. ~~审计写入~~：已覆盖登录、server/agent/skill/tool、运行起止与审批、评估、维护（见 OPERATIONS §6）。
2. ~~Redis 限流~~：已接入；当时用 `@fastify/rate-limit`，现为 `hono-rate-limiter` + RedisStore。
3. ~~测试~~：当时 14 个 Vitest 文件、82 个用例；后端现用 `bun:test`，E2E 已统一为 `e2e`（`e2e` + `@e2e-dev/web`，见 `e2e.config.ts`）。
4. ~~CI~~：`.github/workflows/ci.yml` 已创建。
5. ~~server 编辑 UI~~：servers 页已支持编辑（PATCH + 乐观锁）。
6. **沙盒网络**：仍为 `bridge` + `host.docker.internal`，默认 `SANDBOX_EGRESS=open`（不隔离出站）；`proxy` 必须配代理，否则 worker 启动 fail-closed；生产建议接受控出站代理。
7. ~~SSE 丢事件~~：已改为 Redis Stream 从 0 回放。

---

## 17. 信息架构与业务任务（2026-10-29）

> 本节是当前有效的信息架构契约。与 §1.4 的早期页面诉求冲突时以本节为准；视觉数值以 [packages/web/DESIGN.md](../packages/web/DESIGN.md) 为准，验收以 [USER-STORIES.md](USER-STORIES.md) 为准，任务过程见任务记录。
>
> §1.4 中「知识库与专家/技能/连接器/插件并列的资源页签」已被本节替代：专家移出资源中心，知识库仍在资源中心。

### 17.1 两类业务任务与账号

- 多账户与权限已在本工作树实现（未合入 main，已通过最终 review、准备发布）；页面行为按 §18 的授权范围执行。
- **使用专家**：找专家 → 开始对话 → 取交付物；在「个人记忆」维护长期信息，在「记忆提案」从对话整理并审核采纳。
- **定义专家**：创建/配置专家 → 维护专家记忆；自动进化是已确认缺口。
- 主路径：找专家 → 直接用或创建 → 沟通 → 交付物预览、下载、分享 → 个人与专家记忆。固定版本公开分享、个人记忆、记忆提案已实现；自动进化仍是已确认缺口。现有成果预览、版本切换、下载与基于版本修改继续保留。

### 17.2 导航

```text
工作
├─ 找专家 /agents（默认入口，/ 重定向）
├─ 对话 /chat
└─ 定时任务 /schedules
构建
├─ 资源 /skills（技能 / 连接器 / 插件 / 知识库）
└─ 评估 /eval
个人（底部账号入口进入；/personal 重定向 /personal/profile）
├─ 与专家协作
│  ├─ 个人记忆 /personal/memory
│  └─ 记忆提案 /personal/reviews
├─ 工作记录
│  ├─ 会话与成果 /personal/work
│  ├─ 我的分享 /personal/shares
│  └─ 使用记录 /personal/usage
└─ 账号
   ├─ 个人资料 /personal/profile（默认）
   └─ 账号安全 /personal/security
运维 /operations（底部独立入口）
├─ 概况 /operations（含 SLO 与队列 /operations?section=observability、系统健康 /operations?section=health 分区）
├─ 运行 /runs
├─ 运行环境 /runtime-environments
├─ 审计 /audit
├─ 平台（同一运维上下文内单独分组）
│  ├─ 账户 /accounts
│  └─ 角色 /roles
└─ 返回工作区
```

- 专家不再属于资源中心，资源中心只保留技能、连接器、插件、知识库。
- 底部账号入口（显示姓名/头像，指向 `/personal/profile`）是整个个人模块的入口，默认进入个人资料；进入个人模块后侧栏切换为上述三组个人导航，底部同时提供返回工作区与退出登录。个人资料与账号安全对所有已登录用户开放。
- 运维使用独立导航；业务分组不出现运行、运行环境、健康、审计；账户与角色在同一运维上下文中单列为「平台」。
- `/` 不承载业务首页或概况，直接重定向到 `/agents`；概况迁入「运维」。
- 命令面板（⌘K）的完整搜索结果页为 `/search`，不在侧栏导航；页面地图见 `docs/ARCHITECTURE.md` §1.1。

### 17.3 页面行为

- 专家卡：主操作「开始对话」；名称链接进入配置页；停用专家不执行；卡片不显示连接器/技能计数与 slug。
- 找专家 `/agents`：支持关键词、标签、收藏与最近使用排序/筛选；可切换进行中 / 已归档 / 已删除，归档与删除列表只对负责人或平台返回数据，归档与软删除均可恢复；默认助手不可归档或删除。
- 搜索：命令面板（⌘K）按 200ms 防抖查询并按类型分组，可进入 `/search` 查看完整结果；各类型按自身权限过滤。
- 技能 `/skills`：列表显示状态徽标并支持按状态筛选；按权限提供提交审核、批准与驳回，草稿、待审与驳回技能不能绑定到专家。
- 会话与成果 `/personal/work`：展示本人最近会话与成果。
- 创建：名称、角色、职责与工作方式前置；职责与工作方式写入同一个系统提示词（渲染到 `CLAUDE.md`），不新增职责字段；高级设置放模型与 slug；保留导入。
- 登录：按钮文案为「登录」/「正在登录…」/「重试」；登录成功回到工作区（`/` 重定向 `/agents`）。
- 专家详情：页签为概览 / 配置 / 专家记忆 / 指令 / 文件与版本（其中「项目规则」「输出风格」「工作流」「Hooks」为「指令」页内的分段）；不再有运行统计页签，改为「更多」菜单中的「查看运行」。
- 个人记忆 `/personal/memory`：Markdown 展示与编辑长期信息，可下载、查看版本历史并回滚，「从对话整理」跳到记忆提案创建；内容以 DB 为权威、投影为只读 `_users/<sha256(businessId)>/CLAUDE.md` 并由 `UserPromptSubmit` hook 每轮按主体注入（不是 SDK 自动发现的用户级 `CLAUDE.md`）。
- 记忆提案 `/personal/reviews`：按「来源会话 → 写入目标与执行专家 → 确认」三步创建，列表按待审核 / 生成中 / 已处理筛选，详情对照修改前后并提供采用、拒绝与回滚；它是用户触发的 `trigger='review'` 运行，产出个人记忆 / 专家 `MEMORY.md` / 专家规则提案，采用后才写入。
- 账号安全 `/personal/security`：当前会话与其他会话分组展示，可撤销其他会话；修改密码会撤销全部登录会话并要求用新密码重新登录。
- 我的分享 `/personal/shares`：以文件名为主、路径仅在需要时补充，来源会话可展开并在有权限时跳回对话，可查看分享、复制链接与撤销（撤销后公开链接立即失效）。
- 使用记录 `/personal/usage`：按 7/30/90 天窗口汇总运行、Token 与已记录成本，主表五列为专家 / 来源 / 状态 / 时间 / 去向，行可展开耗时、成本、Token 与运行 ID；汇总不随主表筛选和分页变化。
- 个人资料 `/personal/profile`：只可修改显示姓名，用户名与角色只读，业务 ID 收在「账号详情」折叠区。
- 专家记忆：由原生 auto-memory 在运行中自动写入，不逐条确认；面板可浏览、编辑、删除文件，`MEMORY.md` 是索引。
- 公开分享：成果按 `runId + path` 固定版本，链接为 `/s/<shareId>#<token>`，token 只在 URL 片段；可撤销，撤销后统一 404。
- 专家网格常驻「新建专家」扇形动效卡与「创建数字分身」入口卡（有 `agents.create` 权限时）；数字分身仍是完整角色选项。
- 交付物：预览、版本切换、下载、基于版本修改保持现状；分享从对应版本的会话成果面板发起。

### 17.4 不变量

- 文件系统是智能体定义唯一投影，DB 是编辑来源。
- 个人记忆（底层表 `user_preferences`）的权威是 DB，文件只是投影；专家记忆与规则的权威分别是 `agent-memory/` 文件与 `agent_rules`，版本账本记录完整快照。
- 只使用 Claude Agent SDK 一个运行底座；记忆提案复用同一个 `query()`，不引入第二套执行循环或外部记忆服务。
- 品牌视觉数值、已选技术栈不变。

---

## 18. 账户、业务身份与权限矩阵（2026-10-31，本工作树已实现；未合入 main）

> 本节描述本工作树的最终实现，尚未合入 main、已通过最终 review、准备发布；实施契约以任务记录及其配套契约文件为准，证据与剩余项见任务记录。

### 18.1 业务身份

- 认证账户的技术 ID 保持随机，只作登录载体，可以删除并用同一 `businessId` 重建。
- `businessId` 稳定，由管理员录入且不可修改、不可回收给其他自然人；业务创建人、负责人、会话创建人、用户消息发送人、运行发起人、角色/成员授权和个人记忆都直接记录 `businessId`，不依赖认证技术 ID。
- 删除认证资料后以同一 `businessId` 重建账户，原业务归属、角色、成员授权与个人记忆恢复；旧会话永久失效，不随重建复活。
- 管理员引导（bootstrap）只在首次初始化创建管理员，不覆盖已有密码。

### 18.2 默认角色与边界

| 角色 | 允许 | 不允许 |
|---|---|---|
| 平台管理员 | 全部功能；跨用户运维与审计（读取私有内容留审计） | — |
| 用户 | 使用被授权的专家；访问自己的私有会话、消息与个人记忆 | 管理其他用户或全局资源 |
| 负责人 | 创建并管理本人负责的专家；分配使用、指定维护人员、转交 | 管理账户、全局资源或授权；读取其他用户正文 |
| 维护人员 | 维护被指定的专家 | 管理账户、全局资源、授权、新建/删除/转交；读取其他用户正文 |

默认角色只是数据库初始数据，不按角色名硬编码；可新增/调整角色并配置功能授权。系统 admin 角色授权固定、不可删除或改矩阵（可改显示名）；至少保留一名未停用的活跃管理员，删除、停用、降权或矩阵保存导致无管理员时返回 409。

### 18.3 角色·功能矩阵

- 界面顶部横向每个角色一列，左侧纵向为功能层级树；父功能下缩进显示查看、创建等子功能并可整组展开收起，不平铺为「专家 · 查看」。列头与功能行头视觉区分，中间单元格只放勾选状态，父级按叶权限三态聚合；授权范围在矩阵外的角色设置中配置，整张矩阵一次保存。后台仍按完整矩阵保存全部角色授权，不改授权语义。
- 同一授权同时受动作与对象范围（全部/本人/被指定）约束；多角色只合并完整授权结果，不把不同角色的动作与范围拼接。
- 评估与定时任务在功能树中分立，不共用一条权限开关。
- 服务端每个入口执行动作授权与对象范围检查；前端按同一功能目录显示菜单与动作。

### 18.4 数据与隔离

- 私有会话、用户消息与个人偏好/个人记忆按 `businessId` 隔离；平台管理员可跨用户运维与审计，负责人与维护人员不因角色获得其他用户正文读取权。
- 既有专家共享 auto-memory 的读写语义保持不变；个人记忆与专家记忆是不同对象，不互相替代。
- 独立 MCP（`/mcp` 平台 token、`/mcp/:serverId` Bearer token）与公开分享（`/s/<shareId>#<token>`）沿用各自凭据；登录用户权限不扩展到这两类凭据。

### 18.5 范围外

第三方登录、飞书/钉钉等身份源同步、用量/套餐额度/计费、组织多租户均不在本期；不因此新增第二套执行底座或改变现有 SDK 文件契约。

### 18.6 状态

本工作树已实现，未合入 main，已通过最终 review、准备发布。已覆盖同 `businessId` 重建恢复与旧 Cookie 失效、bootstrap 不覆盖密码、多角色不跨对象串联、负责人/维护人员不能读他人正文、跨用户运维审计、角色矩阵配置与入口覆盖、个人记忆隔离，以及 MCP/分享凭据边界不被登录权限覆盖；数据库迁移只在全新空库验证，新增 NOT NULL 字段不回填，不声称旧库可无损升级，部署到既有库需用户明确决定重建数据，不能自动清库。

---

## 附：参考链接

- Agent SDK 总览：https://code.claude.com/docs/en/agent-sdk/overview
- Agent SDK TypeScript 参考：https://code.claude.com/docs/en/agent-sdk/typescript
- Agent SDK MCP：https://code.claude.com/docs/en/agent-sdk/mcp
- Agent SDK 自托管：https://code.claude.com/docs/en/agent-sdk/hosting
- Agent SDK 安全部署：https://code.claude.com/docs/en/agent-sdk/secure-deployment
- Claude Code 沙箱：https://code.claude.com/docs/en/sandboxing
- MCP TypeScript SDK v2：https://ts.sdk.modelcontextprotocol.io/v2/
- microsandbox：https://microsandbox.dev
- Drizzle ORM：https://orm.drizzle.team
- BullMQ：https://docs.bullmq.io
