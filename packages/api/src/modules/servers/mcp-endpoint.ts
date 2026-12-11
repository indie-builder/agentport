import { decryptSecrets, fail, hashMcpToken } from '@agentport/core';
import { newId, repo, schema } from '@agentport/db';
import { buildWebhookEventEnvelope, isActiveRunStatus } from '@agentport/shared';
import { createMcpHandler, type McpHttpHandler } from '@modelcontextprotocol/server';
import { eq } from 'drizzle-orm';

import { bearerToken, tokenMatches } from '../../http/bearer.js';
import type { AppContext, RequestContext } from '../../http/context.js';
import { INVALID_BEARER_TOKEN_MESSAGE } from '../../http/errors.js';
import { isRunCancelRequested, publishChannelEventSafely } from '../../queue/producer.js';
import { buildDataDomainServer } from '../data-domains/mcp.js';
import { buildKnowledgeServer } from '../knowledge/mcp.js';
import {
  auditToolPolicyDenial,
  createApprovalEvaluator,
  evaluateLockedApproval,
  getRunApprovalTool,
} from '../runs/approval-policy.js';
import { summarizeToolArguments } from '../runs/tool-arguments.js';
import { checkOutboundToolArgs } from '../security/outbound-policy.js';
import { buildGeneratedServer } from './generated.js';
import { listTools, str, toApiServer } from './repo.js';

export async function requestToolApproval(
  app: AppContext,
  runId: string,
  serverId: string,
  toolName: string,
  args: Record<string, unknown>,
  expected: { decisionHash: string },
) {
  if (await isRunCancelRequested(runId)) fail('CONFLICT', '运行已取消，调用未执行');
  const approval = await app.db.transaction(async (tx) => {
    const run = await repo.runs.lockRunForApproval(tx, runId);
    if (run?.status !== 'running' && run?.status !== 'queued') return null;
    const tool = await getRunApprovalTool(tx, runId, serverId, toolName, app.config.APP_SECRET_KEY);
    if (!tool) return null;
    const decision = await evaluateLockedApproval(tx, runId, serverId, tool);
    if (decision?.effectiveMode !== 'ask' || decision.decisionHash !== expected.decisionHash) return null;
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
    const eventId = newId('webhookEvent');
    await repo.security.enqueueWebhookEvent(tx, {
      eventId,
      eventType: 'approval.requested',
      sourceId: `approval:${runId}:${created.id}`,
      ownerBusinessId: owner,
      payload: JSON.stringify(
        buildWebhookEventEnvelope({
          id: eventId,
          type: 'approval.requested',
          data: {
            runId,
            approvalId: created.id,
            serverId,
            serverName: server?.name ?? null,
            toolName: created.toolName,
            channelId: created.channelId,
            matchedRuleIds: decision.matchedRuleIds,
            expiresAt: created.expiresAt?.toISOString() ?? null,
          },
        }),
      ),
    });
    return created;
  });
  if (!approval) fail('CONFLICT', '工具审批判定已变更，调用未执行');
  if (approval.approvedAt !== null || approval.deniedAt !== null) return approval;
  if (approval.channelId === null) {
    const recipient = await repo.runs.getRunInitiator(app.db, runId).catch((err: unknown) => {
      app.log.warn({ err, runId, approvalId: approval.id }, 'approval recipient lookup failed');
      return null;
    });
    if (recipient !== null) {
      await repo.notifications
        .createNotification(app.db, {
          businessId: recipient,
          kind: 'approval',
          title: '工具调用等待审批',
          body: `工具 ${approval.toolName} 正在等待你的批准`,
          link: `/runs/${runId}`,
          sourceId: `approval:${runId}:${approval.id}`,
        })
        .catch((err: unknown) => app.log.warn({ err, runId, approvalId: approval.id }, 'approval notification failed'));
    }
    return approval;
  }
  const approvers = await repo.channels
    .listChannelApproverBusinessIds(app.db, approval.channelId)
    .catch((err: unknown) => {
      app.log.warn({ err, channelId: approval.channelId, approvalId: approval.id }, 'channel approver lookup failed');
      return [];
    });
  await Promise.all(
    approvers.map((businessId) =>
      repo.notifications
        .createNotification(app.db, {
          businessId,
          kind: 'approval',
          title: '频道工具调用等待审批',
          body: `工具 ${approval.toolName} 正在等待你批准`,
          link: `/channels/${approval.channelId}`,
          sourceId: `channel-approval:${approval.id}`,
        })
        .catch((err: unknown) =>
          app.log.warn({ err, businessId, approvalId: approval.id }, 'channel approval notification failed'),
        ),
    ),
  );
  await publishChannelEventSafely(
    app.log,
    approval.channelId,
    {
      type: 'approval.requested',
      channelId: approval.channelId,
      runId,
      approvalId: approval.id,
      toolName: approval.toolName,
    },
    { runId, approvalId: approval.id },
  );
  return approval;
}

export async function validRunToken(
  context: RequestContext,
  runId: string | null,
  serverId: string,
  token: string | undefined,
): Promise<boolean> {
  if (runId === null) return false;
  const [rt, [run]] = await Promise.all([
    repo.runs.getRunToken(context.db, runId, serverId),
    context.db
      .select({ status: schema.agentRuns.status })
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.id, runId))
      .limit(1),
  ]);
  return (
    isActiveRunStatus(run?.status) &&
    rt !== null &&
    rt.hash !== null &&
    rt.expiresAt !== null &&
    rt.expiresAt.getTime() > Date.now() &&
    tokenMatches(rt.hash, token, hashMcpToken)
  );
}

function handlerFor(app: AppContext, serverId: string, runId: string | null): McpHttpHandler {
  return createMcpHandler(
    async () => {
      const row = await repo.servers.getServer(app.db, serverId);
      if (!row) throw new Error('连接器已不存在');
      const snapshot = runId === null ? null : await repo.runs.getRunServerSnapshot(app.db, runId, serverId);
      const server = snapshot
        ? {
            kind: snapshot.kind,
            name: snapshot.name,
            baseUrl: str(snapshot.config.baseUrl),
            headers: snapshot.secretsEncrypted
              ? await decryptSecrets(snapshot.secretsEncrypted, app.config.APP_SECRET_KEY)
              : {},
          }
        : await toApiServer(row, app.config.APP_SECRET_KEY);
      if (server.kind !== 'generated') throw new Error('连接器不是生成式 MCP');
      const tools = snapshot?.tools ?? (await listTools(app.db, serverId));
      const agentId = runId === null ? null : await repo.runs.getRunAgentId(app.db, runId);
      return buildGeneratedServer({
        name: server.name,
        baseUrl: server.baseUrl,
        headers: server.headers,
        tools,
        nodeEnv: app.config.NODE_ENV,
        privateHostAllowlist: app.config.GENERATED_PRIVATE_HOST_ALLOWLIST,
        checkOutbound: (toolName, args) =>
          checkOutboundToolArgs({
            db: app.db,
            agentId,
            runId,
            sourceId: `${serverId}/${toolName}`,
            args,
          }),
        onDenied: (toolName, args, matchedRuleIds) =>
          auditToolPolicyDenial(app, {
            runId,
            serverId,
            toolName,
            args,
            ...(matchedRuleIds && { matchedRuleIds }),
          }),
        ...(runId === null
          ? {}
          : {
              evaluateApproval: createApprovalEvaluator({
                db: app.db,
                runId,
                serverId,
                secretKey: app.config.APP_SECRET_KEY,
              }),
              isRunActive: async () =>
                (await repo.runs.isRunActive(app.db, runId)) && !(await isRunCancelRequested(runId)),
              onApprovalRequired: async (toolName, args, decision) => {
                await requestToolApproval(app, runId, serverId, toolName, args, decision);
              },
            }),
      });
    },
    { onerror: (err) => app.log.error({ err, serverId, runId }, 'mcp endpoint error') },
  );
}

export async function serverMcpResponse(
  request: Request,
  context: RequestContext,
  serverId: string,
): Promise<Response> {
  const row = await repo.servers.getServer(context.db, serverId);
  const runId = request.headers.get('x-agentport-run-id');
  const token = bearerToken(request.headers.get('authorization') ?? undefined);
  const reject = (): never => {
    context.responseHeaders.set('WWW-Authenticate', 'Bearer realm="agentport-mcp"');
    fail('UNAUTHORIZED', INVALID_BEARER_TOKEN_MESSAGE);
  };
  if (row?.kind === 'knowledge' || row?.kind === 'data_domain') {
    if (runId === null || !(await validRunToken(context, runId, serverId, token))) return reject();
    if (row.kind === 'knowledge') {
      const baseId = row.config.knowledgeBaseId;
      if (typeof baseId !== 'string') fail('NOT_FOUND', 'knowledge server unbound');
      return buildKnowledgeServer({
        db: context.db,
        baseId,
        serverId,
        runId,
        secretKey: context.config.APP_SECRET_KEY,
        knowledgeDir: context.config.KNOWLEDGE_DIR,
      }).fetch(request);
    }
    const dataDomainId = row.config.dataDomainId;
    if (typeof dataDomainId !== 'string') fail('NOT_FOUND', 'data domain server unbound');
    return buildDataDomainServer({
      db: context.db,
      serverId,
      dataDomainId,
      runId,
      secretKey: context.config.APP_SECRET_KEY,
      wrenRuntimeUrl: context.config.WREN_RUNTIME_URL,
      log: context.log,
    }).fetch(request);
  }
  if (row?.kind !== 'generated') fail('NOT_FOUND', 'generated server not found');
  const hasRunToken = await validRunToken(context, runId, serverId, token);
  if (!hasRunToken && !tokenMatches(row.config.mcpToken, token)) reject();
  return handlerFor(context, serverId, hasRunToken ? runId : null).fetch(request);
}
