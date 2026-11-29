import { chatContract } from '@agentport/contract/chat';
import {
  AppError,
  CONTENT_BLOCKED_MESSAGE,
  decryptSecrets,
  evaluateToolApproval,
  fail,
  NOT_FOUND_MESSAGES,
  notFound,
} from '@agentport/core';
import { assertSafeUrl } from '@agentport/core/net-guard';
import { type Database, repo } from '@agentport/db';
import {
  type AgentDefinitionServer,
  OPENUI_STATE_MAX_BYTES,
  OPENUI_STATE_TOTAL_MAX_BYTES,
  type OpenUiAction,
  type OpenUiToolResult,
  openUiActionPartSchema,
  openUiToolResultSchema,
  outputRefSchema,
  type PermissionId,
  segmentOpenUi,
  toolApprovalMethodSchema,
} from '@agentport/shared';
import {
  type CallToolResult,
  Client,
  InMemoryTransport,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { fromJsonSchema } from '@modelcontextprotocol/server';
import { implement } from '@orpc/server';
import { z } from 'zod';
import { auditOk, authorizeObject } from '../../http/access.js';
import type { AppContext, RequestContext } from '../../http/context.js';
import { loadAuthorizedResource, serializeDates } from '../../http/route-helpers.js';
import { checkOutboundToolArgs } from '../security/outbound-policy.js';
import { buildGeneratedServer } from '../servers/generated.js';
import { listTools, str } from '../servers/repo.js';

export const OPENUI_ACTION_MAX_BYTES = 64 * 1024;
const MESSAGE_NOT_IN_CONVERSATION_MESSAGE = '消息不属于该会话，可能已被删除；请刷新后重试';

export const openUiActionContentSchema = z.tuple([
  z.object({ type: z.literal('text'), text: z.string(), output: outputRefSchema.optional() }),
  openUiActionPartSchema.extend({
    params: z.record(z.string(), z.unknown()).optional(),
    messageId: z.string().optional(),
    blockKey: z.string().optional(),
  }),
]);
type OpenUiActionPart = z.infer<typeof openUiActionContentSchema>[1];

export function openUiActionContent(
  action: OpenUiAction,
): z.infer<typeof openUiActionContentSchema> {
  const params: Record<string, unknown> = action.params;
  const context = action.context !== undefined ? action.context : params.context;
  return [
    { type: 'text', text: action.message },
    {
      type: 'openui_action',
      params: action.params,
      ...(context === undefined ? {} : { context }),
      ...(action.formState === undefined ? {} : { formState: action.formState }),
      ...(action.formName === undefined ? {} : { formName: action.formName }),
      ...(action.messageId === undefined ? {} : { messageId: action.messageId }),
      ...(action.blockKey === undefined ? {} : { blockKey: action.blockKey }),
    },
  ];
}

function walkLeaves(v: unknown, fn: (s: string) => unknown): unknown {
  if (typeof v === 'string') return fn(v);
  if (Array.isArray(v)) return v.map((item) => walkLeaves(item, fn));
  if (v !== null && typeof v === 'object')
    return Object.fromEntries(Object.entries(v).map(([k, val]) => [k, walkLeaves(val, fn)]));
  return v;
}

function collectStrings(v: unknown): string[] {
  if (typeof v === 'string') return [v];
  if (Array.isArray(v)) return v.flatMap(collectStrings);
  return v !== null && typeof v === 'object' ? Object.values(v).flatMap(collectStrings) : [];
}

function collectKeys(v: unknown): string[] {
  if (Array.isArray(v)) return v.flatMap(collectKeys);
  return v !== null && typeof v === 'object'
    ? Object.entries(v).flatMap(([k, val]) => [k, ...collectKeys(val)])
    : [];
}

export function openUiActionPolicyInputs(action: OpenUiActionPart) {
  return {
    values: [action.params, action.context, action.formState, action.formName].flatMap(
      collectStrings,
    ),
    keys: [action.params, action.context, action.formState].flatMap(collectKeys),
    apply(redactedValues: readonly string[]): OpenUiActionPart {
      let i = 0;
      const next = () => redactedValues[i++] ?? '';
      return {
        ...action,
        ...(action.params === undefined
          ? {}
          : { params: walkLeaves(action.params, next) as Record<string, unknown> }),
        ...(action.context === undefined ? {} : { context: walkLeaves(action.context, next) }),
        ...(action.formState === undefined
          ? {}
          : { formState: walkLeaves(action.formState, next) as Record<string, unknown> }),
        ...(action.formName === undefined
          ? {}
          : { formName: walkLeaves(action.formName, next) as string }),
      };
    },
  };
}

export function sourcePairingProblem(action: OpenUiAction): string | null {
  if (action.messageId === undefined && action.blockKey === undefined) return null;
  if (action.messageId === undefined) return '动作缺少来源消息 id，请刷新页面后重试';
  if (action.blockKey === undefined) return '动作缺少来源 UI 段，请刷新页面后重试';
  return null;
}

const hasOpenUiBlock = (text: string, blockKey: string) =>
  segmentOpenUi(text).some((s) => s.kind === 'openui' && s.blockKey === blockKey);

async function requireOpenUiMessageBlock(
  db: Database,
  conversationId: string,
  messageId: string,
  blockKey: string,
  messages: { notOpenUi: string; subAgent: string; missingContent?: string },
) {
  const message = await repo.openui.getMessageInConversation(db, conversationId, messageId);
  if (!message) return fail('NOT_FOUND', MESSAGE_NOT_IN_CONVERSATION_MESSAGE);
  if (message.role !== 'assistant' || message.uiFormat !== 'openui')
    return fail('INVALID_INPUT', messages.notOpenUi);
  const content = message.content as Record<string, unknown> | null;
  if (typeof content?.parentToolUseId === 'string') return fail('FORBIDDEN', messages.subAgent);
  const contentText = typeof content?.text === 'string' ? content.text : null;
  if (messages.missingContent !== undefined && contentText === null)
    return fail('INVALID_INPUT', messages.missingContent);
  if (!hasOpenUiBlock(message.uiProgram ?? contentText ?? '', blockKey)) {
    return fail('INVALID_INPUT', `该消息没有 ${blockKey} 这个界面段；请刷新后重试`);
  }
  return message;
}

export async function checkOpenUiActionSource(
  db: Database,
  conversationId: string | undefined,
  action: OpenUiAction,
): Promise<string | null> {
  const pairing = sourcePairingProblem(action);
  if (pairing !== null) return pairing;
  const { messageId, blockKey } = action;
  if (messageId === undefined || blockKey === undefined) return null;
  if (conversationId === undefined) return '动作来源不属于任何会话，请刷新页面后重试';
  const row = await repo.openui.getMessageInConversation(db, conversationId, messageId);
  if (!row) return '动作来源消息不存在或不属于该会话，请刷新页面后重试';
  if (row.role !== 'assistant' || row.uiFormat !== 'openui')
    return '动作来源不是生成式 UI 的助手消息，请刷新页面后重试';
  const content = row.content;
  if (
    typeof content === 'object' &&
    content !== null &&
    typeof (content as { parentToolUseId?: unknown }).parentToolUseId === 'string'
  ) {
    return '动作来源不是主助手消息，请刷新页面后重试';
  }
  return hasOpenUiBlock(row.uiProgram ?? repo.chat.messageText(content) ?? '', blockKey)
    ? null
    : '动作来源的 UI 段已不存在，请刷新页面后重试';
}

type ToolRow = Awaited<ReturnType<typeof repo.openui.listOpenUiTools>>[number];

async function invokeMcpClient(
  transport: Parameters<Client['connect']>[0],
  connectOptions: Parameters<Client['connect']>[1],
  name: string,
  args: Record<string, unknown>,
  onClose?: () => Promise<void>,
): Promise<CallToolResult> {
  const client = new Client({ name: 'agentport-openui', version: '0.1.0' });
  try {
    await client.connect(transport, connectOptions);
    return await client.callTool({ name, arguments: args }, { timeout: 35_000 });
  } finally {
    await client.close().catch(() => undefined);
    await onClose?.().catch(() => undefined);
  }
}

async function callTool(
  context: AppContext,
  tool: ToolRow,
  args: Record<string, unknown>,
  agentId: string,
  snapshotServer?: AgentDefinitionServer,
): Promise<CallToolResult> {
  const raw = snapshotServer ?? (await repo.servers.getServer(context.db, tool.serverId));
  if (!raw) throw new AppError('NOT_FOUND', '该工具所属的连接已不存在；请让管理员重新绑定');
  const headers = raw.secretsEncrypted
    ? await decryptSecrets(raw.secretsEncrypted, context.config.APP_SECRET_KEY)
    : {};
  const bareName = tool.name.slice(`mcp__${tool.serverName}__`.length);
  if (raw.kind === 'generated') {
    const apiTools = (
      snapshotServer ? (snapshotServer.tools ?? []) : await listTools(context.db, tool.serverId)
    ).filter((e) => e.enabled && e.name === bareName);
    if (apiTools.length === 0) throw new AppError('NOT_FOUND', '该工具已停用；请刷新后重试');
    const built = buildGeneratedServer({
      name: raw.name,
      baseUrl: str(raw.config.baseUrl),
      headers,
      tools: apiTools.map((e) => (e.approvalMode === 'ask' ? { ...e, approvalMode: 'allow' } : e)),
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
    return invokeMcpClient(clientSide, undefined, bareName, args, () => built.close());
  }
  if (raw.kind !== 'http')
    throw new AppError('FORBIDDEN', `${raw.kind} 工具不能从浏览器调用；请让模型在沙盒内使用`);
  const url = str(raw.config.url);
  await assertSafeUrl(url, context.config.NODE_ENV);
  const checked = await checkOutboundToolArgs({
    db: context.db,
    agentId,
    runId: null,
    sourceId: `${tool.serverId}/${bareName}`,
    args,
  });
  if (checked.blocked) throw new AppError('CONTENT_BLOCKED', CONTENT_BLOCKED_MESSAGE);
  return invokeMcpClient(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers, redirect: 'error' },
    }),
    { timeout: 5000 },
    bareName,
    checked.args,
  );
}

function extractToolResult(result: CallToolResult): unknown {
  if (result.isError === true) {
    throw new AppError(
      'UPSTREAM_FAILED',
      result.content
        ?.filter((i) => i.type === 'text')
        .map((i) => i.text)
        .join('\n') || '上游返回错误',
    );
  }
  if (result.structuredContent != null) return result.structuredContent;
  const parts = result.content?.filter((i) => i.type === 'text').map((i) => i.text ?? '');
  if (!parts?.length) return null;
  const text = parts.join('');
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function approvalRolesFor(context: RequestContext, agentId: string): Promise<string[]> {
  const { principal } = context;
  if (principal === null) return [];
  if (principal.kind === 'service') return [`service:${principal.serviceId}`];
  const rel = await repo.access.getAgentRelation(context.db, agentId, principal.businessId);
  const roles = principal.roles.map((r) => `platform:${r.id}`);
  if (rel.ownerBusinessId === principal.businessId) roles.push('agent:owner');
  if (rel.canMaintain) roles.push('agent:maintainer');
  if (rel.canUse || rel.canMaintain || rel.organizationVisible || rel.isDefault)
    roles.push('agent:user');
  return roles;
}

async function evaluateOpenUiApproval(
  context: RequestContext,
  agentId: string,
  tool: ToolRow,
  roles: string[],
) {
  const isGen =
    tool.kind === 'generated' &&
    tool.toolId !== undefined &&
    tool.method !== undefined &&
    tool.pathTemplate !== undefined &&
    tool.paramsIn !== undefined;
  const method = isGen ? toolApprovalMethodSchema.parse(tool.method) : '';
  const rules = isGen
    ? await repo.toolApprovalPolicies.listEnabledForTool(context.db, {
        serverId: tool.serverId,
        agentId,
        toolId: tool.toolId as string,
        method: method as ReturnType<typeof toolApprovalMethodSchema.parse>,
        pathTemplate: tool.pathTemplate as string,
      })
    : await repo.toolApprovalPolicies.listEnabledForServer(context.db, {
        serverId: tool.serverId,
        agentId,
      });
  return evaluateToolApproval(tool.approvalMode, rules, {
    serverId: tool.serverId,
    agentId,
    toolId: isGen ? (tool.toolId as string) : '',
    method,
    pathTemplate: isGen ? (tool.pathTemplate as string) : '',
    baseUrl: isGen ? (tool.baseUrl ?? '') : '',
    paramsIn: isGen ? (tool.paramsIn as string) : '',
    roles,
  });
}

function loadOpenuiConversation(context: RequestContext, id: string, permissionId: PermissionId) {
  return loadAuthorizedResource({
    context,
    load: () => repo.chat.getConversation(context.db, id),
    permissionId,
    resource: 'conversation',
    message: NOT_FOUND_MESSAGES.conversation,
    object: (c) => ({ objectId: c.id, createdBy: c.createdBy, privateContent: true }),
  });
}

const os = implement(chatContract).$context<RequestContext>();
export const chatOpenuiRouter = {
  saveOpenuiState: os.saveOpenuiState.handler(async ({ input, context }) => {
    const { conversationId, messageId } = input.params;
    const { blockKey, state } = input.body;
    await loadOpenuiConversation(context, conversationId, 'conversations.update');
    await requireOpenUiMessageBlock(context.db, conversationId, messageId, blockKey, {
      notOpenUi: '该消息不是生成式 UI，无法保存界面状态',
      subAgent: '子智能体的输出没有可保存的界面状态；请刷新后重试',
      missingContent: '该消息没有可保存的界面状态；请刷新后重试',
    });
    if (Buffer.byteLength(JSON.stringify(state), 'utf8') > OPENUI_STATE_MAX_BYTES)
      return fail('PAYLOAD_TOO_LARGE', '生成式 UI 状态超过 64KB 上限，未保存');
    const saved = await repo.openui.patchMessageUiState(
      context.db,
      conversationId,
      messageId,
      blockKey,
      state,
      OPENUI_STATE_TOTAL_MAX_BYTES,
    );
    if (saved === 'too_large')
      return fail('PAYLOAD_TOO_LARGE', '生成式 UI 总状态超过 256KB 上限，未保存');
    if (saved === 'not_found') return fail('NOT_FOUND', MESSAGE_NOT_IN_CONVERSATION_MESSAGE);
    await auditOk(context, 'openui.state.saved', messageId, { conversationId, blockKey });
    return { version: 1, blockKey };
  }),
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
    const message = await requireOpenUiMessageBlock(
      context.db,
      conversationId,
      messageId,
      blockKey,
      {
        notOpenUi: '该消息不是生成式 UI，无法执行其中的界面动作',
        subAgent: '子智能体的输出没有可执行的界面动作；请刷新后重试',
      },
    );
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
      await auditOk(
        context,
        'openui.tool.denied',
        conversationId,
        { toolName, blockKey },
        { status: 'denied' },
      );
      return fail(
        'FORBIDDEN',
        '该工具未绑定到当前智能体或已停用；请让管理员在智能体配置里绑定后再试',
      );
    }
    let validation: Awaited<ReturnType<ReturnType<typeof fromJsonSchema>['~standard']['validate']>>;
    try {
      validation = await fromJsonSchema(tool.inputSchema)['~standard'].validate(args);
    } catch (err) {
      return fail(
        'INVALID_INPUT',
        `工具参数不合法：工具的参数定义是无效的 JSON Schema（${err instanceof Error ? err.message : '无法解析'}）`,
      );
    }
    if ('issues' in validation && validation.issues !== undefined) {
      return fail(
        'INVALID_INPUT',
        `工具参数不合法：${validation.issues.map((i) => i.message).join('; ')}`,
      );
    }
    const roles = await approvalRolesFor(context, conversation.agentId);
    const decision = await evaluateOpenUiApproval(context, conversation.agentId, tool, roles);
    const matchedRuleIds = decision.matchedRules.map((rule) => rule.id);
    if (decision.effectiveMode === 'deny') {
      await auditOk(
        context,
        'openui.tool.denied',
        conversationId,
        { toolName: tool.name, blockKey },
        {
          status: 'denied',
          ...(matchedRuleIds.length > 0
            ? { detail: { matchedRuleIds: JSON.stringify(matchedRuleIds) } }
            : {}),
        },
      );
      return fail('FORBIDDEN', '该工具被策略禁止调用；请联系管理员');
    }
    const approval = await repo.openui.getOpenUiApproval(
      context.db,
      conversationId,
      tool.serverId,
      tool.name,
    );
    if (decision.effectiveMode === 'ask' && approval?.approvedAt == null) {
      const pending = await repo.openui.requestOpenUiApproval(context.db, {
        conversationId,
        messageId,
        serverId: tool.serverId,
        toolName: tool.name,
      });
      await auditOk(context, 'openui.tool.approval_required', conversationId, {
        toolName: tool.name,
        approvalId: pending.id,
      });
      return {
        status: 202 as const,
        body: { status: 'approval_required', approvalId: pending.id } satisfies OpenUiToolResult,
      };
    }
    const snapshotServer = snapshot?.resources.servers.find((e) => e.id === tool.serverId);
    const startedAt = Date.now();
    try {
      const data = extractToolResult(
        await callTool(context, tool, args, conversation.agentId, snapshotServer),
      );
      await auditOk(
        context,
        'openui.tool.called',
        conversationId,
        { toolName: tool.name, blockKey },
        { status: 'ok', durationMs: Date.now() - startedAt },
      );
      return { status: 200 as const, body: openUiToolResultSchema.parse({ status: 'ok', data }) };
    } catch (err) {
      const errorMessage = err instanceof AppError ? err.message : '工具调用失败';
      await auditOk(
        context,
        'openui.tool.called',
        conversationId,
        { toolName: tool.name, blockKey, error: errorMessage },
        { status: 'error', durationMs: Date.now() - startedAt },
      );
      return {
        status: 200 as const,
        body: openUiToolResultSchema.parse({ status: 'error', error: errorMessage }),
      };
    }
  }),
  approveOpenuiTool: os.approveOpenuiTool.handler(async ({ input, context }) => {
    const { conversationId, approvalId } = input.params;
    await loadOpenuiConversation(context, conversationId, 'runs.approve');
    const approved = await repo.openui.approveOpenUiApproval(
      context.db,
      conversationId,
      approvalId,
      context.principal?.kind === 'user' ? context.principal.businessId : null,
    );
    if (!approved)
      notFound('approval', '没有这条待批准记录；它可能已批准或不属于该会话，请刷新后重试');
    await auditOk(context, 'openui.tool.approved', conversationId, { approvalId });
    return serializeDates({
      approvalId: approved.id,
      approvedAt: approved.approvedAt,
      expiresAt: approved.authorizationExpiresAt,
    });
  }),
};
