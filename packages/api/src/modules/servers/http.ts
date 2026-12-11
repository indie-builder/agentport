import { fail, isAppError, notFound } from '@agentport/core';
import { repo, schema } from '@agentport/db';
import { errorText, isActiveRunStatus, isTerminalRunStatus, type Principal } from '@agentport/shared';
import { createMcpHandler, fromJsonSchema, McpServer } from '@modelcontextprotocol/server';
import { and, eq, isNull } from 'drizzle-orm';
import type { Hono, MiddlewareHandler } from 'hono';
import { z } from 'zod';

import { resolveRuntimeFlags } from '../../config.js';
import { accessFilter, requireUser } from '../../http/access.js';
import { authApiToken, type AuthenticatedApiToken, checkTokenConcurrency } from '../../http/api-token.js';
import { bearerToken, tokenMatches } from '../../http/bearer.js';
import { requestBodyLimit } from '../../http/body-limit.js';
import type { AppContext, HttpEnv } from '../../http/context.js';
import { INVALID_BEARER_TOKEN_MESSAGE, INVALID_JSON_BODY_MESSAGE } from '../../http/errors.js';
import { access } from '../../http/middleware.js';
import { isRunCancelRequested } from '../../queue/producer.js';
import { auditToolPolicyDenial, createApprovalEvaluator, getRunApprovalTool } from '../runs/approval-policy.js';
import { cancelAgentRun } from '../runs/cancel-run.js';
import { requireRunQueueCapacity } from '../runs/capacity.js';
import { enqueueRunOrRollback } from '../runs/enqueue.js';
import { enforceContentPolicy } from '../security/policy-gate.js';
import { requestToolApproval, serverMcpResponse, validRunToken } from './mcp-endpoint.js';

const APPROVAL_STALE_MESSAGE = '工具审批已失效，调用未执行';
const POLL_MS = 2_000;
const MAX_CONCURRENT_INVOKES = 4;
let activeInvokes = 0;

type UserPrincipal = Extract<Principal, { kind: 'user' }>;

interface AgentInvoker {
  invoke(input: {
    slug: string;
    prompt: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    principal?: UserPrincipal;
    tokenId?: string;
  }): Promise<string>;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return Bun.sleep(ms);
  if (signal.aborted) return Promise.reject(signal.reason);
  let onAbort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([Bun.sleep(ms), aborted]).finally(() => signal.removeEventListener('abort', onAbort));
}

function createInvoker(app: AppContext): AgentInvoker {
  return {
    async invoke({ slug, prompt, timeoutMs, signal, principal, tokenId }): Promise<string> {
      if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0))
        fail('INVALID_INPUT', 'timeoutMs must be a positive finite number');
      if (activeInvokes >= MAX_CONCURRENT_INVOKES) fail('SERVICE_UNAVAILABLE', 'too many concurrent invokes');
      activeInvokes++;
      try {
        const [agent] = await app.db.select().from(schema.agents).where(eq(schema.agents.slug, slug)).limit(1);
        if (!agent) notFound('agent', `agent ${slug} not found`);
        if (!agent.enabled) fail('AGENT_DISABLED', `agent ${slug} is disabled`);
        if (repo.agents.isAgentInactive(agent)) fail('AGENT_DISABLED', `agent ${slug} is archived or deleted`);
        await requireRunQueueCapacity('run queue is full');
        if (signal?.aborted) fail('UPSTREAM_FAILED', 'agent run cancelled');
        const actor = principal ? principal.businessId : 'mcp';
        const actorKind = principal ? ('user' as const) : ('service' as const);
        const subject = principal
          ? { kind: 'user' as const, businessId: principal.businessId }
          : { kind: 'service' as const, serviceId: 'mcp' as const };
        const requestId = crypto.randomUUID();
        const policy = await enforceContentPolicy({
          db: app.db,
          log: app.log,
          requestId,
          actor,
          anthropicBaseUrl: app.config.ANTHROPIC_BASE_URL,
          agentId: agent.id,
          origin: 'mcp',
          sourceKind: 'run_prompt',
          sourceId: requestId,
          texts: [prompt],
          payload: ([text]) => ({ data: text, binding: { slug, prompt } }),
        });
        if (signal?.aborted) fail('UPSTREAM_FAILED', 'agent run cancelled');
        const message = policy.payload;
        const { run, conversationId } = await repo.chat.admitChatRun(app.db, {
          agentId: agent.id,
          message,
          title: `mcp: ${message.slice(0, 60)}`,
          trigger: 'mcp',
          subject,
          ...(agent.publishedVersion === null ? {} : { agentVersion: agent.publishedVersion }),
          ...(policy.eventId === null ? {} : { policyEventId: policy.eventId }),
        });
        const abortRun = async (
          input: { slug: string; promptLength: number } | { reason: 'deadline' },
          msg: string,
        ): Promise<never> => {
          if ((await cancelAgentRun(app, run.id)) !== null) {
            await repo.audit.writeAudit(app.db, app.log, {
              actor,
              actorKind,
              action: 'agent.run.cancelled',
              target: run.id,
              input: { ...input, ...(tokenId !== undefined && { tokenId }) },
              status: 'ok',
            });
          }
          fail('UPSTREAM_FAILED', msg);
        };
        const cancelled = () => abortRun({ slug, promptLength: prompt.length }, 'agent run cancelled');
        if (signal?.aborted) await cancelled();
        await enqueueRunOrRollback(
          app,
          { runId: run.id, agentId: agent.id, conversationId, prompt: message },
          { cleanupMessage: 'MCP enqueue failure cleanup failed', removeJobOnFailure: true },
        );
        await repo.audit.writeAudit(app.db, app.log, {
          actor,
          actorKind,
          action: 'agent.run.requested',
          target: run.id,
          input: { slug, agentId: agent.id, promptLength: prompt.length, ...(tokenId !== undefined && { tokenId }) },
          status: 'ok',
        });
        const deadline = Date.now() + Math.min(timeoutMs ?? agent.timeoutMs, 30 * 60_000);
        let status: string = 'queued';
        while (Date.now() < deadline) {
          if (signal?.aborted) await cancelled();
          try {
            await sleep(Math.min(POLL_MS, Math.max(0, deadline - Date.now())), signal);
          } catch (err) {
            if (signal?.aborted) await cancelled();
            throw err;
          }
          if (signal?.aborted) await cancelled();
          const cur = await repo.chat.getRun(app.db, run.id);
          if (!cur) notFound('run', 'run disappeared');
          status = cur.status;
          if (isTerminalRunStatus(status)) {
            if (status !== 'succeeded')
              fail('UPSTREAM_FAILED', `agent run ${run.id} ended with ${status}${cur.error ? `: ${cur.error}` : ''}`);
            if (signal?.aborted) await cancelled();
            break;
          }
        }
        if (isActiveRunStatus(status)) await abortRun({ reason: 'deadline' }, `agent run ${run.id} timed out`);
        const text = (await repo.chat.listMessages(app.db, conversationId))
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

const approvalPayload = (a: {
  id: string;
  deniedAt: Date | null;
  approvedAt: Date | null;
  expiresAt: Date | null;
}) => ({
  status:
    a.deniedAt !== null
      ? 'denied'
      : a.approvedAt !== null
        ? 'approved'
        : a.expiresAt !== null && a.expiresAt.getTime() <= Date.now()
          ? 'expired'
          : 'pending',
  approvalId: a.id,
  expiresAt: a.expiresAt?.toISOString() ?? null,
});

export function registerServersHttp(app: Hono<HttpEnv>, deps: AppContext & { invoker?: AgentInvoker }): void {
  app.on('POST', '/api/servers/import-file', requestBodyLimit(8 * 1024 * 1024));
  const invoker = deps.invoker ?? createInvoker(deps);
  const mcpRateLimit: MiddlewareHandler<HttpEnv> = async (c, next) => {
    await c.get('context').limit(60, 'mcp:server');
    await next();
  };
  const mcpBodyLimit = requestBodyLimit(1_048_576);
  const expected = resolveRuntimeFlags(deps.config).platformMcpToken;
  app.all(
    '/mcp',
    mcpBodyLimit,
    access({
      kind: 'service',
      boundary: 'mcp',
      reason: 'platform MCP endpoint authenticates with PLATFORM_MCP_TOKEN or API token',
    }),
    async (c) => {
      const context = c.get('context');
      const rawToken = bearerToken(c.req.header('authorization') ?? undefined);
      const isServiceToken = expected !== null && tokenMatches(expected, rawToken);
      let principal: UserPrincipal | undefined;
      let tok: AuthenticatedApiToken | undefined;
      let rows: Array<{ slug: string; name: string; description: string }>;
      if (isServiceToken) {
        context.principal = { kind: 'service', serviceId: 'mcp' };
        await context.limit(60, 'mcp:platform');
        rows = await context.db
          .select({
            slug: schema.agents.slug,
            name: schema.agents.name,
            description: schema.agents.description,
          })
          .from(schema.agents)
          .where(
            and(eq(schema.agents.enabled, true), isNull(schema.agents.archivedAt), isNull(schema.agents.deletedAt)),
          );
      } else {
        if (rawToken === undefined) {
          await context.limitGlobal();
          await context.limit(60, 'mcp:platform');
          context.responseHeaders.set('WWW-Authenticate', 'Bearer realm="agentport-platform"');
          fail('UNAUTHORIZED', INVALID_BEARER_TOKEN_MESSAGE);
        }
        try {
          tok = await authApiToken(context, 'mcp.invoke');
          await context.limit(60, 'mcp:platform');
        } catch (err) {
          await context.limitGlobal();
          if (!isAppError(err) || err.code !== 'RATE_LIMITED') {
            await context.limit(60, 'mcp:platform');
          }
          if (isAppError(err) && err.code === 'UNAUTHORIZED') {
            context.responseHeaders.set('WWW-Authenticate', 'Bearer realm="agentport-platform"');
          }
          throw err;
        }
        principal = requireUser(context);
        const allowed = tok.allowedAgentIds === null ? null : new Set(tok.allowedAgentIds);
        const accessible = await repo.agents.listAgents(context.db, accessFilter(context, 'agents.use'), undefined, {
          enabled: true,
          sort: 'name',
        });
        rows = accessible
          .filter((a) => allowed === null || allowed.has(a.id))
          .map(({ slug, name, description }) => ({ slug, name, description }));
      }
      return createMcpHandler(
        () => {
          const server = new McpServer({ name: 'agentport', version: '1.0.0' });
          for (const spec of rows) {
            server.registerTool(
              `run_${spec.slug.replace(/[^a-z0-9_-]/gi, '_').toLowerCase()}`,
              {
                title: spec.name,
                description: spec.description || `运行智能体 ${spec.name}`,
                inputSchema: fromJsonSchema<Record<string, unknown>>({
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
                }),
              },
              async (args: { prompt?: unknown; timeoutMs?: unknown }, ctx) => {
                const prompt = typeof args.prompt === 'string' ? args.prompt : '';
                if (!prompt)
                  return {
                    content: [{ type: 'text', text: 'prompt is required' }],
                    isError: true,
                  };
                try {
                  if (tok !== undefined) await checkTokenConcurrency(context, tok);
                  const text = await invoker.invoke({
                    slug: spec.slug,
                    prompt,
                    // 客户端断开（tools/call 取消）时 SDK 通过 ctx.mcpReq.signal 通知，run 必须随之停下。
                    signal: ctx.mcpReq.signal,
                    ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}),
                    ...(principal !== undefined ? { principal } : {}),
                    ...(tok !== undefined ? { tokenId: tok.id } : {}),
                  });
                  return { content: [{ type: 'text', text }] };
                } catch (err) {
                  return { content: [{ type: 'text', text: errorText(err) }], isError: true };
                }
              },
            );
          }
          return server;
        },
        {
          onerror: (err) => context.log.error({ err, requestId: context.requestId }, 'platform mcp endpoint error'),
        },
      ).fetch(c.req.raw);
    },
  );
  app.on(
    ['PUT', 'GET'],
    '/tool-approvals/:runId/:serverId/:toolName',
    mcpRateLimit,
    mcpBodyLimit,
    access({
      kind: 'service',
      boundary: 'mcp',
      reason: 'tool approval uses bound run bearer token',
    }),
    async (c) => {
      const context = c.get('context');
      const { runId, serverId, toolName } = c.req.param();
      if (
        c.req.header('x-agentport-run-id') !== runId ||
        !(await validRunToken(context, runId, serverId, bearerToken(c.req.header('authorization'))))
      )
        fail('UNAUTHORIZED', INVALID_BEARER_TOKEN_MESSAGE);
      if (!(await repo.runs.isRunActive(context.db, runId)) || (await isRunCancelRequested(runId)))
        return c.json({ status: 'cancelled', approvalId: null, expiresAt: null });
      const boundApprovalId = c.req.method === 'GET' ? c.req.query('approvalId') : undefined;
      const invalidateAndConflict = async (err?: unknown): Promise<never> => {
        if (err !== undefined) context.log.warn({ err, runId, serverId, toolName }, 'tool approval evaluation failed');
        await context.db.transaction(async (tx) => {
          await repo.runs.lockRunForApproval(tx, runId);
          await repo.runs.supersedeMismatchedApprovals(tx, {
            runId,
            serverId,
            toolName,
            decisionHash: null,
          });
        });
        return fail('CONFLICT', APPROVAL_STALE_MESSAGE);
      };
      const tool = await getRunApprovalTool(context.db, runId, serverId, toolName, context.config.APP_SECRET_KEY).catch(
        invalidateAndConflict,
      );
      if (!tool) return invalidateAndConflict();
      const decision = await createApprovalEvaluator({
        db: context.db,
        runId,
        serverId,
        secretKey: context.config.APP_SECRET_KEY,
      })(tool, undefined, boundApprovalId).catch(invalidateAndConflict);
      if (decision.effectiveMode === 'deny') {
        await auditToolPolicyDenial(context, {
          runId,
          serverId,
          toolName,
          matchedRuleIds: decision.matchedRuleIds,
        });
        if (boundApprovalId === undefined) return c.json({ status: 'denied', approvalId: null, expiresAt: null });
      }
      if (boundApprovalId !== undefined) {
        const bound = decision.approval ?? null;
        if (!bound || decision.effectiveMode !== 'ask' || bound.id !== boundApprovalId)
          fail('CONFLICT', APPROVAL_STALE_MESSAGE);
        return c.json(approvalPayload(bound));
      }
      if (decision.effectiveMode === 'allow') return c.json({ status: 'approved', approvalId: null, expiresAt: null });
      const approval =
        c.req.method === 'PUT'
          ? await requestToolApproval(
              context,
              runId,
              serverId,
              toolName,
              z
                .record(z.string(), z.unknown())
                .parse(await c.req.json().catch(() => fail('INVALID_INPUT', INVALID_JSON_BODY_MESSAGE))),
              decision,
            )
          : decision.approval;
      return c.json(approval ? approvalPayload(approval) : { status: 'pending', approvalId: null, expiresAt: null });
    },
  );
  app.all(
    '/mcp/:serverId',
    mcpRateLimit,
    mcpBodyLimit,
    access({ kind: 'service', boundary: 'mcp', reason: 'MCP endpoint uses bearer/run token' }),
    (c) => serverMcpResponse(c.req.raw, c.get('context'), c.req.param('serverId')),
  );
}
