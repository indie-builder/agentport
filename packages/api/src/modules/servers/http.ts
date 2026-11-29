import * as core from '@agentport/core';
import { repo, schema } from '@agentport/db';
import * as sp from '@agentport/shared';
import { createMcpHandler, fromJsonSchema, McpServer } from '@modelcontextprotocol/server';
import { eq } from 'drizzle-orm';
import type { Context, Hono, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { resolveRuntimeFlags } from '../../config.js';
import { bearerToken, tokenMatches } from '../../http/bearer.js';
import { requestBodyLimit } from '../../http/body-limit.js';
import type { AppContext, HttpEnv, RequestContext } from '../../http/context.js';
import { INVALID_BEARER_TOKEN_MESSAGE, INVALID_JSON_BODY_MESSAGE } from '../../http/errors.js';
import { access } from '../../http/middleware.js';
import { isRunCancelRequested, publishChannelEventSafely } from '../../queue/producer.js';
import { buildDataDomainServer } from '../data-domains/mcp.js';
import { buildKnowledgeServer } from '../knowledge/mcp.js';
import * as ap from '../runs/approval-policy.js';
import { cancelAgentRun } from '../runs/cancel-run.js';
import { requireRunQueueCapacity } from '../runs/capacity.js';
import { enqueueRunOrRollback } from '../runs/enqueue.js';
import { summarizeToolArguments } from '../runs/tool-arguments.js';
import { checkOutboundToolArgs } from '../security/outbound-policy.js';
import { enforceContentPolicy } from '../security/policy-gate.js';
import { buildGeneratedServer } from './generated.js';
import { listTools, str, toApiServer } from './repo.js';

const APPROVAL_STALE_MESSAGE = '工具审批已失效，调用未执行';
let activeInvokes = 0;
type AgentInvoker = {
  invoke(i: {
    slug: string;
    prompt: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<string>;
};
export type ServersHttpDependencies = AppContext & { invoker?: AgentInvoker };
type ApprovalRow = NonNullable<
  Awaited<ReturnType<ReturnType<typeof ap.createApprovalEvaluator>>>['approval']
>;
const statusRes = (status: string) => ({ status, approvalId: null, expiresAt: null });

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return Bun.sleep(ms);
  if (signal.aborted) return Promise.reject(signal.reason);
  let onAbort = () => {};
  const aborted = new Promise<never>((_, rej) => {
    onAbort = () => rej(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([Bun.sleep(ms), aborted]).finally(() =>
    signal.removeEventListener('abort', onAbort),
  );
}

function createInvoker(app: AppContext): AgentInvoker {
  const auditMcp = (runId: string, action: string, input: unknown) =>
    repo.audit.writeAudit(app.db, app.log, {
      actor: 'mcp',
      actorKind: 'service',
      action,
      target: runId,
      input,
      status: 'ok',
    });

  return {
    async invoke({ slug, prompt, timeoutMs, signal }): Promise<string> {
      if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0))
        core.fail('INVALID_INPUT', 'timeoutMs must be a positive finite number');
      if (activeInvokes >= 4) core.fail('SERVICE_UNAVAILABLE', 'too many concurrent invokes');
      activeInvokes++;
      try {
        const [agent] = await app.db
          .select()
          .from(schema.agents)
          .where(eq(schema.agents.slug, slug))
          .limit(1);
        if (!agent) core.notFound('agent', `agent ${slug} not found`);
        if (!agent.enabled) core.fail('AGENT_DISABLED', `agent ${slug} is disabled`);
        if (repo.agentLifecycle.isAgentInactive(agent))
          core.fail('AGENT_DISABLED', `agent ${slug} is archived or deleted`);
        await requireRunQueueCapacity('run queue is full');
        if (signal?.aborted) core.fail('UPSTREAM_FAILED', 'agent run cancelled');

        const reqId = crypto.randomUUID();
        const policy = await enforceContentPolicy({
          db: app.db,
          log: app.log,
          requestId: reqId,
          actor: 'mcp',
          anthropicBaseUrl: app.config.ANTHROPIC_BASE_URL,
          agentId: agent.id,
          origin: 'mcp',
          sourceKind: 'run_prompt',
          sourceId: reqId,
          texts: [prompt],
          payload: ([text]) => ({ data: text, binding: { slug, prompt } }),
        });
        if (signal?.aborted) core.fail('UPSTREAM_FAILED', 'agent run cancelled');
        const message = policy.payload;
        const verOpt =
          agent.publishedVersion === null ? {} : { agentVersion: agent.publishedVersion };
        const polOpt = policy.eventId === null ? {} : { policyEventId: policy.eventId };
        const { run, conversationId } = await repo.chat.admitChatRun(app.db, {
          agentId: agent.id,
          message,
          title: `mcp: ${message.slice(0, 60)}`,
          trigger: 'mcp',
          subject: { kind: 'service', serviceId: 'mcp' },
          ...verOpt,
          ...polOpt,
        });
        const abortRun = async (input: unknown, msg: string) => {
          if ((await cancelAgentRun(app, run.id)) !== null)
            await auditMcp(run.id, 'agent.run.cancelled', input);
          core.fail('UPSTREAM_FAILED', msg);
        };
        const cancelled = () =>
          abortRun({ slug, promptLength: prompt.length }, 'agent run cancelled');
        if (signal?.aborted) await cancelled();

        const runJob = { runId: run.id, agentId: agent.id, conversationId, prompt: message };
        const eqOpts = {
          cleanupMessage: 'MCP enqueue failure cleanup failed',
          removeJobOnFailure: true,
        };
        await enqueueRunOrRollback(app, runJob, eqOpts);
        await auditMcp(run.id, 'agent.run.requested', {
          slug,
          agentId: agent.id,
          promptLength: prompt.length,
        });

        const deadline = Date.now() + Math.min(timeoutMs ?? agent.timeoutMs, 30 * 60_000);
        let status = 'queued';
        while (Date.now() < deadline) {
          if (signal?.aborted) await cancelled();
          try {
            await sleep(Math.min(2_000, Math.max(0, deadline - Date.now())), signal);
          } catch (err) {
            if (signal?.aborted) await cancelled();
            throw err;
          }
          if (signal?.aborted) await cancelled();
          const cur = await repo.chat.getRun(app.db, run.id);
          if (!cur) core.notFound('run', 'run disappeared');
          status = cur.status;
          if (sp.isTerminalRunStatus(status)) {
            if (status !== 'succeeded') {
              const tail = cur.error ? `: ${cur.error}` : '';
              core.fail('UPSTREAM_FAILED', `agent run ${run.id} ended with ${status}${tail}`);
            }
            if (signal?.aborted) await cancelled();
            break;
          }
        }
        if (sp.isActiveRunStatus(status))
          await abortRun({ reason: 'deadline' }, `agent run ${run.id} timed out`);

        const msgs = await repo.chat.listMessages(app.db, conversationId);
        const text = msgs
          .filter((m) => m.role === 'assistant')
          .map((m) => repo.chat.messageText(m.content) ?? '')
          .filter(Boolean)
          .join('\n\n');
        return text || '（智能体没有产生文本输出）';
      } finally {
        activeInvokes--;
      }
    },
  };
}

function agentHandler(
  invoker: AgentInvoker,
  specs: Array<{ slug: string; name: string; description: string }>,
  onerror: (err: unknown) => void,
) {
  return createMcpHandler(
    () => {
      const server = new McpServer({ name: 'agentport', version: '1.0.0' });
      const inputSchema = fromJsonSchema<Record<string, unknown>>({
        type: 'object',
        properties: {
          prompt: { type: 'string', description: '给智能体的任务描述' },
          timeoutMs: {
            type: 'number',
            description: '超时毫秒数，默认 10 分钟',
            exclusiveMinimum: 0,
          },
        },
        required: ['prompt'],
      });
      for (const spec of specs) {
        const meta = {
          title: spec.name,
          description: spec.description || `运行智能体 ${spec.name}`,
          inputSchema,
        };
        server.registerTool(
          `run_${spec.slug.replace(/[^a-z0-9_-]/gi, '_').toLowerCase()}`,
          meta,
          async (args: { prompt?: unknown; timeoutMs?: unknown }, ctx) => {
            const prompt = typeof args.prompt === 'string' ? args.prompt : '';
            if (!prompt)
              return { content: [{ type: 'text', text: 'prompt is required' }], isError: true };
            try {
              const tOpt = typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {};
              // 客户端断开（tools/call 取消）时 SDK 通过 ctx.mcpReq.signal 通知，run 必须随之停下。
              const text = await invoker.invoke({
                slug: spec.slug,
                prompt,
                signal: ctx.mcpReq.signal,
                ...tOpt,
              });
              return { content: [{ type: 'text', text }] };
            } catch (err) {
              return { content: [{ type: 'text', text: sp.errorText(err) }], isError: true };
            }
          },
        );
      }
      return server;
    },
    { onerror },
  );
}

function approvalPayload(approval: ApprovalRow | null) {
  if (!approval) return statusRes('pending');
  const status =
    approval.deniedAt !== null
      ? 'denied'
      : approval.approvedAt !== null
        ? 'approved'
        : approval.expiresAt !== null && approval.expiresAt.getTime() <= Date.now()
          ? 'expired'
          : 'pending';
  return { status, approvalId: approval.id, expiresAt: approval.expiresAt?.toISOString() ?? null };
}

async function notifyToolApproval(app: AppContext, approval: ApprovalRow, runId: string) {
  const ch = approval.channelId;
  const safe = <T>(p: Promise<T>, ctx: Record<string, unknown>, msg: string) =>
    p.catch((err: unknown) => {
      app.log.warn({ err, ...ctx, approvalId: approval.id }, msg);
      return undefined;
    });
  const recipients =
    (ch === null
      ? await safe(
          repo.runs.getRunInitiator(app.db, runId).then((r) => (r ? [r] : [])),
          { runId },
          'approval recipient lookup failed',
        )
      : await safe(
          repo.channels.listChannelApproverBusinessIds(app.db, ch),
          { channelId: ch },
          'channel approver lookup failed',
        )) ?? [];
  const [title, body, link, sourceId, warn] =
    ch === null
      ? [
          '工具调用等待审批',
          `工具 ${approval.toolName} 正在等待你的批准`,
          `/runs/${runId}`,
          `approval:${runId}:${approval.id}`,
          'approval notification failed',
        ]
      : [
          '频道工具调用等待审批',
          `工具 ${approval.toolName} 正在等待你批准`,
          `/channels/${ch}`,
          `channel-approval:${approval.id}`,
          'channel approval notification failed',
        ];
  await Promise.all(
    recipients.map((businessId) =>
      safe(
        repo.notifications.createNotification(app.db, {
          businessId,
          kind: 'approval',
          title,
          body,
          link,
          sourceId,
        }),
        { businessId, runId },
        warn,
      ),
    ),
  );
  if (ch !== null) {
    const evt = {
      type: 'approval.requested' as const,
      channelId: ch,
      runId,
      approvalId: approval.id,
      toolName: approval.toolName,
    };
    await publishChannelEventSafely(app.log, ch, evt, { runId, approvalId: approval.id });
  }
}

async function requestToolApproval(
  app: AppContext,
  runId: string,
  serverId: string,
  toolName: string,
  args: Record<string, unknown>,
  expected: { decisionHash: string },
) {
  if (await isRunCancelRequested(runId)) core.fail('CONFLICT', '运行已取消，调用未执行');
  const approval = await app.db.transaction(async (tx) => {
    const run = await repo.runs.lockRunForApproval(tx, runId);
    if (run?.status !== 'running' && run?.status !== 'queued') return null;
    const tool = await ap.getRunApprovalTool(tx, runId, serverId, toolName);
    if (!tool) return null;
    const decision = await ap.evaluateLockedApproval(tx, runId, serverId, tool);
    if (decision?.effectiveMode !== 'ask' || decision.decisionHash !== expected.decisionHash)
      return null;
    const created = await repo.runs.requestApproval(tx, {
      runId,
      serverId,
      toolName,
      decisionHash: decision.decisionHash,
      expiresAt: new Date(Date.now() + app.config.APPROVAL_WAIT_MS),
      argumentsSummary: summarizeToolArguments(args),
    });
    if (created.approvedAt !== null || created.deniedAt !== null) return created;
    const owner = await repo.runs.getRunInitiator(tx, runId);
    if (owner === null) return created;
    const server = await repo.servers.getServer(tx, serverId);
    const payload = {
      runId,
      approvalId: created.id,
      serverId,
      serverName: server?.name ?? null,
      toolName: created.toolName,
      channelId: created.channelId,
      matchedRuleIds: decision.matchedRuleIds,
      expiresAt: created.expiresAt?.toISOString() ?? null,
    };
    await repo.integrations.enqueueWebhookEvent(tx, {
      eventType: 'approval.requested',
      sourceId: `approval:${runId}:${created.id}`,
      ownerBusinessId: owner,
      payload: JSON.stringify(payload),
    });
    return created;
  });
  if (!approval) core.fail('CONFLICT', '工具审批判定已变更，调用未执行');
  if (approval.approvedAt === null && approval.deniedAt === null)
    await notifyToolApproval(app, approval, runId);
  return approval;
}

async function validRunToken(
  ctx: RequestContext,
  runId: string | null,
  serverId: string,
  token: string | undefined,
) {
  if (!runId) return false;
  const rt = await repo.runs.getRunToken(ctx.db, runId, serverId);
  return (
    rt?.hash != null &&
    rt.expiresAt !== null &&
    rt.expiresAt.getTime() > Date.now() &&
    tokenMatches(rt.hash, token, core.hashMcpToken)
  );
}

function unauthMcp(ctx: RequestContext, realm = 'agentport-mcp'): never {
  ctx.responseHeaders.set('WWW-Authenticate', `Bearer realm="${realm}"`);
  core.fail('UNAUTHORIZED', INVALID_BEARER_TOKEN_MESSAGE);
}

async function buildGeneratedMcp(ctx: RequestContext, serverId: string, boundRunId: string | null) {
  const cur = await repo.servers.getServer(ctx.db, serverId);
  if (!cur) throw new Error('连接器已不存在');
  const snap = boundRunId
    ? await repo.runs.getRunServerSnapshot(ctx.db, boundRunId, serverId)
    : null;
  const server = snap
    ? {
        kind: snap.kind,
        name: snap.name,
        baseUrl: str(snap.config.baseUrl),
        headers: snap.secretsEncrypted
          ? await core.decryptSecrets(snap.secretsEncrypted, ctx.config.APP_SECRET_KEY)
          : {},
      }
    : await toApiServer(cur, ctx.config.APP_SECRET_KEY);
  if (server.kind !== 'generated') throw new Error('连接器不是生成式 MCP');
  const tools = snap?.tools ?? (await listTools(ctx.db, serverId));
  const agentId = boundRunId ? await repo.runs.getRunAgentId(ctx.db, boundRunId) : null;
  const runHooks = boundRunId
    ? {
        evaluateApproval: ap.createApprovalEvaluator({ db: ctx.db, runId: boundRunId, serverId }),
        isRunActive: async () =>
          (await repo.runs.isRunActive(ctx.db, boundRunId)) &&
          !(await isRunCancelRequested(boundRunId)),
        onApprovalRequired: async (
          toolName: string,
          args: Record<string, unknown>,
          decision: { decisionHash: string },
        ) => {
          await requestToolApproval(ctx, boundRunId, serverId, toolName, args, decision);
        },
      }
    : {};
  return buildGeneratedServer({
    name: server.name,
    baseUrl: server.baseUrl,
    headers: server.headers,
    tools,
    nodeEnv: ctx.config.NODE_ENV,
    privateHostAllowlist: ctx.config.GENERATED_PRIVATE_HOST_ALLOWLIST,
    checkOutbound: (toolName, args) =>
      checkOutboundToolArgs({
        db: ctx.db,
        agentId,
        runId: boundRunId,
        sourceId: `${serverId}/${toolName}`,
        args,
      }),
    onDenied: (toolName, args, matchedRuleIds) =>
      ap.auditToolPolicyDenial(ctx, {
        runId: boundRunId,
        serverId,
        toolName,
        args,
        ...(matchedRuleIds && { matchedRuleIds }),
      }),
    ...runHooks,
  });
}

async function serverMcpResponse(request: Request, ctx: RequestContext, serverId: string) {
  const row = await repo.servers.getServer(ctx.db, serverId);
  const runId = request.headers.get('x-agentport-run-id');
  const token = bearerToken(request.headers.get('authorization') ?? undefined);
  const hasRunToken = await validRunToken(ctx, runId, serverId, token);
  if (row?.kind === 'knowledge' || row?.kind === 'data_domain') {
    if (!runId || !hasRunToken) unauthMcp(ctx);
    const isK = row.kind === 'knowledge';
    const targetId = row.config[isK ? 'knowledgeBaseId' : 'dataDomainId'];
    if (typeof targetId !== 'string')
      core.fail('NOT_FOUND', isK ? 'knowledge server unbound' : 'data domain server unbound');
    const common = { db: ctx.db, serverId, runId, secretKey: ctx.config.APP_SECRET_KEY };
    const handler = isK
      ? buildKnowledgeServer({
          ...common,
          baseId: targetId,
          knowledgeDir: ctx.config.KNOWLEDGE_DIR,
        })
      : buildDataDomainServer({
          ...common,
          dataDomainId: targetId,
          wrenRuntimeUrl: ctx.config.WREN_RUNTIME_URL,
          log: ctx.log,
        });
    return handler.fetch(request);
  }
  if (row?.kind !== 'generated') core.fail('NOT_FOUND', 'generated server not found');
  if (!hasRunToken && !tokenMatches(row.config.mcpToken, token)) unauthMcp(ctx);
  const boundRunId = hasRunToken ? runId : null;
  return createMcpHandler(() => buildGeneratedMcp(ctx, serverId, boundRunId), {
    onerror: (err) => ctx.log.error({ err, serverId, runId: boundRunId }, 'mcp endpoint error'),
  }).fetch(request);
}

async function handleToolApproval(c: Context<HttpEnv>) {
  const ctx = c.get('context');
  const { runId = '', serverId = '', toolName = '' } = c.req.param();
  const token = bearerToken(c.req.header('authorization'));
  if (
    c.req.header('x-agentport-run-id') !== runId ||
    !(await validRunToken(ctx, runId, serverId, token))
  )
    core.fail('UNAUTHORIZED', INVALID_BEARER_TOKEN_MESSAGE);
  if (!(await repo.runs.isRunActive(ctx.db, runId)) || (await isRunCancelRequested(runId)))
    return c.json(statusRes('cancelled'));
  const boundId = c.req.method === 'GET' ? c.req.query('approvalId') : undefined;
  const evalFailed = (err: unknown) => {
    ctx.log.warn({ err, runId, serverId, toolName }, 'tool approval evaluation failed');
    return boundId === undefined
      ? core.fail('FORBIDDEN', '无法确认工具审批判定，调用未执行')
      : core.fail('CONFLICT', APPROVAL_STALE_MESSAGE);
  };
  const tool = await ap.getRunApprovalTool(ctx.db, runId, serverId, toolName).catch(evalFailed);
  if (!tool) {
    await ctx.db.transaction(async (tx) => {
      await repo.runs.lockRunForApproval(tx, runId);
      await repo.runs.supersedeMismatchedApprovals(tx, {
        runId,
        serverId,
        toolName,
        decisionHash: null,
      });
    });
    if (boundId !== undefined) core.fail('CONFLICT', APPROVAL_STALE_MESSAGE);
    core.fail('NOT_FOUND', 'approval tool not found');
  }
  const decision = await ap
    .createApprovalEvaluator({ db: ctx.db, runId, serverId })(tool, undefined, boundId)
    .catch(evalFailed);
  if (decision.effectiveMode === 'deny') {
    await ap.auditToolPolicyDenial(ctx, {
      runId,
      serverId,
      toolName,
      matchedRuleIds: decision.matchedRuleIds,
    });
    if (boundId === undefined) return c.json(statusRes('denied'));
  }
  if (boundId !== undefined) {
    const bound = decision.approval ?? null;
    if (!bound || decision.effectiveMode !== 'ask' || bound.id !== boundId)
      core.fail('CONFLICT', APPROVAL_STALE_MESSAGE);
    return c.json(approvalPayload(bound));
  }
  if (decision.effectiveMode === 'allow') return c.json(statusRes('approved'));
  let approval = decision.approval;
  if (c.req.method === 'PUT') {
    const raw = await c.req
      .json()
      .catch(() => core.fail('INVALID_INPUT', INVALID_JSON_BODY_MESSAGE));
    const args = z.record(z.string(), z.unknown()).parse(raw);
    approval = await requestToolApproval(ctx, runId, serverId, toolName, args, decision);
  }
  return c.json(approvalPayload(approval));
}

export function registerServersHttp(app: Hono<HttpEnv>, deps: ServersHttpDependencies): void {
  app.on('POST', '/api/servers/import-file', requestBodyLimit(8 * 1024 * 1024));
  const invoker = deps.invoker ?? createInvoker(deps);
  const mcpLimit: MiddlewareHandler<HttpEnv> = async (c, next) => {
    await c.get('context').limit(60, c.req.path === '/mcp' ? 'mcp:platform' : 'mcp:server');
    await next();
  };
  const bodyLimit = requestBodyLimit(1_048_576);
  const svc = (reason: string) => access({ kind: 'service', boundary: 'mcp', reason });
  const expected = resolveRuntimeFlags(deps.config).platformMcpToken;
  if (expected === null) deps.log.warn('PLATFORM_MCP_TOKEN not set; /mcp disabled');
  else {
    const authSvc = svc('platform MCP endpoint authenticates with PLATFORM_MCP_TOKEN');
    app.all('/mcp', mcpLimit, bodyLimit, authSvc, async (c) => {
      const ctx = c.get('context');
      if (!tokenMatches(expected, bearerToken(c.req.header('authorization'))))
        unauthMcp(ctx, 'agentport-platform');
      const { slug, name, description } = schema.agents;
      const rows = await ctx.db
        .select({ slug, name, description })
        .from(schema.agents)
        .where(eq(schema.agents.enabled, true));
      return agentHandler(invoker, rows, (err) =>
        ctx.log.error({ err, requestId: ctx.requestId }, 'platform mcp endpoint error'),
      ).fetch(c.req.raw);
    });
  }
  const approvalSvc = svc('tool approval uses bound run bearer token');
  app.on(
    ['PUT', 'GET'],
    '/tool-approvals/:runId/:serverId/:toolName',
    mcpLimit,
    bodyLimit,
    approvalSvc,
    handleToolApproval,
  );
  app.all(
    '/mcp/:serverId',
    mcpLimit,
    bodyLimit,
    svc('MCP endpoint uses bearer/run token'),
    async (c) => serverMcpResponse(c.req.raw, c.get('context'), c.req.param('serverId')),
  );
}
