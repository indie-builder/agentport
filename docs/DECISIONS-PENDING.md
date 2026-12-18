# 待决策事项与项目级待办

> 仅保留当前开放待决策项（`⏳`，4 项：D-21、D-76、D-78、D-88 Stage 4 可选项）与剩余项目级待办；Wave 2 已闭合事项（D-88 Stage 3a ①–⑥、D-89–D-94）归档于文末，更早历史（D-1–D-87）见 Git 历史。未经授权的发布、清库或生产操作不自动执行。

## 开放待决策事项

### D-21 ⏳ 对外程度

- **现状**：多账户 RBAC、全局限流（600/min）与 `/health/metrics` 鉴权已落地，仅容器探针 `/health/live`、`/health/ready` 无鉴权；`/mcp` 仍为单个全局 `PLATFORM_MCP_TOKEN`。
- **当前决定**：**暂不对外**（单机/内部使用）。对外前须补按 agent 发 token、更严读限流与 D-16 Docker socket 升级（D-88 Stage 3a 残留已收敛）。

### D-76 ⏳ 原生 MCP 上游长期凭据隔离边界

- **问题**：原生 stdio/HTTP MCP 的 env/headers 解密后写入当轮 `.mcp.json`（0600），同容器同 uid 的 Bash/技能/插件/stdio 子进程可读取；PreToolUse hook 不是进程级隔离。
- **当前处理**：接受单机受信执行边界（见 [SECURITY.md](SECURITY.md)），仅向原生 MCP 绑定受信代码与最小权限凭据；模型凭据（D-17 代理）与 generated/knowledge/data_domain MCP（按 run 短期 token）已隔离。
- **待决策**：若未来要求沙盒完全接触不到上游长期 secret，需独立引入上游代理或主机侧执行（影响 `packages/shared/src/platform.ts`、`packages/worker/src/index.ts`、`packages/sandbox/src/runner.ts`）。

### D-78 ⏳ `/api/overview?days=7` p95/p99 尾部回归

- **现状**：Bun 1.4.3 下曾现 p95/p99 尾部回归（与 Bun SQL 连接池调度相关）；已加排序索引并完成预聚合优化（c8 下吞吐 +23.6%、p95 -19.7%、p99 -19.4%）。
- **待决策**：保留 pending；跨并发/稀疏 `own` 路径与真实容量形态未做非劣效证明，影响 `packages/api/src/modules/overview/router.ts` 与连接池参数。

### D-88 ⏳ 工具审批可配置策略与可读审计（Stage 4 可选项）

- **现状**：Stage 2（`audit_log.detail` 含 `{toolId, toolName, from, to}` 及 v2 canonicalJson 哈希链/导出）、Stage 3a-2（generated MCP 策略表 + 发起者上下文 + `PreToolUse` / 服务端双重门禁，`deny > ask > allow`）及 Stage 3a 残留 ①–⑥ 已全部落地；同事务审计 `writeAuditInTx` 已覆盖安全策略/审批与工具审批策略变更（`security.policies.*`、`approvals.decide`、`security.tool_policy.*`）、连接器工具关键变更（`tools.batchSetEnabled`/`update`/`delete`）及知识库变更（见 D-92）（参见 [`hooks.ts`](../packages/sandbox/src/hooks.ts)、[`generated.ts`](../packages/api/src/modules/servers/generated.ts)、[`openui.ts`](../packages/api/src/modules/chat/openui.ts)、[`approval-policy.ts`](../packages/api/src/modules/runs/approval-policy.ts)、[`security/router.ts`](../packages/api/src/modules/security/router.ts)、[`servers/router.ts`](../packages/api/src/modules/servers/router.ts)、[`governance.ts`](../packages/db/src/schema/governance.ts)、[`ops.ts`](../packages/db/src/repo/ops.ts)）。
- **待确认**：其余配置类变更（如 `servers`、`tools.create`/`importOpenApi`、`security.violations.update` 及 `agents`/`skills`/`workflows`/`governance` 等仍走 `auditedMutation` / `domainAudit` 非事务 `writeAudit` 的路由）是否统一收敛为同事务审计，以及 Stage 4 是否扩展 `.claude/settings.json` 静态 `permissions` 投影。

---

## 已闭合决策（Wave 2 收敛）

- **D-88 Stage 3a 残留 ①–⑥（✅）**：已闭合复核通过到 `fetch` 发出的取消窗口、未固定版本子级来源解析 fail-closed、`decisionHash` 纳入出站认证头摘要、来源失效审批作废与 409 时序、工具删除级联删除策略表，以及全局策略版本哈希联动。
- **D-89 知识库 `cleanup` 与导入复用共享 blob 竞态（✅）**：已闭合 blob 清理与包导入复用的并发竞态约束。
- **D-90 BullMQ 队列启动就绪与故障恢复（✅）**：已为各队列与调度器补齐启动就绪门槛与异常收敛。
- **D-91 知识库数据包恢复未发布草稿（✅）**：导入路径已校验草稿/发布态指针并重建本库版本索引绑定，禁止绕过 `knowledge.publish`。
- **D-92 知识库变更审计原子性（✅）**：知识库文档变更、移动、标签、删除、重解析与发布已改用同事务审计（`writeAuditInTx`）。
- **D-93 Run 入队异常与并发重投递回滚卡死（`NoStuckEnqueueFailure`，✅）**：已修正跳过认领返回语义与入队失败回滚清理，同步更新 [`AgentRunLifecycle.tla`](../formal/agent-run-lifecycle/AgentRunLifecycle.tla)。
- **D-94 BullMQ 终态保留期并发去重吞单（`EnqueueOkImpliesJobWasActive`，✅）**：已修正 [`enqueue.ts`](../packages/api/src/modules/runs/enqueue.ts) 并发入队去重状态复查与互斥处理，同步通过 TLA+ 不变量检查。

---

## 剩余项目级待办

- **外部真实服务与付费模型验收（P0）**：真实 Docling / ASR / 视觉 / Cohere / 企业知识源与 GraphRAG；付费真实模型下的记忆归纳、跨 run 召回、子智能体自有 MCP 调用与结果自检；公开分享页非图片/PDF 格式实屏验收。
- **记忆已知缺口（P0）**：API/UI 暂仅支持平铺主题 `.md`（未管理嵌套子目录）；SDK 原生自动写入不进 `memory_changes` 账本；手工编辑缺旧稿基线保护；父会话子智能体材料不可回顾到子专家；run 保留清理会影响提案来源证据。
- **暂缓与候选**：generated MCP 长期 `config.mcpToken` 加密/哈希存储（待 D-21 对外或有真实外部 Host 使用时重启）；知识图片 SVG 处理；真实读屏/200% 缩放验收。
