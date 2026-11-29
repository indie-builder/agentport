import { chatContract } from '@agentport/contract/chat';
import {
  AppError,
  CONTENT_BLOCKED_MESSAGE,
  declaredOpenUiTools,
  decryptSecrets,
  evaluateToolApproval,
  extractToolResult,
  fail,
  notFound,
} from '@agentport/core';
import { assertSafeUrl } from '@agentport/core/net-guard';
import { repo } from '@agentport/db';
import type { AgentDefinitionServer, OpenUiToolResult } from '@agentport/shared';
import { openUiToolResultSchema, segmentOpenUi, toolApprovalMethodSchema } from '@agentport/shared';
import {
  type CallToolResult,
  Client,
  InMemoryTransport,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { fromJsonSchema } from '@modelcontextprotocol/server';
import { implement } from '@orpc/server';
import { authorizeObject } from '../../http/access.js';
import { type AppContext, actorOf, type RequestContext } from '../../http/context.js';
import { checkOutboundToolArgs } from '../security/outbound-policy.js';
import { buildGeneratedServer } from '../servers/generated.js';
import { getServerWithSecrets, listTools, str } from '../servers/repo.js';
import { loadOpenuiConversation, MESSAGE_NOT_IN_CONVERSATION_MESSAGE } from './access.js';

const CLIENT_TIMEOUT_MS = 35000;
async function validateArgs(
  schema: Record<string, unknown>,
  args: Record<string, unknown>,
): Promise<string | null> {
  let result: Awaited<ReturnType<ReturnType<typeof fromJsonSchema>['~standard']['validate']>>;
  try {
    result = await fromJsonSchema(schema)['~standard'].validate(args);
  } catch (err) {
    const detail = err instanceof Error ? err.message : '无法解析';
    return `工具的参数定义是无效的 JSON Schema（${detail}）`;
  }
  if ('issues' in result && result.issues !== undefined) {
    return result.issues.map((issue) => issue.message).join('; ');
  }
  return null;
}
type ToolRow = Awaited<ReturnType<typeof repo.openui.listOpenUiTools>>[number];
async function callTool(
  context: AppContext,
  tool: ToolRow,
  args: Record<string, unknown>,
  agentId: string,
  snapshotServer?: AgentDefinitionServer,
): Promise<CallToolResult> {
  const server = snapshotServer
    ? {
        kind: snapshotServer.kind,
        name: snapshotServer.name,
        url: str(snapshotServer.config.url),
        baseUrl: str(snapshotServer.config.baseUrl),
        headers: snapshotServer.secretsEncrypted
          ? await decryptSecrets(snapshotServer.secretsEncrypted, context.config.APP_SECRET_KEY)
          : {},
      }
    : await getServerWithSecrets(context.db, tool.serverId, context.config.APP_SECRET_KEY);
  if (!server) throw new AppError('NOT_FOUND', '该工具所属的连接已不存在；请让管理员重新绑定');
  const bareName = tool.name.slice(`mcp__${tool.serverName}__`.length);
  if (server.kind === 'generated') {
    const apiTools = (
      snapshotServer ? (snapshotServer.tools ?? []) : await listTools(context.db, tool.serverId)
    ).filter((entry) => entry.enabled && entry.name === bareName);
    if (apiTools.length === 0) throw new AppError('NOT_FOUND', '该工具已停用；请刷新后重试');
    const built = buildGeneratedServer({
      name: server.name,
      baseUrl: server.baseUrl,
      headers: server.headers,
      tools: apiTools.map((entry) =>
        entry.approvalMode === 'ask' ? { ...entry, approvalMode: 'allow' } : entry,
      ),
      nodeEnv: context.config.NODE_ENV,
      privateHostAllowlist: context.config.GENERATED_PRIVATE_HOST_ALLOWLIST,
      checkOutbound: (toolName, checkedArgs) =>
        checkOutboundToolArgs({
          db: context.db,
          agentId,
          runId: null,
          sourceId: `${tool.serverId}/${toolName}`,
          args: checkedArgs,
        }),
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await built.connect(serverSide);
    const client = new Client({ name: 'agentport-openui', version: '0.1.0' });
    try {
      await client.connect(clientSide);
      return await client.callTool(
        { name: bareName, arguments: args },
        { timeout: CLIENT_TIMEOUT_MS },
      );
    } finally {
      await client.close().catch(() => undefined);
      await built.close().catch(() => undefined);
    }
  }
  if (server.kind !== 'http') {
    throw new AppError('FORBIDDEN', `${server.kind} 工具不能从浏览器调用；请让模型在沙盒内使用`);
  }
  await assertSafeUrl(server.url, context.config.NODE_ENV);
  const checked = await checkOutboundToolArgs({
    db: context.db,
    agentId,
    runId: null,
    sourceId: `${tool.serverId}/${bareName}`,
    args,
  });
  if (checked.blocked) {
    throw new AppError('CONTENT_BLOCKED', CONTENT_BLOCKED_MESSAGE);
  }
  const client = new Client({ name: 'agentport-openui', version: '0.1.0' });
  const transport = new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: server.headers, redirect: 'error' },
  });
  try {
    await client.connect(transport, { timeout: 5000 });
    return await client.callTool(
      { name: bareName, arguments: checked.args },
      { timeout: CLIENT_TIMEOUT_MS },
    );
  } finally {
    await client.close().catch(() => undefined);
  }
}
async function approvalRolesFor(context: RequestContext, agentId: string): Promise<string[]> {
  const principal = context.principal;
  if (principal === null) return [];
  if (principal.kind === 'service') return [`service:${principal.serviceId}`];
  const relation = await repo.access.getAgentRelation(context.db, agentId, principal.businessId);
  const roles = principal.roles.map((role) => `platform:${role.id}`);
  if (relation.ownerBusinessId === principal.businessId) roles.push('agent:owner');
  if (relation.canMaintain) roles.push('agent:maintainer');
  if (
    relation.canUse ||
    relation.canMaintain ||
    relation.organizationVisible ||
    relation.isDefault
  ) {
    roles.push('agent:user');
  }
  return roles;
}

const os = implement(chatContract).$context<RequestContext>();
export const chatToolsRouter = {
  callOpenuiTool: os.callOpenuiTool.handler(async ({ input, context }) => {
    const { conversationId, toolName } = input.params;
    const { args, messageId, blockKey } = input.body;
    const conversation = await loadOpenuiConversation(
      context,
      conversationId,
      'conversations.update',
    );
    await authorizeObject(
      context,
      'agents.use',
      { agentId: conversation.agentId, objectId: conversation.agentId },
      '专家不存在或无权使用；请让负责人重新授权后再试',
    );
    const message = await repo.openui.getMessageInConversation(
      context.db,
      conversationId,
      messageId,
    );
    if (!message) {
      return fail('NOT_FOUND', MESSAGE_NOT_IN_CONVERSATION_MESSAGE);
    }
    if (message.role !== 'assistant' || message.uiFormat !== 'openui') {
      return fail('INVALID_INPUT', '该消息不是生成式 UI，无法执行其中的界面动作');
    }
    const content = message.content as Record<string, unknown> | null;
    if (typeof content?.parentToolUseId === 'string') {
      return fail('FORBIDDEN', '子智能体的输出没有可执行的界面动作；请刷新后重试');
    }
    const text = message.uiProgram ?? (typeof content?.text === 'string' ? content.text : '');
    const segment = segmentOpenUi(text).find(
      (entry) => entry.kind === 'openui' && entry.blockKey === blockKey,
    );
    if (!segment) {
      return fail('INVALID_INPUT', `该消息没有 ${blockKey} 这个界面段；请刷新后重试`);
    }
    if (!declaredOpenUiTools(segment.text).has(toolName)) {
      await repo.audit.writeAudit(context.db, context.log, {
        actor: actorOf(context),
        action: 'openui.tool.denied',
        target: conversationId,
        input: { toolName, blockKey },
        status: 'denied',
        requestId: context.requestId,
      });
      return fail('FORBIDDEN', '该界面段未声明此工具调用；请刷新后重试');
    }
    const snapshot = await repo.openui.getRunDefinitionSnapshotForMessage(
      context.db,
      conversationId,
      message,
    );
    const catalog =
      snapshot !== null
        ? repo.openui.listOpenUiToolsFromSnapshot(snapshot.agent, snapshot.resources.servers)
        : await repo.openui.listOpenUiTools(context.db, conversation.agentId);
    const tool = catalog.find((entry) => entry.name === toolName);
    if (!tool) {
      await repo.audit.writeAudit(context.db, context.log, {
        actor: actorOf(context),
        action: 'openui.tool.denied',
        target: conversationId,
        input: { toolName, blockKey },
        status: 'denied',
        requestId: context.requestId,
      });
      return fail(
        'FORBIDDEN',
        '该工具未绑定到当前智能体或已停用；请让管理员在智能体配置里绑定后再试',
      );
    }
    const invalid = await validateArgs(tool.inputSchema, args);
    if (invalid !== null) return fail('INVALID_INPUT', `工具参数不合法：${invalid}`);
    const roles = await approvalRolesFor(context, conversation.agentId);
    let decision: ReturnType<typeof evaluateToolApproval>;
    if (
      tool.kind === 'generated' &&
      tool.toolId !== undefined &&
      tool.method !== undefined &&
      tool.pathTemplate !== undefined &&
      tool.paramsIn !== undefined
    ) {
      const method = toolApprovalMethodSchema.parse(tool.method);
      const rules = await repo.toolApprovalPolicies.listEnabledForTool(context.db, {
        serverId: tool.serverId,
        agentId: conversation.agentId,
        toolId: tool.toolId,
        method,
        pathTemplate: tool.pathTemplate,
      });
      decision = evaluateToolApproval(tool.approvalMode, rules, {
        serverId: tool.serverId,
        agentId: conversation.agentId,
        toolId: tool.toolId,
        method,
        pathTemplate: tool.pathTemplate,
        baseUrl: tool.baseUrl ?? '',
        paramsIn: tool.paramsIn,
        roles,
      });
    } else {
      const rules = await repo.toolApprovalPolicies.listEnabledForServer(context.db, {
        serverId: tool.serverId,
        agentId: conversation.agentId,
      });
      decision = evaluateToolApproval(tool.approvalMode, rules, {
        serverId: tool.serverId,
        agentId: conversation.agentId,
        toolId: '',
        method: '',
        pathTemplate: '',
        baseUrl: '',
        paramsIn: '',
        roles,
      });
    }
    const matchedRuleIds = decision.matchedRules.map((rule) => rule.id);
    if (decision.effectiveMode === 'deny') {
      await repo.audit.writeAudit(context.db, context.log, {
        actor: actorOf(context),
        action: 'openui.tool.denied',
        target: conversationId,
        input: { toolName: tool.name, blockKey },
        ...(matchedRuleIds.length > 0
          ? { detail: { matchedRuleIds: JSON.stringify(matchedRuleIds) } }
          : {}),
        status: 'denied',
        requestId: context.requestId,
      });
      return fail('FORBIDDEN', '该工具被策略禁止调用；请联系管理员');
    }
    const approval = await repo.openui.getOpenUiApproval(
      context.db,
      conversationId,
      tool.serverId,
      tool.name,
      decision.decisionHash,
    );
    if (decision.effectiveMode === 'ask' && approval?.approvedAt == null) {
      const pending = await repo.openui.requestOpenUiApproval(context.db, {
        conversationId,
        messageId,
        serverId: tool.serverId,
        toolName: tool.name,
        decisionHash: decision.decisionHash,
      });
      await repo.audit.writeAudit(context.db, context.log, {
        actor: actorOf(context),
        action: 'openui.tool.approval_required',
        target: conversationId,
        input: { toolName: tool.name, approvalId: pending.id },
        status: 'ok',
        requestId: context.requestId,
      });
      return {
        status: 202 as const,
        body: { status: 'approval_required', approvalId: pending.id } satisfies OpenUiToolResult,
      };
    }
    const snapshotServer =
      snapshot === null
        ? undefined
        : snapshot.resources.servers.find((entry) => entry.id === tool.serverId);
    const startedAt = Date.now();
    try {
      const toolResult = await callTool(context, tool, args, conversation.agentId, snapshotServer);
      const data = extractToolResult({
        content: toolResult.content,
        ...(toolResult.structuredContent === undefined
          ? {}
          : { structuredContent: toolResult.structuredContent }),
        ...(toolResult.isError === undefined ? {} : { isError: toolResult.isError }),
      });
      await repo.audit.writeAudit(context.db, context.log, {
        actor: actorOf(context),
        action: 'openui.tool.called',
        target: conversationId,
        input: { toolName: tool.name, blockKey },
        status: 'ok',
        durationMs: Date.now() - startedAt,
        requestId: context.requestId,
      });
      return { status: 200 as const, body: openUiToolResultSchema.parse({ status: 'ok', data }) };
    } catch (err) {
      const message =
        err instanceof AppError || (err instanceof Error && err.name === 'McpToolError')
          ? err.message
          : '工具调用失败';
      await repo.audit.writeAudit(context.db, context.log, {
        actor: actorOf(context),
        action: 'openui.tool.called',
        target: conversationId,
        input: { toolName: tool.name, blockKey, error: message },
        status: 'error',
        durationMs: Date.now() - startedAt,
        requestId: context.requestId,
      });
      return {
        status: 200 as const,
        body: openUiToolResultSchema.parse({ status: 'error', error: message }),
      };
    }
  }),
  approveOpenuiTool: os.approveOpenuiTool.handler(async ({ input, context }) => {
    const { conversationId, approvalId } = input.params;
    await loadOpenuiConversation(context, conversationId, 'runs.approve');
    const approvedByBusinessId =
      context.principal?.kind === 'user' ? context.principal.businessId : null;
    const approved = await repo.openui.approveOpenUiApproval(
      context.db,
      conversationId,
      approvalId,
      approvedByBusinessId,
    );
    if (!approved) {
      notFound('approval', '没有这条待批准记录；它可能已批准或不属于该会话，请刷新后重试');
    }
    await repo.audit.writeAudit(context.db, context.log, {
      actor: actorOf(context),
      action: 'openui.tool.approved',
      target: conversationId,
      input: { approvalId },
      status: 'ok',
      requestId: context.requestId,
    });
    return {
      approvalId: approved.id,
      approvedAt: approved.approvedAt?.toISOString() ?? null,
      expiresAt: approved.authorizationExpiresAt?.toISOString() ?? null,
    };
  }),
};
