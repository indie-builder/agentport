import { channelsContract } from '@agentport/contract/channels';
import * as C from '@agentport/core';
import { fail } from '@agentport/core';
import { idSuffix, newId, repo } from '@agentport/db';
import * as S from '@agentport/shared';

import { authorizeObject, requireUser } from '../../http/access.js';
import { domainAudit } from '../../http/audit.js';
import { actorOf, type RequestContext as Ctx } from '../../http/context.js';
import * as E from '../../http/errors.js';
import { withIdempotency } from '../../http/idempotency.js';
import { routerFor } from '../../http/orpc.js';
import { cursorOption, mapPage } from '../../http/pagination.js';
import { isoDates, omitIso, toIso } from '../../lib/iso.js';
import * as O from '../../lib/outputs.js';
import { publishChannelEventSafely } from '../../queue/producer.js';
import { listConvOutputs, loadReadableConversation } from '../chat/access.js';
import { recheckRunApproval } from '../runs/approval-policy.js';
import { cancelAgentRun } from '../runs/cancel-run.js';
import { requireRunQueueCapacity } from '../runs/capacity.js';
import { toRunDetail } from '../runs/events.js';
import { answerRunQuestion } from '../runs/questions.js';
import { auditChRead, memberRun, pubChMsg, readChOutput, runConv, sub } from './helpers.js';
import { dispatchMessageWakes } from './wakes.js';

const ch = repo.channels;
const os = routerFor(channelsContract);
const [audit, auditRun] = [domainAudit('channel'), domainAudit('agent.run')];
const uid = (c: Ctx) => requireUser(c).businessId;
const toBinding = (r: repo.channels.ChannelAgentBindingRow) => omitIso(r, ['contextSeq']);
const toApr = (r: repo.channels.ChannelApprovalItem) => omitIso(r, ['deniedAt']);
const own = (v: string) => ({ owner_only: `仅频道 owner 可以${v} owner` });
const [BIND_FORB, MEM_FORB] = ['当前频道角色无权管理智能体绑定', '当前频道角色无权管理成员'];
const [MEM_MISS, BIND_MISS] = [{ member: '成员不存在' }, { agent: '智能体绑定不存在' }];
const [VIEWER_POST, VIEWER_HO] = ['viewer 不能发言', 'viewer 不能发起交接'];
const SRC_RUN_MISS = '来源运行不存在，可能已被删除';
const APR_CF = {
  decided: '该审批请求已被其他成员处理，请刷新后重试',
  decision_changed: '工具审批判定已变更，请让智能体重新发起',
  expired: '该审批请求已过期，请让智能体重新发起',
} as const;

type StdRes =
  | { kind: 'ok' }
  | { kind: 'not_found'; target?: string }
  | { kind: 'forbidden'; reason?: string }
  | { kind: 'conflict'; reason?: string };
type MsgMap = string | Record<string, string>;
const pickMsg = (m: MsgMap | undefined, k: string | undefined, fb: string) =>
  typeof m === 'string' ? m : (k && m?.[k]) || fb;
function okOrFail<T extends StdRes>(r: T, fb?: MsgMap, nf?: MsgMap, cf?: MsgMap) {
  if (r.kind === 'ok') return r as Extract<T, { kind: 'ok' }>;
  if (r.kind === 'not_found') fail('NOT_FOUND', pickMsg(nf, r.target, E.CHANNEL_NOT_FOUND_MESSAGE));
  if (r.kind === 'forbidden') fail('FORBIDDEN', pickMsg(fb, r.reason, MEM_FORB));
  fail('CONFLICT', pickMsg(cf, r.reason, '操作冲突'));
}
const clip = (v: string, max: number) => {
  const arr = Array.from(v);
  return arr.length <= max ? v : arr.slice(0, max).join('');
};
type AuditIn = Parameters<typeof repo.audit.writeAudit>[2];
type AuditEv = Omit<AuditIn, 'actor' | 'action' | 'status' | 'requestId'> & {
  status?: 'ok' | 'error';
};
const auditFull = (c: Ctx, action: string, ev: AuditEv) => {
  const base = { actor: actorOf(c), action, status: 'ok' as const, requestId: c.requestId };
  return repo.audit.writeAudit(c.db, c.log, { ...base, ...ev });
};
const auditMem = (c: Ctx, act: string, target: string, subId: string, input: unknown) =>
  auditFull(c, `channel.member.${act}`, { target, subjectBusinessId: subId, input });
const reqManage = async (c: Ctx, id: string) => okOrFail(await ch.getChannelManageAccess(c.db, sub(c), id), BIND_FORB);

async function cancelChRun(c: Ctx, channelId: string, r: repo.channels.ControlRun, notify = false) {
  if (!S.isActiveRunStatus(r.status)) return false;
  const res = await cancelAgentRun(c, r.id);
  if (res === 'queued') {
    const { id: runId, agentId } = r;
    const ev = S.channelRunFinishedEvent({ channelId, runId, agentId, status: 'cancelled' });
    await publishChannelEventSafely(c.log, channelId, ev, { runId });
    if (notify) {
      const body = '运行已停止，打开运行详情查看状态。';
      const o = { channelId, agentId, runId, allowArchived: true, body };
      const pub = (n: Awaited<ReturnType<typeof ch.postSystemMessage>>) =>
        n && pubChMsg(c.log, channelId, ch.toChannelMessage(n), { runId });
      const warn = (err: unknown) => c.log.warn({ err, runId }, 'channel stop notice failed');
      await ch.postSystemMessage(c.db, o).then(pub, warn);
    }
  }
  return res !== null;
}
type StrictStop = [string, string, Record<string, unknown>, string];
async function stopRuns(c: Ctx, id: string, runs: repo.channels.ControlRun[], why: string, st?: StrictStop) {
  let cancelled = 0;
  const failedRunIds: string[] = [];
  for (const r of runs) {
    try {
      if (await cancelChRun(c, id, r)) cancelled += 1;
    } catch (err) {
      c.log.warn({ err, runId: r.id }, 'channel control cancel failed');
      failedRunIds.push(r.id);
    }
  }
  if (failedRunIds.length) c.log.warn({ channelId: id, failedRunIds }, `channel ${why} left runs uncancelled`);
  if (!st) return cancelled;
  const [action, target, base, errMsg] = st;
  const errF = failedRunIds.length > 0;
  const input = { ...base, cancelledRuns: cancelled, ...(errF && { failedRunIds }) };
  await auditFull(c, action, { target, input, ...(errF && { status: 'error' as const }) });
  if (errF) throw new E.AppError('SERVICE_UNAVAILABLE', errMsg, { retryable: true });
  return cancelled;
}
const discardAtts = (c: Ctx, channelId: string, messageId: string, msg: string) => {
  const warn = (err: unknown) => c.log.warn({ err, channelId, messageId }, msg);
  return C.removeChannelInputs({ root: c.config.WORKSPACES_DIR, channelId, messageId }).catch(warn);
};
async function decideApr(c: Ctx, p: { id: string; approvalId: string }, dec: 'approve' | 'deny') {
  const isApp = dec === 'approve';
  const fn = isApp ? ch.approveChannelApproval : ch.denyChannelApproval;
  const args = { channelId: p.id, approvalId: p.approvalId, businessId: uid(c) };
  const raw = await fn(c.db, args, recheckRunApproval(c.log, c.config.APP_SECRET_KEY));
  const verb = isApp ? '批准' : '拒绝';
  const cf = { ...APR_CF, run_inactive: `运行已结束或尚未开始，无法${verb}；请刷新运行状态` };
  const [fb, nf] = [`当前频道角色无权${verb}该请求`, '审批请求不存在或不属于该频道'];
  const { approval: a } = okOrFail(raw, fb, nf, cf);
  const { id: approvalId, runId, serverId, toolName } = a;
  const warn = (err: unknown) => c.log.warn({ err, approvalId }, `${dec} notification mark-read failed`);
  await repo.notifications.markBySource(c.db, 'approval', `channel-approval:${approvalId}`).catch(warn);
  await auditRun(c, isApp ? 'approved' : 'denied', runId, { approvalId, serverId, toolName });
  return toApr(a);
}
async function postChMsg(
  c: Ctx,
  id: string,
  payload: Parameters<typeof ch.postMessage>[3],
  discard: () => Promise<void>,
  msgs: [string, string, string],
) {
  let res: Awaited<ReturnType<typeof ch.postMessage>>;
  try {
    res = await ch.postMessage(c.db, sub(c), id, payload);
  } catch (err) {
    await discard();
    throw err;
  }
  if (res.kind !== 'ok' || res.duplicate) await discard();
  if (res.kind === 'not_found') fail('NOT_FOUND', E.CHANNEL_NOT_FOUND_MESSAGE);
  if (res.kind === 'forbidden') fail('FORBIDDEN', msgs[0]);
  if (res.kind === 'invalid_mentions') fail('INVALID_INPUT', msgs[1]);
  if (res.kind === 'too_many_wakes') fail('INVALID_INPUT', msgs[2]);
  return { message: ch.toChannelMessage(res.message), duplicate: res.duplicate };
}

export const channelsRouter = os.router({
  list: os.list.handler(async ({ input: { query: q }, context: c }) => {
    const user = requireUser(c);
    const raw = await ch.listChannels(
      c.db,
      { businessId: user.businessId },
      { ...cursorOption(q.cursor), limit: q.limit },
    );
    const page = mapPage(raw, (r) => isoDates(r, { lastMessage: r.lastMessage && isoDates(r.lastMessage) }));
    if (user.grants.some((g) => g.permissionId === 'conversations.read' && g.scope === 'platform')) {
      const foreign = page.items.filter((x) => x.createdBy !== user.businessId);
      if (foreign.length > 0) {
        const channelIds = foreign.map((x) => x.id);
        const owners = [...new Set(foreign.map((x) => x.createdBy))];
        await auditFull(c, 'access.cross_user.conversations.read', {
          actorKind: 'user',
          ...(owners.length === 1 ? { subjectBusinessId: owners[0] } : {}),
          target: 'channels:list',
          input: { count: foreign.length, channelIds },
          detail: {
            count: String(foreign.length),
            channelIds: channelIds.join(','),
            subjectBusinessIds: owners.join(','),
          },
        });
      }
    }
    return page;
  }),
  create: os.create.handler(async ({ input: { body: b }, context: c }) => {
    const { name, description = null } = b;
    const inRow = { id: newId('channel'), name, description, createdBy: uid(c) };
    const row = await ch.createChannel(c.db, inRow);
    await audit(c, 'created', row.id, { name: row.name, description: row.description });
    return isoDates(row);
  }),
  detail: os.detail.handler(async ({ input: { params: p }, context: c }) => {
    const res = await ch.getChannelDetail(c.db, sub(c), p.id);
    if ('kind' in res) fail('NOT_FOUND', E.CHANNEL_NOT_FOUND_MESSAGE);
    await auditChRead(c, res.channel);
    const members = res.members.map((m) => isoDates(m));
    return isoDates(res.channel, { members, agentBindings: res.agentBindings.map(toBinding) });
  }),
  update: os.update.handler(async ({ input: i, context: c }) => {
    const raw = await ch.updateChannel(c.db, sub(c), i.params.id, i.body);
    const { channel } = okOrFail(raw, '当前频道角色无权管理该频道');
    await audit(c, 'updated', channel.id, i.body);
    return isoDates(channel);
  }),
  addMember: os.addMember.handler(async ({ input: i, context: c }) => {
    const raw = await ch.addMember(c.db, sub(c), i.params.id, i.body);
    if (raw.kind === 'forbidden' && raw.reason === 'account_disabled') fail('CONFLICT', E.ACCOUNT_DISABLED_MESSAGE);
    const nf = { account: C.ACCOUNT_NOT_FOUND_MESSAGE };
    const { member: m } = okOrFail(raw, own('授予'), nf, '该账户已是频道成员');
    await auditMem(c, 'added', i.params.id, m.businessId, { role: i.body.role });
    return isoDates(m);
  }),
  updateMember: os.updateMember.handler(async ({ input: i, context: c }) => {
    const { id, businessId } = i.params;
    const raw = await ch.updateMemberRole(c.db, sub(c), id, businessId, i.body.role);
    const { member: m } = okOrFail(raw, own('授予或修改'), MEM_MISS, '最后一个 owner 不能降级');
    await auditMem(c, 'role_updated', id, m.businessId, { role: i.body.role });
    return isoDates(m);
  }),
  removeMember: os.removeMember.handler(async ({ input: { params: p }, context: c }) => {
    const raw = await ch.removeMember(c.db, sub(c), p.id, p.businessId);
    const { runs } = okOrFail(raw, own('移除'), MEM_MISS, '最后一个 owner 不能移除');
    const cancelledRuns = await stopRuns(c, p.id, runs, 'member removal');
    await auditMem(c, 'removed', p.id, p.businessId, { cancelledRuns });
    return undefined;
  }),
  addAgent: os.addAgent.handler(async ({ input: i, context: c }) => {
    const { agentId, autoWakeOnAll } = i.body;
    await reqManage(c, i.params.id);
    const miss = '智能体不存在，可能已被删除';
    await authorizeObject(c, 'agents.use', { agentId }, miss);
    const raw = await ch.addAgentBinding(c.db, sub(c), i.params.id, { agentId, autoWakeOnAll });
    const { binding } = okOrFail(raw, BIND_FORB, { agent: miss }, '该智能体已绑定此频道');
    await audit(c, 'agent.bound', i.params.id, { agentId, autoWakeOnAll });
    return toBinding(binding);
  }),
  updateAgent: os.updateAgent.handler(async ({ input: i, context: c }) => {
    const { id, agentId } = i.params;
    const { autoWakeOnAll } = i.body;
    await reqManage(c, id);
    const raw = await ch.updateAgentBinding(c.db, sub(c), id, agentId, { autoWakeOnAll });
    const { binding } = okOrFail(raw, BIND_FORB, BIND_MISS);
    await audit(c, 'agent.updated', id, { agentId, autoWakeOnAll });
    return toBinding(binding);
  }),
  removeAgent: os.removeAgent.handler(async ({ input: { params: p }, context: c }) => {
    const raw = await ch.removeAgentBinding(c.db, sub(c), p.id, p.agentId);
    const { runs } = okOrFail(raw, BIND_FORB, BIND_MISS);
    const cancelledRuns = await stopRuns(c, p.id, runs, 'agent removal');
    await audit(c, 'agent.removed', p.id, { agentId: p.agentId, cancelledRuns });
    return undefined;
  }),
  messages: os.messages.handler(async ({ input: i, context: c }) => {
    const { after, limit, before } = i.query;
    const opts = { after, limit, ...(before !== undefined && { before }) };
    const res = await ch.listMessages(c.db, sub(c), i.params.id, opts);
    if (res.kind === 'not_found') fail('NOT_FOUND', E.CHANNEL_NOT_FOUND_MESSAGE);
    await auditChRead(c, { id: i.params.id, createdBy: res.createdBy });
    return res.items.map(ch.toChannelMessage);
  }),
  postMessage: os.postMessage.handler(async ({ input: i, context: c }) => {
    const [channelId, b] = [i.params.id, i.body];
    const [mentions, mentionAll] = [b.mentions ?? [], b.mentionAll ?? false];
    if (mentions.length || mentionAll) {
      const role = await ch.channelMemberRole(c.db, channelId, uid(c));
      if (role === null) fail('NOT_FOUND', E.CHANNEL_NOT_FOUND_MESSAGE);
      if (role === 'viewer') fail('FORBIDDEN', VIEWER_POST);
      await requireRunQueueCapacity();
    }
    const [messageId, root] = [newId('channelMessage'), c.config.WORKSPACES_DIR];
    const inputs = b.attachments ?? [];
    const atts = await C.writeChannelAttachments({ root, channelId, messageId, inputs });
    const discard = () =>
      atts.length ? discardAtts(c, channelId, messageId, 'channel attachment cleanup failed') : Promise.resolve();
    const cidOpt = b.clientMessageId !== undefined ? { clientMessageId: b.clientMessageId } : {};
    const mOpt = { ...(mentions.length && { mentions }), ...(mentionAll && { mentionAll }) };
    const payload = {
      id: messageId,
      body: b.body ?? '',
      ...cidOpt,
      ...mOpt,
      ...(atts.length && { attachments: atts }),
    };
    const tooMany = `一次最多唤醒 ${S.CHANNEL_MAX_WAKE_AGENTS} 个智能体`;
    const msgs: [string, string, string] = [VIEWER_POST, '只能 @ 已绑定且状态正常的智能体', tooMany];
    const { message, duplicate } = await postChMsg(c, channelId, payload, discard, msgs);
    const [attachmentCount, attachmentNames] = [atts.length, atts.map((a) => a.filename)];
    const input = { channelId, mentions, mentionAll, attachmentCount, attachmentNames };
    const dedupeKey = `aud_chmsg_${idSuffix(message.id)}`;
    await auditFull(c, 'channel.message.posted', { target: message.id, input, dedupeKey });
    await pubChMsg(c.log, channelId, message, { seq: message.seq });
    await dispatchMessageWakes(c, message.id);
    return { status: duplicate ? (200 as const) : (201 as const), body: message };
  }),
  markRead: os.markRead.handler(async ({ input: i, context: c }) => {
    const res = await ch.markRead(c.db, sub(c), i.params.id, i.body.seq);
    if (res.kind === 'not_found') fail('NOT_FOUND', E.CHANNEL_MEMBER_MISSING_MESSAGE);
    return { lastReadSeq: res.lastReadSeq };
  }),
  activeRuns: os.activeRuns.handler(async ({ input: { params: p }, context: c }) => {
    const res = await ch.listActiveRuns(c.db, uid(c), p.id);
    if (res.kind === 'not_found') fail('NOT_FOUND', E.CHANNEL_MEMBER_MISSING_MESSAGE);
    const items = res.runs.map((r) => {
      const { id: runId, agentId, status, initiatedBy } = r;
      return { runId, agentId, status, initiatedBy, startedAt: toIso(r.startedAt) };
    });
    return { items };
  }),
  stopRun: os.stopRun.handler(async ({ input: { params: p }, context: c }) => {
    const fb = {
      run_owner: '只有触发该运行的成员或频道管理员可以停止',
      viewer: 'viewer 不能停止运行',
    };
    const nf = { run: E.RUN_NOT_IN_CHANNEL_MESSAGE, channel: E.CHANNEL_MEMBER_MISSING_MESSAGE };
    const { run } = okOrFail(await ch.stopRun(c.db, uid(c), p.id, p.runId), fb, nf);
    if (await cancelChRun(c, p.id, run, true)) await auditRun(c, 'cancelled', run.id);
    return { ok: true };
  }),
  disconnectAgent: os.disconnectAgent.handler(async ({ input: { params: p }, context: c }) => {
    const raw = await ch.disconnectAgent(c.db, uid(c), p.id, p.agentId);
    const nf = { agent: '智能体未加入该频道', channel: E.CHANNEL_MEMBER_MISSING_MESSAGE };
    const { runs } = okOrFail(raw, '仅频道 owner 或 admin 可以断开智能体', nf);
    const err = '智能体已断开，但部分运行未能停止，请重试';
    const st: StrictStop = ['channel.agent.disconnected', p.agentId, { channelId: p.id }, err];
    await stopRuns(c, p.id, runs, 'disconnect', st);
    return undefined;
  }),
  close: os.close.handler(async ({ input: { params: p }, context: c }) => {
    const raw = await ch.closeChannel(c.db, uid(c), p.id);
    const { runs, archivedAt } = okOrFail(raw, '仅频道 owner 可以关闭频道', E.CHANNEL_MEMBER_MISSING_MESSAGE);
    const st: StrictStop = ['channel.closed', p.id, {}, '频道已关闭，但部分运行未能停止，请重试'];
    await stopRuns(c, p.id, runs, 'close', st);
    return { id: p.id, archivedAt: archivedAt.toISOString() };
  }),
  approvals: os.approvals.handler(async ({ input: { params: p }, context: c }) => {
    const res = await ch.listChannelApprovals(c.db, { channelId: p.id, businessId: uid(c) });
    if (res.kind === 'not_found') fail('NOT_FOUND', E.CHANNEL_MEMBER_MISSING_MESSAGE);
    return { items: res.items.map(toApr) };
  }),
  approve: os.approve.handler(({ input: { params: p }, context: c }) => decideApr(c, p, 'approve')),
  deny: os.deny.handler(({ input: { params: p }, context: c }) => decideApr(c, p, 'deny')),
  runDetail: os.runDetail.handler(async ({ input: { params: p }, context: c }) => {
    await memberRun(c, p);
    return toRunDetail(await runConv(c, p.runId));
  }),
  runQuestions: os.runQuestions.handler(async ({ input: { params: p }, context: c }) => {
    await memberRun(c, p);
    return { items: (await repo.runs.listQuestions(c.db, p.runId)).map(S.publicRunQuestion) };
  }),
  respondToRunQuestion: os.respondToRunQuestion.handler(async ({ input: i, context: c }) => {
    const acc = await memberRun(c, i.params);
    if (acc.role === 'viewer' || (acc.role === 'member' && acc.run.initiatedBy !== uid(c)))
      fail('FORBIDDEN', '当前频道角色无权回答该提问');
    return answerRunQuestion(c, i.params.runId, i.params.requestId, i.body);
  }),
  runOutputs: os.runOutputs.handler(async ({ input: i, context: c }) => {
    await memberRun(c, i.params);
    const { conversation: cv } = await runConv(c, i.params.runId);
    return listConvOutputs(c, cv, { ...i.query, runId: i.params.runId });
  }),
  runOutputContent: os.runOutputContent.handler(async ({ input: i, context: c }) => {
    const { file, data } = await readChOutput(c, i.params, i.query.path);
    const prev = O.previewText(data, file.mediaType);
    if (!prev.ok) fail(prev.code, prev.message);
    return S.outputContentSchema.parse({ file, content: prev.content });
  }),
  handoff: os.handoff.handler(async ({ input: i, context: c }) => {
    const [userId, channelId, b] = [uid(c), i.params.id, i.body];
    const detail = await ch.getChannelDetail(c.db, { businessId: userId }, channelId);
    const role = 'kind' in detail ? undefined : detail.members.find((m) => m.businessId === userId)?.role;
    if ('kind' in detail || !role) fail('NOT_FOUND', E.CHANNEL_NOT_FOUND_MESSAGE);
    if (role === 'viewer') fail('FORBIDDEN', VIEWER_HO);
    const payload = { channelId, targetAgentId: b.targetAgentId, sourceRunId: b.sourceRunId, note: b.note ?? null };
    return withIdempotency(c, { scope: 'channels.handoff', actor: userId, payload }, async () => {
      if (detail.channel.archivedAt !== null) fail('CONFLICT', '频道已关闭，不能发起交接');
      if (detail.agentBindings.find((x) => x.agentId === b.targetAgentId)?.status !== 'active')
        fail('NOT_FOUND', '目标智能体不在频道内或已断开');
      const target = await repo.agents.getAgent(c.db, b.targetAgentId);
      if (!target?.enabled) fail('NOT_FOUND', '目标智能体不存在或已停用');
      if (await ch.findActiveChannelRunForAgent(c.db, { channelId, agentId: target.id }))
        fail('CONFLICT', '目标智能体正在运行，请等本轮结束后再交接');
      const src = await repo.runs.getRunDetail(c.db, b.sourceRunId);
      if (!src) fail('NOT_FOUND', SRC_RUN_MISS);
      const sRun = src.run;
      if (sRun.channelId !== null) {
        if (!(await ch.getChannelRunForMember(c.db, userId, sRun.channelId, sRun.id))) fail('NOT_FOUND', SRC_RUN_MISS);
      } else await loadReadableConversation(c, sRun.conversationId);
      if (await repo.chat.isConversationDataDomainRestricted(c.db, sRun.conversationId)) {
        fail('FORBIDDEN', '该会话包含受限数据域查询结果，禁止发起交接');
      }
      if (S.isActiveRunStatus(sRun.status)) fail('CONFLICT', '运行结束后才能交接');
      if (sRun.agentId === target.id) fail('INVALID_INPUT', '不能交接给来源智能体自身');
      const srcAg = await repo.agents.getAgent(c.db, sRun.agentId);
      if (!srcAg) fail('NOT_FOUND', '来源智能体不存在，可能已被删除');
      const trigMsg =
        sRun.channelId && sRun.channelTriggerMessageId
          ? await ch.getMessageForMember(c.db, userId, sRun.channelId, sRun.channelTriggerMessageId)
          : null;
      const firstUser = trigMsg?.body || src.steps.find((s) => s.kind === 'user')?.text || '';
      const outBase = { slug: srcAg.slug, conversationId: sRun.conversationId, runId: sRun.id };
      const outputs = await O.listWorkspaceOutputs(c, { ...outBase, limit: 20 });
      let [bytes, count] = [0, 0];
      const picked = outputs.items.filter((f) => {
        const lim = S.ATTACHMENT_LIMITS;
        const mime = f.size && count < lim.count ? S.attachmentMimeForFilename(f.path) : null;
        if (!mime || f.size > S.attachmentByteLimit(mime) || bytes + f.size > lim.totalBytes) return false;
        bytes += f.size;
        count += 1;
        return true;
      });
      const [messageId, root] = [newId('channelMessage'), c.config.WORKSPACES_DIR];
      const discard = () => discardAtts(c, channelId, messageId, 'channel handoff attachment cleanup failed');
      const written: S.MessageAttachment[] = [];
      try {
        for (const f of picked) {
          let stage: 'read' | 'write' = 'read';
          try {
            const { data } = await O.readWorkspaceOutput(c, { ...outBase, path: f.path });
            stage = 'write';
            const filename = f.path.split('/').at(-1) ?? f.path;
            const inputs = [{ filename, dataBase64: data.toString('base64') }];
            const [att] = await C.writeChannelAttachments({ root, channelId, messageId, inputs });
            if (att) written.push(att);
          } catch (err) {
            const ok =
              E.isAppError(err) && (err.code === 'INVALID_INPUT' || (stage === 'read' && err.code === 'NOT_FOUND'));
            if (!ok) throw err;
            const why = stage === 'read' ? 'handoff output skipped' : 'handoff output attachment skipped';
            c.log.warn({ err, path: f.path }, why);
          }
        }
      } catch (err) {
        await discard();
        throw err;
      }
      const lastAsst = [...src.steps].reverse().find((s) => s.kind === 'assistant')?.text;
      const refs = outputs.items.length
        ? outputs.items.map((f) => `- ${f.path}`).join('\n')
        : '（本次运行没有成果文件）';
      const note = b.note ? `\n\n备注：\n${b.note}` : '';
      const body = clip(
        `【运行交接】来自智能体「${srcAg.name}」的运行 ${sRun.id}。\n\n原任务：\n${clip(firstUser, 500) || '（无记录）'}\n\n最近回复：\n${clip(lastAsst ?? '', 2000) || '（无记录）'}\n\n成果引用：\n${refs}${note}\n\n请「${target.name}」基于以上上下文继续推进。`,
        32_000,
      );
      const attOpt = written.length ? { attachments: written } : {};
      const msgPayload = { id: messageId, body, mentions: [target.id], ...attOpt };
      const m2 = '目标智能体不在频道内或状态异常';
      const msgs: [string, string, string] = [VIEWER_HO, m2, '一次最多唤醒一个目标智能体'];
      const { message, duplicate } = await postChMsg(c, channelId, msgPayload, discard, msgs);
      if (duplicate) fail('CONFLICT', '交接消息重复，请刷新后重试');
      await pubChMsg(c.log, channelId, message, { seq: message.seq });
      await dispatchMessageWakes(c, message.id);
      const info = { channelId, sourceRunId: sRun.id, targetAgentId: target.id };
      await audit(c, 'handoff.created', message.id, { ...info, attachmentCount: written.length });
      return message;
    });
  }),
});
