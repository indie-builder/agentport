# 待决策事项与项目级待办

> 仅保留当前开放待决策项（`⏳`，10 项：D-21、D-76、D-78、D-88–D-94）与剩余项目级待办；已拍板历史归档（D-1–D-87）见 Git 历史。未经授权的发布、清库或生产操作不自动执行。

## 开放待决策事项

### D-21 ⏳ 对外程度

- **现状**：多账户 RBAC、全局限流（600/min）与 `/health/metrics` 鉴权已落地，仅容器探针 `/health/live`、`/health/ready` 无鉴权；`/mcp` 仍为单个全局 `PLATFORM_MCP_TOKEN`。
- **当前决定**：**暂不对外**（单机/内部使用）。对外前须补按 agent 发 token、更严读限流、D-16 Docker socket 升级及 D-88 Stage 3a 残留收敛。

### D-76 ⏳ 原生 MCP 上游长期凭据隔离边界

- **问题**：原生 stdio/HTTP MCP 的 env/headers 解密后写入当轮 `.mcp.json`（0600），同容器同 uid 的 Bash/技能/插件/stdio 子进程可读取；PreToolUse hook 不是进程级隔离。
- **当前处理**：接受单机受信执行边界（见 [SECURITY.md](SECURITY.md)），仅向原生 MCP 绑定受信代码与最小权限凭据；模型凭据（D-17 代理）与 generated/knowledge/data_domain MCP（按 run 短期 token）已隔离。
- **待决策**：若未来要求沙盒完全接触不到上游长期 secret，需独立引入上游代理或主机侧执行（影响 `packages/shared/src/platform.ts`、`packages/worker/src/index.ts`、`packages/sandbox/src/runner.ts`）。

### D-78 ⏳ `/api/overview?days=7` p95/p99 尾部回归

- **现状**：Bun 1.4.3 下曾现 p95/p99 尾部回归（与 Bun SQL 连接池调度相关）；已加排序索引并完成预聚合优化（c8 下吞吐 +23.6%、p95 -19.7%、p99 -19.4%）。
- **待决策**：保留 pending；跨并发/稀疏 `own` 路径与真实容量形态未做非劣效证明，影响 `packages/api/src/modules/overview/router.ts` 与连接池参数。

### D-88 ⏳ 工具审批可配置策略与可读审计

- **现状**：Stage 2（`audit_log.detail` 含 `{toolId, toolName, from, to}` 及 v2 canonicalJson 哈希链/导出）与 Stage 3a-2（generated MCP 策略表 + 发起者上下文 + `PreToolUse` / 服务端双重门禁，`deny > ask > allow`）已落地。涉及 [`hooks.ts`](../packages/sandbox/src/hooks.ts)、[`generated.ts`](../packages/api/src/modules/servers/generated.ts)、[`openui.ts`](../packages/api/src/modules/chat/openui.ts)、[`governance.ts`](../packages/db/src/schema/governance.ts) 与 [`ops.ts`](../packages/db/src/repo/ops.ts)。
- **Stage 3a 已知残留（对外前必须清除）**：① 复核通过到 `fetch` 发出的取消微窗口；② 未固定版本子级在 live 绑定移除后的来源解析统一 fail-closed；③ `decisionHash` 纳入出站认证头摘要；④ 来源失效时审批作废与 409 时序统一；⑤ 工具删除级联删除策略表的治理生命周期；⑥ 未来全局策略版本变更纳入哈希。
- **待确认**：是否将审计明细写入与配置变更同事务（失败即回滚），以及 Stage 4 是否扩展 `.claude/settings.json` 静态 `permissions` 投影。

### D-89 ⏳ 知识库 `cleanup` 与导入复用共享 blob 竞态

- **问题**：孤儿 blob 超过 24h 保留期时，若 `runCleanup`（[`ingestion.ts`](../packages/worker/src/knowledge/ingestion.ts)）在读取引用集与 `rm` 之间，包导入（[`package.ts`](../packages/api/src/modules/knowledge/package.ts)）`stat` 复用该 blob 并提交引用，可能误删已引用 blob（单次条件概率 ~1e-5–7e-4）。
- **待确认**：是否在 API 与 worker 间引入按 sha 加锁彻底封闭，或接受极低概率保留现状。

### D-90 ⏳ 其余 BullMQ 队列启动就绪与故障恢复

- **问题**：BullMQ 缓存首次初始化失败 Promise；知识主队列已加 `waitUntilReady`，但 [`knowledge/queue.ts`](../packages/worker/src/knowledge/queue.ts) followups、[`api/src/queue/producer.ts`](../packages/api/src/queue/producer.ts)、[`knowledge/scheduler.ts`](../packages/worker/src/knowledge/scheduler.ts) 与 [`scheduling/reconcile.ts`](../packages/worker/src/scheduling/reconcile.ts) / [`scheduler.ts`](../packages/worker/src/scheduling/scheduler.ts) 尚未加启动门槛。
- **待确认**：按入口逐个加 `waitUntilReady` 失败即退出交 Compose 重启，还是封装按需重建。

### D-91 ⏳ 知识库数据包恢复未发布草稿

- **问题**：草稿版本导入仍引用旧库 `indexingJobId` 无法发布，清单当前指针可能指向 `draft`/`superseded` 或绕过 `knowledge.publish`。
- **候选**：导入重建版本绑定本库索引任务；拒绝非发布态指针；恢复线上指针要求 `knowledge.publish`。

### D-92 ⏳ 知识库变更审计原子性

- **问题**：`writeAudit` 失败仅 warn，文档移动/标签/删除/重解析/发布可能成功但无审计。
- **候选**：改用 `writeAuditInTx` 同事务提交、补发布审计，明确审计失败是否回滚业务。

### D-93 ⏳ Run 入队异常与并发重投递回滚卡死（`NoStuckEnqueueFailure`）

- **复现**：`bun run verify:formal`（[`FindingNoStuckEnqueueFailure.cfg`](../formal/agent-run-lifecycle/FindingNoStuckEnqueueFailure.cfg)，15 步反例）；源码 [`enqueue.ts`](../packages/api/src/modules/runs/enqueue.ts)、[`runs.ts`](../packages/db/src/repo/runs.ts)、[`chat.ts`](../packages/db/src/repo/chat.ts)、[`execute.ts`](../packages/worker/src/runs/execute.ts)。
- **三要素**：① 并发重放 + BullMQ stall + `publishRun` 失败回滚重叠时，job 已 `completed` 而 DB 被滞后入队清理标为 `failed/infra` 卡死；② 概率极低（三重故障同时发生）；③ 方案 A 修改跳过认领返回语义与回滚清理（中等复杂度），方案 B 维持现状交用户手动重发（零复杂度）。

### D-94 ⏳ BullMQ 终态保留期间并发 `enqueueRunJob` 去重静默吞单（`EnqueueOkImpliesJobWasActive`）

- **复现**：`bun run verify:formal`（[`FindingEnqueueOkImpliesJobWasActive.cfg`](../formal/agent-run-lifecycle/FindingEnqueueOkImpliesJobWasActive.cfg)，17 步反例）；源码 [`enqueue.ts`](../packages/api/src/modules/runs/enqueue.ts)、[`run-stream.ts`](../packages/shared/src/run-stream.ts)、[`execute.ts`](../packages/worker/src/runs/execute.ts)。
- **三要素**：① `removeOnComplete: 100` 保留期内，并发第二个 `queue.add({ jobId })` 命中已终态 jobId 静默返回，DB 停在 `queued`；② 概率低；③ 方案 A `queue.add` 后复查状态或按 `runId` 互斥（低–中复杂度），方案 B 交 5 分钟超时对账器兜底（零复杂度）。

---

## 剩余项目级待办

- **外部真实服务与付费模型验收（P0）**：真实 Docling / ASR / 视觉 / Cohere / 企业知识源与 GraphRAG；付费真实模型下的记忆归纳、跨 run 召回、子智能体自有 MCP 调用与结果自检；公开分享页非图片/PDF 格式实屏验收。
- **记忆已知缺口（P0）**：API/UI 暂仅支持平铺主题 `.md`（未管理嵌套子目录）；SDK 原生自动写入不进 `memory_changes` 账本；手工编辑缺旧稿基线保护；父会话子智能体材料不可回顾到子专家；run 保留清理会影响提案来源证据。
- **暂缓与候选**：generated MCP 长期 `config.mcpToken` 加密/哈希存储（待 D-21 对外或有真实外部 Host 使用时重启）；OpenUI 链接 scheme 白名单与知识图片 SVG 处理；`index.html` favicon 替换与真实读屏/200% 缩放验收；SDK 层子智能体深度硬限（当前靠 API 父子校验 + `disallowedTools` 含 `Agent` 保证单层）。
