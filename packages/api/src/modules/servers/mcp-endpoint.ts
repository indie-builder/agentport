import { decryptSecrets, fail, hashMcpToken } from '@agentport/core';
import { newId, repo, schema } from '@agentport/db';
import { buildWebhookEventEnvelope, isActiveRunStatus } from '@agentport/shared';
import { createMcpHandler, type McpHttpHandler } from '@modelcontextprotocol/server';
import { eq } from 'drizzle-orm';
import { LRUCache } from 'lru-cache';

import { bearerToken, tokenMatches } from '../../http/bearer.js';
import type { AppContext, RequestContext } from '../../http/context.js';
import { INVALID_BEARER_TOKEN_MESSAGE } from '../../http/errors.js';
import {
  isRunCancelRequested,
  openRunCancelWake,
  publishChannelEventSafely,
  publishUserEvent,
} from '../../queue/producer.js';
import { buildDataDomainServer } from '../data-domains/mcp.js';
import { buildKnowledgeServer } from '../knowledge/mcp.js';
import { toApiTool } from '../mcp-kit.js';
import * as AP from '../runs/approval-policy.js';
import { checkOutboundToolArgs } from '../security/outbound-policy.js';
import { buildGeneratedServer, type CompiledGeneratedTool, compileGeneratedTools } from './generated.js';

const GENERATED_TOOL_CACHE_MAX = 64;
const GENERATED_TOOL_CACHE_TTL_MS = 60_000;
const compiledToolsCache = new LRUCache<string, readonly CompiledGeneratedTool[]>({
  max: GENERATED_TOOL_CACHE_MAX,
  ttl: GENERATED_TOOL_CACHE_TTL_MS,
});

export function invalidateGeneratedToolsCache(serverId?: string): void {
  if (serverId === undefined) {
    compiledToolsCache.clear();
    return;
  }
  const prefix = `${serverId}:`;
  for (const key of compiledToolsCache.keys()) {
    if (key.startsWith(prefix)) compiledToolsCache.delete(key);
  }
}

async function getCompiledGeneratedTools(
  db: AppContext['db'],
  serverId: string,
  cacheKey: string,
  snapshotTools?: Parameters<typeof compileGeneratedTools>[0],
): Promise<readonly CompiledGeneratedTool[]> {
  const hit = compiledToolsCache.get(cacheKey);
  if (hit !== undefined) return hit;
  const tools = snapshotTools ?? (await repo.servers.listApiTools(db, serverId)).map(toApiTool);
  const compiled = compileGeneratedTools(tools);
  compiledToolsCache.set(cacheKey, compiled);
  return compiled;
}

export async function requestToolApproval(
  app: AppContext,
  runId: string,
  serverId: string,
  toolName: string,
  args: Record<string, unknown>,
  expected: { decisionHash: string },
) {
  if (await isRunCancelRequested(runId)) fail('CONFLICT', '运行已取消，调用未执行');
  const { db, log, config } = app;
  const apr = await db.transaction(async (tx) => {
    const run = await repo.runs.lockRunForApproval(tx, runId);
    if (run?.status !== 'running' && run?.status !== 'queued') return null;
    const tool = await AP.getRunApprovalTool(tx, runId, serverId, toolName, config.APP_SECRET_KEY);
    if (!tool) return null;
    const dec = await AP.evaluateLockedApproval(tx, runId, serverId, tool);
    if (dec?.effectiveMode !== 'ask' || dec.decisionHash !== expected.decisionHash) return null;
    const created = await repo.runs.requestApproval(tx, {
      runId,
      serverId,
      toolName,
      decisionHash: dec.decisionHash,
      expiresAt: new Date(Date.now() + config.APPROVAL_WAIT_MS),
      argumentsSummary: AP.summarizeToolArguments(args),
    });
    if (created.approvedAt !== null || created.deniedAt !== null) return created;
    const owner = await repo.runs.getRunInitiator(tx, runId);
    if (owner === null) return created;
    const [srv, eventId] = [await repo.servers.getServer(tx, serverId), newId('webhookEvent')];
    const data = {
      runId,
      approvalId: created.id,
      serverId,
      serverName: srv?.name ?? null,
      toolName: created.toolName,
      channelId: created.channelId,
      matchedRuleIds: dec.matchedRuleIds,
      expiresAt: created.expiresAt?.toISOString() ?? null,
    };
    const payload = JSON.stringify(buildWebhookEventEnvelope({ id: eventId, type: 'approval.requested', data }));
    const ev = {
      eventId,
      eventType: 'approval.requested' as const,
      sourceId: `approval:${runId}:${created.id}`,
      ownerBusinessId: owner,
      payload,
    };
    await repo.security.enqueueWebhookEvent(tx, ev);
    return created;
  });
  if (!apr) fail('CONFLICT', '工具审批判定已变更，调用未执行');
  if (apr.approvedAt !== null || apr.deniedAt !== null) return apr;
  const chId = apr.channelId;
  const recipients =
    chId !== null
      ? await repo.channels
          .listChannelApproverBusinessIds(db, chId)
          .catch(
            (err: unknown) => (
              log.warn({ err, channelId: chId, approvalId: apr.id }, 'channel approver lookup failed'),
              []
            ),
          )
      : await repo.runs
          .getRunInitiator(db, runId)
          .then((id) => (id === null ? [] : [id]))
          .catch(
            (err: unknown) => (log.warn({ err, runId, approvalId: apr.id }, 'approval recipient lookup failed'), []),
          );
  const note = {
    kind: 'approval' as const,
    title: chId !== null ? '频道工具调用等待审批' : '工具调用等待审批',
    body: `工具 ${apr.toolName} 正在等待${chId !== null ? '你' : '你的'}批准`,
    link: chId !== null ? `/channels/${chId}` : `/runs/${runId}`,
    sourceId: chId !== null ? `channel-approval:${apr.id}` : `approval:${runId}:${apr.id}`,
  };
  await Promise.all(
    recipients.map((businessId) =>
      repo.notifications.createNotification(db, { businessId, ...note }).catch((err: unknown) => {
        const meta = chId !== null ? { err, businessId, approvalId: apr.id } : { err, runId, approvalId: apr.id };
        log.warn(meta, chId !== null ? 'channel approval notification failed' : 'approval notification failed');
      }),
    ),
  );
  for (const businessId of recipients) {
    void publishUserEvent(businessId, { type: 'approval_pending', runId });
    void publishUserEvent(businessId, { type: 'notification_unread' });
  }
  if (chId !== null) {
    const evt = {
      type: 'approval.requested' as const,
      channelId: chId,
      runId,
      approvalId: apr.id,
      toolName: apr.toolName,
    };
    await publishChannelEventSafely(log, chId, evt, { runId, approvalId: apr.id });
  }
  return apr;
}
export async function validRunToken(
  c: RequestContext,
  runId: string | null,
  serverId: string,
  token: string | undefined,
): Promise<boolean> {
  if (runId === null) return false;
  const [rt, [run]] = await Promise.all([
    repo.runs.getRunToken(c.db, runId, serverId),
    c.db
      .select({ status: schema.agentRuns.status })
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.id, runId))
      .limit(1),
  ]);
  return (
    isActiveRunStatus(run?.status) &&
    rt?.hash != null &&
    rt.expiresAt != null &&
    rt.expiresAt.getTime() > Date.now() &&
    tokenMatches(rt.hash, token, hashMcpToken)
  );
}
function handlerFor(app: AppContext, row: repo.servers.ServerRow, runId: string | null): McpHttpHandler {
  const { db, config } = app;
  const serverId = row.id;
  return createMcpHandler(
    async () => {
      const snap = runId === null ? null : await repo.runs.getRunServerSnapshot(db, runId, serverId);
      const src = snap ?? row;
      if (src.kind !== 'generated') throw new Error('连接器不是生成式 MCP');
      const cfg = src.config;
      const baseUrl =
        snap === null && typeof cfg.url === 'string' ? cfg.url : typeof cfg.baseUrl === 'string' ? cfg.baseUrl : '';
      const cacheKey =
        snap !== null && runId !== null ? `${serverId}:run:${runId}` : `${serverId}:${row.updatedAt.toISOString()}`;
      const [headers, compiledTools, agentId] = await Promise.all([
        src.secretsEncrypted ? decryptSecrets(src.secretsEncrypted, config.APP_SECRET_KEY) : Promise.resolve({}),
        getCompiledGeneratedTools(db, serverId, cacheKey, snap?.tools),
        runId === null ? Promise.resolve(null) : repo.runs.getRunAgentId(db, runId),
      ]);
      const base = {
        serverId,
        name: src.name,
        baseUrl,
        headers,
        tools: compiledTools.map((c) => c.tool),
        compiledTools,
        nodeEnv: config.NODE_ENV,
        privateHostAllowlist: config.GENERATED_PRIVATE_HOST_ALLOWLIST,
      };
      return buildGeneratedServer({
        ...base,
        checkOutbound: (t, a) => checkOutboundToolArgs({ db, agentId, runId, sourceId: `${serverId}/${t}`, args: a }),
        onDenied: (t, a, ids) =>
          AP.auditToolPolicyDenial(app, { runId, serverId, toolName: t, args: a, ...(ids && { matchedRuleIds: ids }) }),
        ...(runId !== null && {
          evaluateApproval: AP.createApprovalEvaluator({ db, runId, serverId, secretKey: config.APP_SECRET_KEY }),
          isRunActive: async () => (await repo.runs.isRunActive(db, runId)) && !(await isRunCancelRequested(runId)),
          subscribeRunCancel: (onWake) => openRunCancelWake(runId, onWake),
          onApprovalRequired: async (t, a, d) => {
            await requestToolApproval(app, runId, serverId, t, a, d);
          },
        }),
      });
    },
    { onerror: (err) => app.log.error({ err, serverId, runId }, 'mcp endpoint error') },
  );
}
export async function serverMcpResponse(request: Request, c: RequestContext, serverId: string): Promise<Response> {
  const row = await repo.servers.getServer(c.db, serverId);
  const [runId, token] = [
    request.headers.get('x-agentport-run-id'),
    bearerToken(request.headers.get('authorization') ?? undefined),
  ];
  const reject = (): never => (
    c.responseHeaders.set('WWW-Authenticate', 'Bearer realm="agentport-mcp"'),
    fail('UNAUTHORIZED', INVALID_BEARER_TOKEN_MESSAGE)
  );
  if (row?.kind === 'knowledge' || row?.kind === 'data_domain') {
    if (runId === null || !(await validRunToken(c, runId, serverId, token))) return reject();
    const base = { db: c.db, serverId, runId, secretKey: c.config.APP_SECRET_KEY };
    if (row.kind === 'knowledge') {
      const baseId = row.config.knowledgeBaseId;
      if (typeof baseId !== 'string') fail('NOT_FOUND', 'knowledge server unbound');
      return buildKnowledgeServer({ ...base, baseId, knowledgeDir: c.config.KNOWLEDGE_DIR }).fetch(request);
    }
    const dataDomainId = row.config.dataDomainId;
    if (typeof dataDomainId !== 'string') fail('NOT_FOUND', 'data domain server unbound');
    return buildDataDomainServer({
      ...base,
      dataDomainId,
      wrenRuntimeUrl: c.config.WREN_RUNTIME_URL,
      log: c.log,
    }).fetch(request);
  }
  if (row?.kind !== 'generated') fail('NOT_FOUND', 'generated server not found');
  const hasRunToken = await validRunToken(c, runId, serverId, token);
  if (!hasRunToken && !tokenMatches(row.config.mcpToken, token)) reject();
  return handlerFor(c, row, hasRunToken ? runId : null).fetch(request);
}
