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
import { actorOf, type AppContext, type RequestContext as Ctx } from '../../http/context.js';
import { routerFor } from '../../http/orpc.js';
import { toIso } from '../../lib/iso.js';
import { checkOutboundToolArgs } from '../security/outbound-policy.js';
import { buildGeneratedServer } from '../servers/generated.js';
import { getServerWithSecrets, listTools, str } from '../servers/repo.js';
import { loadOpenuiConversation, MESSAGE_NOT_IN_CONVERSATION_MESSAGE } from './access.js';

const chat = repo.chat;
const CLIENT_TIMEOUT_MS = 35_000;
export const OPENUI_ACTION_MAX_BYTES = 64 * 1024;
type Rec = Record<string, unknown>;
const optStr = z.string().optional();
const actExt = {
  params: z.record(z.string(), z.unknown()).optional(),
  messageId: optStr,
  blockKey: optStr,
};
export const openUiActionContentSchema = z.tuple([
  z.object({ type: z.literal('text'), text: z.string(), output: S.outputRefSchema.optional() }),
  S.openUiActionPartSchema.extend(actExt),
]);
type ActionPart = z.infer<typeof openUiActionContentSchema>[1];
type ToolRow = Awaited<ReturnType<typeof chat.listOpenUiTools>>[number];
const isObj = (v: unknown): v is Rec => v !== null && typeof v === 'object';

export function openUiActionContent(a: S.OpenUiAction): z.infer<typeof openUiActionContentSchema> {
  const ctx = a.context !== undefined ? a.context : 'context' in a.params ? a.params.context : undefined;
  const p: ActionPart = {
    type: 'openui_action',
    params: a.params,
    ...(ctx !== undefined && { context: ctx }),
  };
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
  const collect = (s: string) => {
    values.push(s);
    return s;
  };
  walkStr([a.params, a.context, a.formState, a.formName], collect, keys);
  return {
    values,
    keys,
    apply(red: readonly string[]): ActionPart {
      let i = 0;
      const next = () => red[i++] ?? '';
      const out: ActionPart = { ...a };
      for (const k of ['params', 'context', 'formState', 'formName'] as const)
        if (a[k] !== undefined) Object.assign(out, { [k]: walkStr(a[k], next) });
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
  const body = typeof rec?.text === 'string' ? rec.text : (chat.messageText(m.content) ?? '');
  const seg = S.segmentOpenUi(m.uiProgram ?? body).find((s) => s.kind === 'openui' && s.blockKey === bk);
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
  if (r.kind === 'no_text') fail('INVALID_INPUT', '该消息没有可保存的界面状态；请刷新后重试');
  fail('INVALID_INPUT', `该消息没有 ${bk} 这个界面段；请刷新后重试`);
}
async function validateArgs(schema: Rec, args: Rec) {
  try {
    const res = await fromJsonSchema(schema)['~standard'].validate(args);
    return 'issues' in res && res.issues ? res.issues.map((i) => i.message).join('; ') : null;
  } catch (err) {
    return `工具的参数定义是无效的 JSON Schema（${err instanceof Error ? err.message : '无法解析'}）`;
  }
}
async function loadBridgeServer(c: AppContext, serverId: string, snap?: S.AgentDefinitionServer) {
  const key = c.config.APP_SECRET_KEY;
  if (snap) {
    const headers = snap.secretsEncrypted ? await C.decryptSecrets(snap.secretsEncrypted, key) : {};
    return { kind: snap.kind, name: snap.name, url: str(snap.config.url), baseUrl: str(snap.config.baseUrl), headers };
  }
  return getServerWithSecrets(c.db, serverId, key);
}
type BridgeServer = NonNullable<Awaited<ReturnType<typeof loadBridgeServer>>>;
const serverHeaders = (s: BridgeServer | null | undefined) =>
  s && (s.kind === 'http' || s.kind === 'generated') ? s.headers : undefined;
const bridgeConfigChanged = (a: BridgeServer, b: BridgeServer) =>
  a.kind !== b.kind ||
  a.name !== b.name ||
  (a.kind === 'generated' &&
    b.kind === 'generated' &&
    (a.baseUrl !== b.baseUrl || !Bun.deepEquals(a.headers, b.headers, true))) ||
  (a.kind === 'http' && b.kind === 'http' && (a.url !== b.url || !Bun.deepEquals(a.headers, b.headers, true)));

async function callTool(
  c: Ctx,
  t: ToolRow,
  args: Rec,
  agentId: string,
  opts: {
    conversationId: string;
    blockKey: string;
    expectedDecisionHash: string;
    srv: BridgeServer;
    snap?: S.AgentDefinitionServer;
  },
): Promise<Mcp.CallToolResult> {
  const cfg = c.config;
  const [nodeEnv, allow] = [cfg.NODE_ENV, cfg.GENERATED_PRIVATE_HOST_ALLOWLIST];
  const { conversationId: cid, blockKey, expectedDecisionHash, srv, snap } = opts;
  const bare = t.name.slice(`mcp__${t.serverName}__`.length);
  const client = new Mcp.Client({ name: 'agentport-openui', version: '0.1.0' });
  const checkOutbound = (n: string, a: Rec) => {
    const o = { db: c.db, agentId, runId: null, sourceId: `${t.serverId}/${n}`, args: a };
    return checkOutboundToolArgs(o);
  };
  const recheckApproval = async (): Promise<Mcp.CallToolResult | string | null> => {
    let curTool: ToolRow | undefined = t;
    let curHeaders = serverHeaders(srv);
    if (!snap) {
      const [liveCat, liveSrv] = await Promise.all([
        chat.listOpenUiTools(c.db, agentId),
        loadBridgeServer(c, t.serverId),
      ]);
      curTool = liveCat.find((e) => e.name === t.name);
      if (!curTool || !liveSrv) return '该工具或所属连接已停用或解绑；请刷新后重试';
      curHeaders = serverHeaders(liveSrv);
      if (bridgeConfigChanged(srv, liveSrv)) return '连接配置已变更，调用未执行。';
    }
    const curDec = await evalPolicy(c, agentId, curTool, curHeaders);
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
  let transport: Mcp.InMemoryTransport | Mcp.StreamableHTTPClientTransport;
  let closeExtra: (() => Promise<void>) | undefined;
  let [callArgs, timeout]: [Rec, number | undefined] = [args, undefined];
  if (srv.kind === 'generated') {
    const list = snap ? (snap.tools ?? []) : await listTools(c.db, t.serverId);
    const apiTools = list.filter((e) => e.enabled && e.name === bare);
    if (!apiTools.length) throw new AppError('NOT_FOUND', '该工具已停用；请刷新后重试');
    const tools = apiTools.map((e) => (e.approvalMode === 'ask' ? { ...e, approvalMode: 'allow' as const } : e));
    const { name, baseUrl, headers } = srv;
    const srvCfg = { name, baseUrl, headers, tools, nodeEnv, checkOutbound, recheckApproval };
    const built = buildGeneratedServer({ ...srvCfg, privateHostAllowlist: allow });
    const [cs, ss] = Mcp.InMemoryTransport.createLinkedPair();
    await built.connect(ss);
    transport = cs;
    closeExtra = () => built.close().catch(() => {});
  } else {
    if (srv.kind !== 'http') throw new AppError('FORBIDDEN', `${srv.kind} 工具不能从浏览器调用；请让模型在沙盒内使用`);
    await assertSafeUrl(srv.url, nodeEnv);
    const checked = await checkOutbound(bare, args);
    if (checked.blocked) throw new AppError('CONTENT_BLOCKED', C.CONTENT_BLOCKED_MESSAGE);
    const blocked = await recheckApproval();
    if (typeof blocked === 'string') return { isError: true, content: [{ type: 'text', text: blocked }] };
    if (blocked) return blocked;
    [callArgs, timeout] = [checked.args, 5000];
    const requestInit = { headers: srv.headers, redirect: 'error' as const };
    transport = new Mcp.StreamableHTTPClientTransport(new URL(srv.url), { requestInit });
  }
  try {
    await client.connect(transport, timeout ? { timeout } : undefined);
    return await client.callTool({ name: bare, arguments: callArgs }, { timeout: CLIENT_TIMEOUT_MS });
  } finally {
    await client.close().catch(() => {});
    await closeExtra?.();
  }
}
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
  const gen = t.kind === 'generated' && toolId && t.method && pathTemplate && paramsIn;
  const m = gen ? S.toolApprovalMethodSchema.parse(t.method) : undefined;
  const sel = { serverId, agentId, toolId, method: m ?? '', pathTemplate };
  const rules = m
    ? await repo.security.listEnabledToolPoliciesForTool(c.db, { ...sel, method: m })
    : await repo.security.listEnabledToolPoliciesForServer(c.db, { serverId, agentId });
  const authDigest = headers ? C.outboundAuthDigest(headers) : null;
  return C.evaluateToolApproval(t.approvalMode, rules, { ...sel, baseUrl, paramsIn, authDigest, roles });
}
type AuditEx = {
  status?: 'ok' | 'denied' | 'error';
  detail?: Record<string, string>;
  durationMs?: number;
};
const auditUi = (c: Ctx, action: string, target: string, input: Rec, ex?: AuditEx) => {
  const base = { actor: actorOf(c), action, target, input, status: 'ok' as const };
  return repo.audit.writeAudit(c.db, c.log, { ...base, requestId: c.requestId, ...ex });
};
const toolRes = (b: S.OpenUiToolResult) => ({
  status: 200 as const,
  body: S.openUiToolResultSchema.parse(b),
});
const os = routerFor(chatContract);

export const chatOpenuiRouter = {
  saveOpenuiState: os.saveOpenuiState.handler(async ({ input: i, context: c }) => {
    const { conversationId: cid, messageId: mid } = i.params;
    const { blockKey, state } = i.body;
    await loadOpenuiConversation(c, cid, 'conversations.update');
    await loadBlock(c.db, cid, mid, blockKey, true);
    if (Buffer.byteLength(JSON.stringify(state), 'utf8') > S.OPENUI_STATE_MAX_BYTES)
      fail('PAYLOAD_TOO_LARGE', '生成式 UI 状态超过 64KB 上限，未保存');
    const max = S.OPENUI_STATE_TOTAL_MAX_BYTES;
    const saved = await chat.patchMessageUiState(c.db, cid, mid, blockKey, state, max);
    if (saved === 'too_large') fail('PAYLOAD_TOO_LARGE', '生成式 UI 总状态超过 256KB 上限，未保存');
    if (saved === 'not_found') fail('NOT_FOUND', MESSAGE_NOT_IN_CONVERSATION_MESSAGE);
    await auditUi(c, 'openui.state.saved', mid, { conversationId: cid, blockKey });
    return { version: 1, blockKey };
  }),
  callOpenuiTool: os.callOpenuiTool.handler(async ({ input: i, context: c }) => {
    const { conversationId: cid, toolName } = i.params;
    const { args, messageId: mid, blockKey } = i.body;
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
    const cat = snap
      ? chat.listOpenUiToolsFromSnapshot(snap.agent, snap.resources.servers)
      : await chat.listOpenUiTools(c.db, conv.agentId);
    const tool = cat.find((e) => e.name === toolName);
    if (!tool) return deny('该工具未绑定到当前智能体或已停用；请让管理员在智能体配置里绑定后再试');
    const invalid = await validateArgs(tool.inputSchema, args);
    if (invalid !== null) fail('INVALID_INPUT', `工具参数不合法：${invalid}`);
    const snapSrv = snap?.resources.servers.find((e) => e.id === tool.serverId);
    const srv = await loadBridgeServer(c, tool.serverId, snapSrv);
    if (!srv) throw new AppError('NOT_FOUND', '该工具所属的连接已不存在；请让管理员重新绑定');
    const dec = await evalPolicy(c, conv.agentId, tool, serverHeaders(srv));
    if (dec.effectiveMode === 'deny') {
      const ids = dec.matchedRules.map((r) => r.id);
      return deny('该工具被策略禁止调用；请联系管理员', tool.name, ids);
    }
    const { serverId, name } = tool;
    const apr = await chat.getOpenUiApproval(c.db, cid, serverId, name, dec.decisionHash);
    if (dec.effectiveMode === 'ask' && apr?.approvedAt == null) {
      const r1 = { conversationId: cid, messageId: mid, serverId, toolName: name };
      const pending = await chat.requestOpenUiApproval(c.db, {
        ...r1,
        decisionHash: dec.decisionHash,
      });
      const aud = { toolName: name, approvalId: pending.id };
      await auditUi(c, 'openui.tool.approval_required', cid, aud);
      const body: S.OpenUiToolResult = { status: 'approval_required', approvalId: pending.id };
      return { status: 202 as const, body };
    }
    const t0 = Date.now();
    try {
      const callOpts = {
        conversationId: cid,
        blockKey,
        expectedDecisionHash: dec.decisionHash,
        srv,
        ...(snapSrv ? { snap: snapSrv } : {}),
      };
      const res = await callTool(c, tool, args, conv.agentId, callOpts);
      const sc = res.structuredContent !== undefined ? { structuredContent: res.structuredContent } : {};
      const errOpt = res.isError !== undefined ? { isError: res.isError } : {};
      const out = { content: res.content, ...sc, ...errOpt };
      const data = C.extractToolResult(out);
      const ex: AuditEx = { durationMs: Date.now() - t0 };
      await auditUi(c, 'openui.tool.called', cid, { toolName: name, blockKey }, ex);
      return toolRes({ status: 'ok', data });
    } catch (err) {
      const known = err instanceof AppError || (err instanceof Error && err.name === 'McpToolError');
      const error = known ? err.message : '工具调用失败';
      const ex: AuditEx = { status: 'error', durationMs: Date.now() - t0 };
      await auditUi(c, 'openui.tool.called', cid, { toolName: name, blockKey, error }, ex);
      return toolRes({ status: 'error', error });
    }
  }),
  approveOpenuiTool: os.approveOpenuiTool.handler(async ({ input: i, context: c }) => {
    const { conversationId: cid, approvalId } = i.params;
    await loadOpenuiConversation(c, cid, 'runs.approve');
    const by = c.principal?.kind === 'user' ? c.principal.businessId : null;
    const ok = await chat.approveOpenUiApproval(c.db, cid, approvalId, by);
    if (!ok) notFound('approval', '没有这条待批准记录；它可能已批准或不属于该会话，请刷新后重试');
    await auditUi(c, 'openui.tool.approved', cid, { approvalId });
    const [approvedAt, expiresAt] = [toIso(ok.approvedAt), toIso(ok.authorizationExpiresAt)];
    return { approvalId: ok.id, approvedAt, expiresAt };
  }),
};
