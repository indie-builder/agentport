import { fail, isAppError, notFound } from '@agentport/core';
import { repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { fromJsonSchema } from '@modelcontextprotocol/server';
import { and, eq, isNull } from 'drizzle-orm';
import type { Context, Hono, MiddlewareHandler } from 'hono';
import { z } from 'zod';

import { resolveRuntimeFlags } from '../../config.js';
import { accessFilter, requireUser } from '../../http/access.js';
import { authApiToken, type AuthenticatedApiToken, checkTokenConcurrency } from '../../http/api-token.js';
import { bearerToken, tokenMatches } from '../../http/bearer.js';
import { requestBodyLimit } from '../../http/body-limit.js';
import type { AppContext, HttpEnv, RequestContext } from '../../http/context.js';
import { INVALID_BEARER_TOKEN_MESSAGE, INVALID_JSON_BODY_MESSAGE } from '../../http/errors.js';
import { access } from '../../http/middleware.js';
import { isRunCancelRequested, openApprovalWake } from '../../queue/producer.js';
import { errText, mcpServerHandler, sleepAbort, textResult } from '../mcp-kit.js';
import { checkPromptPolicy } from '../runs/access.js';
import * as AP from '../runs/approval-policy.js';
import { requireRunQueueCapacity } from '../runs/capacity.js';
import { cancelAgentRun, enqueueRunOrRollback } from '../runs/enqueue.js';
import { requestToolApproval, serverMcpResponse, validRunToken } from './mcp-endpoint.js';

const APPROVAL_STALE_MESSAGE = '工具审批已失效，调用未执行';
const [POLL_MS, MAX_CONCURRENT_INVOKES] = [2_000, 4];
let activeInvokes = 0;

type UserPrincipal = Extract<S.Principal, { kind: 'user' }>;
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
const RUN_AGENT_INPUT_SCHEMA = fromJsonSchema<Record<string, unknown>>({
  type: 'object',
  properties: {
    prompt: { type: 'string', description: '给智能体的任务描述' },
    timeoutMs: { type: 'number', description: '超时毫秒数，默认 10 分钟', exclusiveMinimum: 0 },
  },
  required: ['prompt'],
});

function createInvoker(app: AppContext): AgentInvoker {
  const { db, log } = app;
  return {
    async invoke({ slug, prompt, timeoutMs, signal, principal, tokenId }): Promise<string> {
      if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0))
        fail('INVALID_INPUT', 'timeoutMs must be a positive finite number');
      if (activeInvokes >= MAX_CONCURRENT_INVOKES) fail('SERVICE_UNAVAILABLE', 'too many concurrent invokes');
      activeInvokes++;
      try {
        const [ag] = await db.select().from(schema.agents).where(eq(schema.agents.slug, slug)).limit(1);
        if (!ag) notFound('agent', `agent ${slug} not found`);
        if (!ag.enabled) fail('AGENT_DISABLED', `agent ${slug} is disabled`);
        if (repo.agents.isAgentInactive(ag)) fail('AGENT_DISABLED', `agent ${slug} is archived or deleted`);
        await requireRunQueueCapacity('run queue is full');
        if (signal?.aborted) fail('UPSTREAM_FAILED', 'agent run cancelled');
        const [actor, actorKind] = principal ? [principal.businessId, 'user' as const] : ['mcp', 'service' as const];
        const subject = principal
          ? { kind: 'user' as const, businessId: principal.businessId }
          : { kind: 'service' as const, serviceId: 'mcp' as const };
        const reqId = crypto.randomUUID();
        const policy = await checkPromptPolicy(app, {
          requestId: reqId,
          actor,
          agentId: ag.id,
          origin: 'mcp',
          sourceId: reqId,
          texts: [prompt],
          payload: ([text]) => ({ data: text, binding: { slug, prompt } }),
        });
        if (signal?.aborted) fail('UPSTREAM_FAILED', 'agent run cancelled');
        const msg = policy.payload;
        const a1 = {
          agentId: ag.id,
          message: msg,
          title: `mcp: ${msg.slice(0, 60)}`,
          trigger: 'mcp' as const,
          subject,
        };
        const a2 = {
          ...(ag.publishedVersion !== null && { agentVersion: ag.publishedVersion }),
          ...(policy.eventId !== null && { policyEventId: policy.eventId }),
        };
        const { run, conversationId } = await repo.chat.admitChatRun(db, { ...a1, ...a2 });
        const auditRun = (action: string, input: Record<string, unknown>) =>
          repo.audit.writeAudit(db, log, {
            actor,
            actorKind,
            action,
            target: run.id,
            input: { ...input, ...(tokenId !== undefined && { tokenId }) },
            status: 'ok',
          });
        const abortRun = async (input: Record<string, unknown>, m: string): Promise<never> => {
          if ((await cancelAgentRun(app, run.id)) !== null) await auditRun('agent.run.cancelled', input);
          fail('UPSTREAM_FAILED', m);
        };
        const cancelled = () => abortRun({ slug, promptLength: prompt.length }, 'agent run cancelled');
        if (signal?.aborted) await cancelled();
        await enqueueRunOrRollback(
          app,
          { runId: run.id, agentId: ag.id, conversationId, prompt: msg },
          { cleanupMessage: 'MCP enqueue failure cleanup failed', removeJobOnFailure: true },
        );
        await auditRun('agent.run.requested', { slug, agentId: ag.id, promptLength: prompt.length });
        const deadline = Date.now() + Math.min(timeoutMs ?? ag.timeoutMs, 30 * 60_000);
        let status: string = 'queued';
        while (Date.now() < deadline) {
          if (signal?.aborted) await cancelled();
          try {
            await sleepAbort(Math.min(POLL_MS, Math.max(0, deadline - Date.now())), signal);
          } catch (err) {
            if (signal?.aborted) await cancelled();
            throw err;
          }
          if (signal?.aborted) await cancelled();
          const cur = (await repo.chat.getRun(db, run.id)) ?? notFound('run', 'run disappeared');
          status = cur.status;
          if (S.isTerminalRunStatus(status)) {
            if (status !== 'succeeded')
              fail('UPSTREAM_FAILED', `agent run ${run.id} ended with ${status}${cur.error ? `: ${cur.error}` : ''}`);
            if (signal?.aborted) await cancelled();
            break;
          }
        }
        if (S.isActiveRunStatus(status)) await abortRun({ reason: 'deadline' }, `agent run ${run.id} timed out`);
        const msgs = await repo.chat.listMessages(db, conversationId);
        return (
          msgs
            .filter((m) => m.role === 'assistant')
            .map((m) => repo.chat.messageText(m.content) ?? '')
            .filter(Boolean)
            .join('\n\n') || '（智能体没有产生文本输出）'
        );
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
  status: a.deniedAt
    ? 'denied'
    : a.approvedAt
      ? 'approved'
      : a.expiresAt && a.expiresAt.getTime() <= Date.now()
        ? 'expired'
        : 'pending',
  approvalId: a.id,
  expiresAt: a.expiresAt?.toISOString() ?? null,
});

async function resolvePlatformMcpAuth(c: RequestContext, expected: string | null, rawToken: string | undefined) {
  if (expected !== null && tokenMatches(expected, rawToken)) {
    c.principal = { kind: 'service', serviceId: 'mcp' };
    await c.limit(60, 'mcp:platform');
    const a = schema.agents;
    const rows = await c.db
      .select({ slug: a.slug, name: a.name, description: a.description })
      .from(a)
      .where(and(eq(a.enabled, true), isNull(a.archivedAt), isNull(a.deletedAt)));
    return {
      rows,
      principal: undefined as UserPrincipal | undefined,
      tok: undefined as AuthenticatedApiToken | undefined,
    };
  }
  if (rawToken === undefined) {
    await c.limitGlobal();
    await c.limit(60, 'mcp:platform');
    c.responseHeaders.set('WWW-Authenticate', 'Bearer realm="agentport-platform"');
    fail('UNAUTHORIZED', INVALID_BEARER_TOKEN_MESSAGE);
  }
  let tok: AuthenticatedApiToken;
  try {
    tok = await authApiToken(c, 'mcp.invoke');
    await c.limit(60, 'mcp:platform');
  } catch (err) {
    await c.limitGlobal();
    if (!isAppError(err) || err.code !== 'RATE_LIMITED') await c.limit(60, 'mcp:platform');
    if (isAppError(err) && err.code === 'UNAUTHORIZED')
      c.responseHeaders.set('WWW-Authenticate', 'Bearer realm="agentport-platform"');
    throw err;
  }
  const principal = requireUser(c);
  const allowed = tok.allowedAgentIds === null ? null : new Set(tok.allowedAgentIds);
  const list = await repo.agents.listAgents(c.db, accessFilter(c, 'agents.use'), undefined, {
    enabled: true,
    sort: 'name',
  });
  const rows = list
    .filter((a) => allowed === null || allowed.has(a.id))
    .map(({ slug, name, description }) => ({ slug, name, description }));
  return { rows, principal, tok };
}

async function handleToolApproval(c: Context<HttpEnv>) {
  const ctx = c.get('context');
  const { runId = '', serverId = '', toolName = '' } = c.req.param();
  const statusJson = (status: string) => c.json({ status, approvalId: null, expiresAt: null });
  const tokOk = await validRunToken(ctx, runId, serverId, bearerToken(c.req.header('authorization')));
  if (c.req.header('x-agentport-run-id') !== runId || !tokOk) fail('UNAUTHORIZED', INVALID_BEARER_TOKEN_MESSAGE);
  if (!(await repo.runs.isRunActive(ctx.db, runId)) || (await isRunCancelRequested(runId)))
    return statusJson('cancelled');
  const boundId = c.req.method === 'GET' ? c.req.query('approvalId') : undefined;
  const rawWait = c.req.method === 'GET' ? c.req.query('waitMs') : undefined;
  const parsedWait = rawWait !== undefined && /^\d+$/.test(rawWait) ? Number(rawWait) : 0;
  const waitMs = Math.min(S.APPROVAL_LONG_POLL_MAX_MS, Math.max(0, parsedWait));
  const invalidate = async (err?: unknown): Promise<never> => {
    if (err !== undefined) ctx.log.warn({ err, runId, serverId, toolName }, 'tool approval evaluation failed');
    await ctx.db.transaction(async (tx) => {
      await repo.runs.lockRunForApproval(tx, runId);
      await repo.runs.supersedeMismatchedApprovals(tx, { runId, serverId, toolName, decisionHash: null });
    });
    return fail('CONFLICT', APPROVAL_STALE_MESSAGE);
  };
  const key = ctx.config.APP_SECRET_KEY;
  const tool =
    (await AP.getRunApprovalTool(ctx.db, runId, serverId, toolName, key).catch(invalidate)) ?? (await invalidate());
  const evaluate = AP.createApprovalEvaluator({ db: ctx.db, runId, serverId, secretKey: key });
  const checkBound = async (id: string) => {
    if (!(await repo.runs.isRunActive(ctx.db, runId)) || (await isRunCancelRequested(runId)))
      return { kind: 'cancelled' as const };
    const d = await evaluate(tool, undefined, id).catch(invalidate);
    if (d.effectiveMode === 'deny') {
      await AP.auditToolPolicyDenial(ctx, { runId, serverId, toolName, matchedRuleIds: d.matchedRuleIds });
    }
    if (!d.approval || d.effectiveMode !== 'ask' || d.approval.id !== id) fail('CONFLICT', APPROVAL_STALE_MESSAGE);
    return { kind: 'approval' as const, payload: approvalPayload(d.approval) };
  };
  if (boundId !== undefined) {
    let cur = await checkBound(boundId);
    if (cur.kind === 'cancelled') return statusJson('cancelled');
    const sig = c.req.raw.signal;
    if (cur.payload.status !== 'pending' || waitMs <= 0 || sig.aborted) return c.json(cur.payload);
    const expiresAtMs = cur.payload.expiresAt ? Date.parse(cur.payload.expiresAt) : Number.POSITIVE_INFINITY;
    const budgetMs = Math.min(waitMs, Math.max(0, expiresAtMs - Date.now()));
    if (budgetMs <= 0) return c.json(cur.payload);
    const woken = Promise.withResolvers<void>();
    const wake = openApprovalWake(boundId, runId, () => woken.resolve());
    const onAbort = () => woken.resolve();
    sig.addEventListener('abort', onAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const subState = await Promise.race([
        wake.ready.then(
          () => 'ready' as const,
          (err) => (
            ctx.log.warn({ err, runId, approvalId: boundId }, 'approval wake subscribe failed'),
            'failed' as const
          ),
        ),
        woken.promise.then(() => 'woken' as const),
      ]);
      if (subState === 'failed' || sig.aborted) return c.json(cur.payload);
      if (subState === 'ready') {
        cur = await checkBound(boundId);
        if (cur.kind === 'cancelled') return statusJson('cancelled');
        if (cur.payload.status !== 'pending' || sig.aborted) return c.json(cur.payload);
        timer = setTimeout(() => woken.resolve(), budgetMs);
        timer.unref();
        await woken.promise;
      }
    } finally {
      clearTimeout(timer);
      sig.removeEventListener('abort', onAbort);
      wake.close();
    }
    if (sig.aborted) return c.json(cur.payload);
    const after = await checkBound(boundId);
    return after.kind === 'cancelled' ? statusJson('cancelled') : c.json(after.payload);
  }
  const dec = await evaluate(tool, undefined, undefined).catch(invalidate);
  if (dec.effectiveMode === 'deny') {
    await AP.auditToolPolicyDenial(ctx, { runId, serverId, toolName, matchedRuleIds: dec.matchedRuleIds });
    return statusJson('denied');
  }
  if (dec.effectiveMode === 'allow') return statusJson('approved');
  const body =
    c.req.method === 'PUT'
      ? z
          .record(z.string(), z.unknown())
          .parse(await c.req.json().catch(() => fail('INVALID_INPUT', INVALID_JSON_BODY_MESSAGE)))
      : undefined;
  const approval = body ? await requestToolApproval(ctx, runId, serverId, toolName, body, dec) : dec.approval;
  return approval ? c.json(approvalPayload(approval)) : statusJson('pending');
}

export function registerServersHttp(app: Hono<HttpEnv>, deps: AppContext & { invoker?: AgentInvoker }): void {
  app.on('POST', '/api/servers/import-file', requestBodyLimit(8 * 1024 * 1024));
  const invoker = deps.invoker ?? createInvoker(deps);
  const mcpRate: MiddlewareHandler<HttpEnv> = async (c, next) => (
    await c.get('context').limit(60, 'mcp:server'),
    next()
  );
  const mcpBody = requestBodyLimit(1_048_576);
  const expected = resolveRuntimeFlags(deps.config).platformMcpToken;
  const mcpAccess = (reason: string) => access({ kind: 'service', boundary: 'mcp', reason });

  app.all(
    '/mcp',
    mcpBody,
    mcpAccess('platform MCP endpoint authenticates with PLATFORM_MCP_TOKEN or API token'),
    async (c) => {
      const ctx = c.get('context');
      const auth = await resolvePlatformMcpAuth(ctx, expected, bearerToken(c.req.header('authorization') ?? undefined));
      return mcpServerHandler(
        'agentport',
        (server) => {
          for (const spec of auth.rows) {
            const name = `run_${spec.slug.replace(/[^a-z0-9_-]/gi, '_').toLowerCase()}`;
            const cfg = {
              title: spec.name,
              description: spec.description || `运行智能体 ${spec.name}`,
              inputSchema: RUN_AGENT_INPUT_SCHEMA,
            };
            server.registerTool(name, cfg, async (args: { prompt?: unknown; timeoutMs?: unknown }, rCtx) => {
              const prompt = typeof args.prompt === 'string' ? args.prompt : '';
              if (!prompt) return errText('prompt is required');
              try {
                if (auth.tok !== undefined) await checkTokenConcurrency(ctx, auth.tok);
                const inv = {
                  slug: spec.slug,
                  prompt,
                  signal: rCtx.mcpReq.signal,
                  ...(typeof args.timeoutMs === 'number' && { timeoutMs: args.timeoutMs }),
                  ...(auth.principal && { principal: auth.principal }),
                  ...(auth.tok && { tokenId: auth.tok.id }),
                };
                return textResult(await invoker.invoke(inv));
              } catch (err) {
                return errText(S.errorText(err));
              }
            });
          }
        },
        (err) => ctx.log.error({ err, requestId: ctx.requestId }, 'platform mcp endpoint error'),
      ).fetch(c.req.raw);
    },
  );

  app.on(
    ['PUT', 'GET'],
    '/tool-approvals/:runId/:serverId/:toolName',
    mcpRate,
    mcpBody,
    mcpAccess('tool approval uses bound run bearer token'),
    handleToolApproval,
  );
  app.all('/mcp/:serverId', mcpRate, mcpBody, mcpAccess('MCP endpoint uses bearer/run token'), (c) =>
    serverMcpResponse(c.req.raw, c.get('context'), c.req.param('serverId')),
  );
}
