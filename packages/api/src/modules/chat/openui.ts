import { chatContract } from '@agentport/contract/chat';
import * as C from '@agentport/core';
import { AppError, fail, notFound } from '@agentport/core';
import { assertSafeUrl } from '@agentport/core/net-guard';
import { type Database, repo } from '@agentport/db';
import * as S from '@agentport/shared';
import * as Mcp from '@modelcontextprotocol/client';
import { fromJsonSchema } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { authorizeObject } from '../../http/access.js';
import { actorOf, type RequestContext as Ctx } from '../../http/context.js';
import { routerFor } from '../../http/orpc.js';
import { toApiServer, toApiTool } from '../mcp-kit.js';
import { checkOutboundToolArgs } from '../security/outbound-policy.js';
import { invokeGeneratedInMemory } from '../servers/generated.js';
import { loadOpenuiConversation, MESSAGE_NOT_IN_CONVERSATION_MESSAGE } from './access.js';

const chat = repo.chat;
const CLIENT_TIMEOUT_MS = 35_000;
export const OPENUI_ACTION_MAX_BYTES = 64 * 1024;
type Rec = Record<string, unknown>;
const optStr = z.string().optional();
export const openUiActionContentSchema = z.tuple([
  z.object({ type: z.literal('text'), text: z.string(), output: S.outputRefSchema.optional() }),
  S.openUiActionPartSchema.extend({
    params: z.record(z.string(), z.unknown()).optional(),
    messageId: optStr,
    blockKey: optStr,
  }),
]);
type ActionPart = z.infer<typeof openUiActionContentSchema>[1];
type ToolRow = Awaited<ReturnType<typeof chat.listOpenUiTools>>[number];
const isObj = (v: unknown): v is Rec => v !== null && typeof v === 'object';
const loadServer = async (db: Database, id: string, key: string) => {
  const row = await repo.servers.getServer(db, id);
  return row ? toApiServer(row, key) : null;
};

export function openUiActionContent(a: S.OpenUiAction): z.infer<typeof openUiActionContentSchema> {
  const ctx = a.context !== undefined ? a.context : 'context' in a.params ? a.params.context : undefined;
  const p: ActionPart = { type: 'openui_action', params: a.params, ...(ctx !== undefined && { context: ctx }) };
  for (const k of ['formState', 'formName', 'messageId', 'blockKey'] as const)
    if (a[k] !== undefined) Object.assign(p, { [k]: a[k] });
  return [{ type: 'text', text: a.message }, p];
}
function walkStr(v: unknown, fn: (s: string) => string, ks?: string[]): unknown {
  if (typeof v === 'string') return fn(v);
  if (Array.isArray(v)) return v.map((x) => walkStr(x, fn, ks));
  if (!isObj(v)) return v;
  const out: Rec = {};
  for (const [k, c] of Object.entries(v)) {
    ks?.push(k);
    out[k] = walkStr(c, fn, ks);
  }
  return out;
}
export function openUiActionPolicyInputs(a: ActionPart) {
  const [values, keys]: [string[], string[]] = [[], []];
  walkStr([a.params, a.context, a.formState, a.formName], (s) => (values.push(s), s), keys);
  return {
    values,
    keys,
    apply(red: readonly string[]): ActionPart {
      let i = 0;
      const out: ActionPart = { ...a };
      for (const k of ['params', 'context', 'formState', 'formName'] as const)
        if (a[k] !== undefined) Object.assign(out, { [k]: walkStr(a[k], () => red[i++] ?? '') });
      return out;
    },
  };
}
export function sourcePairingProblem(a: S.OpenUiAction): string | null {
  if (a.type === 'open_url') return null;
  if (a.messageId === undefined && a.blockKey === undefined) return '动作缺少来源消息信息，请刷新页面后重试';
  if (a.messageId === undefined) return '动作缺少来源消息 id，请刷新页面后重试';
  return a.blockKey === undefined ? '动作缺少来源 UI 段，请刷新页面后重试' : null;
}
async function resolveBlock(db: Database, cid: string, mid: string, bk: string, isState?: boolean) {
  const m = await chat.getMessageInConversation(db, cid, mid);
  if (!m) return { kind: 'missing' as const };
  if (m.role !== 'assistant' || m.uiFormat !== 'openui') return { kind: 'not_openui' as const };
  const rec = isObj(m.content) ? m.content : null;
  if (rec && typeof rec.parentToolUseId === 'string') return { kind: 'subagent' as const };
  if (isState && (!rec || typeof rec.text !== 'string')) return { kind: 'no_text' as const };
  if (rec?.truncated === true || m.uiProgram === null) return { kind: 'no_block' as const };
  const seg = S.segmentOpenUi(m.uiProgram).find((s) => s.kind === 'openui' && s.blockKey === bk);
  return seg ? { kind: 'ok' as const, message: m, segment: seg } : { kind: 'no_block' as const };
}
const SRC_ERR = {
  missing: '动作来源消息不存在或不属于该会话，请刷新页面后重试',
  not_openui: '动作来源不是生成式 UI 的助手消息，请刷新页面后重试',
  subagent: '动作来源不是主助手消息，请刷新页面后重试',
  no_block: '动作来源的 UI 段已不存在，请刷新页面后重试',
  no_text: '动作来源的 UI 段已不存在，请刷新页面后重试',
} as const;
export async function checkOpenUiActionSource(db: Database, cid: string | undefined, a: S.OpenUiAction) {
  const pairing = sourcePairingProblem(a);
  if (pairing !== null) return pairing;
  if (a.messageId === undefined || a.blockKey === undefined) return null;
  if (cid === undefined) return '动作来源不属于任何会话，请刷新页面后重试';
  const r = await resolveBlock(db, cid, a.messageId, a.blockKey);
  return r.kind === 'ok' ? null : SRC_ERR[r.kind];
}
async function loadBlock(db: Database, cid: string, mid: string, bk: string, st: boolean) {
  const r = await resolveBlock(db, cid, mid, bk, st);
  if (r.kind === 'ok') return r;
  if (r.kind === 'missing') fail('NOT_FOUND', MESSAGE_NOT_IN_CONVERSATION_MESSAGE);
  if (r.kind === 'not_openui')
    fail('INVALID_INPUT', `该消息不是生成式 UI，无法${st ? '保存界面状态' : '执行其中的界面动作'}`);
  if (r.kind === 'subagent')
    fail('FORBIDDEN', `子智能体的输出没有可${st ? '保存的界面状态' : '执行的界面动作'}；请刷新后重试`);
  fail(
    'INVALID_INPUT',
    r.kind === 'no_text' ? '该消息没有可保存的界面状态；请刷新后重试' : `该消息没有 ${bk} 这个界面段；请刷新后重试`,
  );
}
async function validateArgs(schema: Rec, args: Rec) {
  try {
    const res = await fromJsonSchema(schema)['~standard'].validate(args);
    return 'issues' in res && res.issues ? res.issues.map((i) => i.message).join('; ') : null;
  } catch (err) {
    return `工具的参数定义是无效的 JSON Schema（${err instanceof Error ? err.message : '无法解析'}）`;
  }
}
const serverHeaders = (s: S.Server | null | undefined) =>
  s && (s.kind === 'http' || s.kind === 'generated') ? s.headers : undefined;
const bridgeConfigChanged = (a: S.Server, b: S.Server) =>
  a.kind !== b.kind ||
  a.name !== b.name ||
  (a.kind === 'generated' &&
    b.kind === 'generated' &&
    (a.baseUrl !== b.baseUrl || !Bun.deepEquals(a.headers, b.headers, true))) ||
  (a.kind === 'http' && b.kind === 'http' && (a.url !== b.url || !Bun.deepEquals(a.headers, b.headers, true)));

type AuditEx = { status?: 'ok' | 'denied' | 'error'; detail?: Record<string, string>; durationMs?: number };
const auditUi = (c: Ctx, action: string, target: string, input: Rec, ex?: AuditEx) =>
  repo.audit.writeAudit(c.db, c.log, {
    actor: actorOf(c),
    action,
    target,
    input,
    status: 'ok',
    requestId: c.requestId,
    ...ex,
  });

async function approvalRoles(c: Ctx, agentId: string): Promise<string[]> {
  const p = c.principal;
  if (!p) return [];
  if (p.kind === 'service') return [`service:${p.serviceId}`];
  const rel = await repo.access.getAgentRelation(c.db, agentId, p.businessId);
  const roles = p.roles.map((r) => `platform:${r.id}`);
  if (rel.ownerBusinessId === p.businessId) roles.push('agent:owner');
  if (rel.canMaintain) roles.push('agent:maintainer');
  if (rel.canUse || rel.canMaintain || rel.organizationVisible || rel.isDefault) roles.push('agent:user');
  return roles;
}
async function evalPolicy(c: Ctx, agentId: string, t: ToolRow, headers?: Record<string, string>) {
  const roles = await approvalRoles(c, agentId);
  const { serverId, toolId = '', pathTemplate = '', paramsIn = '', baseUrl = '' } = t;
  const m =
    t.kind === 'generated' && toolId && t.method && pathTemplate && paramsIn
      ? S.toolApprovalMethodSchema.parse(t.method)
      : undefined;
  const sel = { serverId, agentId, toolId, method: m ?? '', pathTemplate };
  const rules = m
    ? await repo.security.listEnabledToolPoliciesForTool(c.db, { ...sel, method: m })
    : await repo.security.listEnabledToolPoliciesForServer(c.db, { serverId, agentId });
  const authDigest = headers ? C.outboundAuthDigest(headers) : null;
  return C.evaluateToolApproval(t.approvalMode, rules, { ...sel, baseUrl, paramsIn, authDigest, roles });
}
async function callTool(
  c: Ctx,
  t: ToolRow,
  args: Rec,
  agentId: string,
  opts: { conversationId: string; blockKey: string; expectedDecisionHash: string; srv: S.Server },
): Promise<Mcp.CallToolResult> {
  const { NODE_ENV: nodeEnv, GENERATED_PRIVATE_HOST_ALLOWLIST: privateHostAllowlist, APP_SECRET_KEY: key } = c.config;
  const { conversationId: cid, blockKey, expectedDecisionHash, srv } = opts;
  const bare = t.name.slice(`mcp__${t.serverName}__`.length);
  const checkOutbound = (n: string, a: Rec) =>
    checkOutboundToolArgs({ db: c.db, agentId, runId: null, sourceId: `${t.serverId}/${n}`, args: a });
  const recheckApproval = async (): Promise<Mcp.CallToolResult | string | null> => {
    const [liveCat, liveSrv] = await Promise.all([
      chat.listOpenUiTools(c.db, agentId),
      loadServer(c.db, t.serverId, key),
    ]);
    const curTool = liveCat.find((e) => e.name === t.name && e.serverId === t.serverId);
    if (!curTool || !liveSrv) return '该工具或所属连接已停用或解绑；请刷新后重试';
    if (bridgeConfigChanged(srv, liveSrv)) return '连接配置已变更，调用未执行。';
    const curDec = await evalPolicy(c, agentId, curTool, serverHeaders(liveSrv));
    if (curDec.effectiveMode === 'deny') {
      const ids = curDec.matchedRules.map((r) => r.id);
      const det = ids.length ? { detail: { matchedRuleIds: JSON.stringify(ids) } } : {};
      await auditUi(c, 'openui.tool.denied', cid, { toolName: t.name, blockKey }, { status: 'denied', ...det });
      return `禁止调用：${bare}。该工具被策略禁止调用，请联系管理员。`;
    }
    if (curDec.decisionHash !== expectedDecisionHash) return '工具审批判定已变更，调用未执行。';
    if (curDec.effectiveMode === 'ask') {
      const curApr = await chat.getOpenUiApproval(c.db, cid, t.serverId, t.name, curDec.decisionHash);
      if (curApr?.approvedAt == null) return '工具审批已失效或过期；请重新申请批准后再试。';
    }
    return null;
  };
  if (srv.kind === 'generated') {
    const list = (await repo.servers.listApiTools(c.db, t.serverId))
      .map(toApiTool)
      .filter((e) => e.enabled && e.name === bare);
    if (!list.length) throw new AppError('NOT_FOUND', '该工具已停用；请刷新后重试');
    const tools = list.map((e) => (e.approvalMode === 'ask' ? { ...e, approvalMode: 'allow' as const } : e));
    const cfg = {
      serverId: t.serverId,
      name: srv.name,
      baseUrl: srv.baseUrl,
      headers: srv.headers,
      tools,
      nodeEnv,
      privateHostAllowlist,
    };
    return invokeGeneratedInMemory(
      { ...cfg, checkOutbound, recheckApproval },
      'agentport-openui',
      bare,
      args,
      CLIENT_TIMEOUT_MS,
    );
  }
  if (srv.kind !== 'http') throw new AppError('FORBIDDEN', `${srv.kind} 工具不能从浏览器调用；请让模型在沙盒内使用`);
  await assertSafeUrl(srv.url, nodeEnv);
  const checked = await checkOutbound(bare, args);
  if (checked.blocked) throw new AppError('CONTENT_BLOCKED', C.CONTENT_BLOCKED_MESSAGE);
  const blocked = await recheckApproval();
  if (typeof blocked === 'string') return { isError: true, content: [{ type: 'text', text: blocked }] };
  if (blocked) return blocked;
  const client = new Mcp.Client({ name: 'agentport-openui', version: '0.1.0' });
  const requestInit = { headers: srv.headers, redirect: 'error' as const };
  try {
    await client.connect(new Mcp.StreamableHTTPClientTransport(new URL(srv.url), { requestInit }), { timeout: 5000 });
    return await client.callTool({ name: bare, arguments: checked.args }, { timeout: CLIENT_TIMEOUT_MS });
  } finally {
    await client.close().catch(() => {});
  }
}

const os = routerFor(chatContract);
export const chatOpenuiRouter = {
  saveOpenuiState: os.saveOpenuiState.handler(async ({ input: i, context: c }) => {
    const [{ conversationId: cid, messageId: mid }, { blockKey, state }] = [i.params, i.body];
    await loadOpenuiConversation(c, cid, 'conversations.update');
    await loadBlock(c.db, cid, mid, blockKey, true);
    if (Buffer.byteLength(JSON.stringify(state), 'utf8') > S.OPENUI_STATE_MAX_BYTES)
      fail('PAYLOAD_TOO_LARGE', '生成式 UI 状态超过 64KB 上限，未保存');
    const saved = await chat.patchMessageUiState(c.db, cid, mid, blockKey, state, S.OPENUI_STATE_TOTAL_MAX_BYTES);
    if (saved === 'too_large') fail('PAYLOAD_TOO_LARGE', '生成式 UI 总状态超过 256KB 上限，未保存');
    if (saved === 'not_found') fail('NOT_FOUND', MESSAGE_NOT_IN_CONVERSATION_MESSAGE);
    await auditUi(c, 'openui.state.saved', mid, { conversationId: cid, blockKey });
    return { version: 1, blockKey };
  }),
  callOpenuiTool: os.callOpenuiTool.handler(async ({ input: i, context: c }) => {
    const [{ conversationId: cid, toolName }, { args, messageId: mid, blockKey }] = [i.params, i.body];
    const conv = await loadOpenuiConversation(c, cid, 'conversations.update');
    const agObj = { agentId: conv.agentId, objectId: conv.agentId };
    await authorizeObject(c, 'agents.use', agObj, '专家不存在或无权使用；请让负责人重新授权后再试');
    const { message, segment } = await loadBlock(c.db, cid, mid, blockKey, false);
    const deny = async (msg: string, name = toolName, ruleIds?: string[]) => {
      const det = ruleIds?.length ? { detail: { matchedRuleIds: JSON.stringify(ruleIds) } } : {};
      await auditUi(c, 'openui.tool.denied', cid, { toolName: name, blockKey }, { status: 'denied', ...det });
      return fail('FORBIDDEN', msg);
    };
    if (!C.declaredOpenUiTools(segment.text).has(toolName)) return deny('该界面段未声明此工具调用；请刷新后重试');
    const snap = await chat.getRunDefinitionSnapshotForMessage(c.db, cid, message);
    const snapTool = snap
      ? chat.listOpenUiToolsFromSnapshot(snap.agent, snap.resources.servers).find((e) => e.name === toolName)
      : undefined;
    const unbound = '该工具未绑定到当前智能体或已停用；请让管理员在智能体配置里绑定后再试';
    if (snap && !snapTool) return deny(unbound);
    const tool = (await chat.listOpenUiTools(c.db, conv.agentId)).find(
      (e) => e.name === toolName && (!snapTool || e.serverId === snapTool.serverId),
    );
    if (!tool) return deny(unbound);
    const invalid = await validateArgs(tool.inputSchema, args);
    if (invalid !== null) fail('INVALID_INPUT', `工具参数不合法：${invalid}`);
    const srv = await loadServer(c.db, tool.serverId, c.config.APP_SECRET_KEY);
    if (!srv) throw new AppError('NOT_FOUND', '该工具所属的连接已不存在；请让管理员重新绑定');
    const dec = await evalPolicy(c, conv.agentId, tool, serverHeaders(srv));
    if (dec.effectiveMode === 'deny')
      return deny(
        '该工具被策略禁止调用；请联系管理员',
        tool.name,
        dec.matchedRules.map((r) => r.id),
      );
    const { serverId, name } = tool;
    const apr = await chat.getOpenUiApproval(c.db, cid, serverId, name, dec.decisionHash);
    if (dec.effectiveMode === 'ask' && apr?.approvedAt == null) {
      const r1 = { conversationId: cid, messageId: mid, serverId, toolName: name, decisionHash: dec.decisionHash };
      const pending = await chat.requestOpenUiApproval(c.db, r1);
      if (!pending.approvedAt || !pending.authorizationExpiresAt || pending.authorizationExpiresAt <= new Date()) {
        await auditUi(c, 'openui.tool.approval_required', cid, { toolName: name, approvalId: pending.id });
        return { status: 202 as const, body: { status: 'approval_required' as const, approvalId: pending.id } };
      }
    }
    const t0 = Date.now();
    try {
      const callOpts = { conversationId: cid, blockKey, expectedDecisionHash: dec.decisionHash, srv };
      const res = await callTool(c, tool, args, conv.agentId, callOpts);
      const sc = res.structuredContent !== undefined ? { structuredContent: res.structuredContent } : {};
      const errOpt = res.isError !== undefined ? { isError: res.isError } : {};
      const data = C.extractToolResult({ content: res.content, ...sc, ...errOpt });
      await auditUi(c, 'openui.tool.called', cid, { toolName: name, blockKey }, { durationMs: Date.now() - t0 });
      return { status: 200 as const, body: { status: 'ok' as const, data } };
    } catch (err) {
      const known = err instanceof AppError || (err instanceof Error && err.name === 'McpToolError');
      const error = known ? err.message : '工具调用失败';
      const ex: AuditEx = { status: 'error', durationMs: Date.now() - t0 };
      await auditUi(c, 'openui.tool.called', cid, { toolName: name, blockKey, error }, ex);
      return { status: 200 as const, body: { status: 'error' as const, error } };
    }
  }),
  approveOpenuiTool: os.approveOpenuiTool.handler(async ({ input: i, context: c }) => {
    const { conversationId: cid, approvalId } = i.params;
    await loadOpenuiConversation(c, cid, 'runs.approve');
    const by = c.principal?.kind === 'user' ? c.principal.businessId : null;
    const ok = await chat.approveOpenUiApproval(c.db, cid, approvalId, by);
    if (!ok) notFound('approval', '没有这条待批准记录；它可能已批准或不属于该会话，请刷新后重试');
    await auditUi(c, 'openui.tool.approved', cid, { approvalId });
    return { approvalId: ok.id, approvedAt: ok.approvedAt, expiresAt: ok.authorizationExpiresAt };
  }),
};
