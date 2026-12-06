import { memoryReviewsContract } from '@agentport/contract/memory-reviews';
import * as C from '@agentport/core';
import { fail, notFound } from '@agentport/core';
import { type Database as Db, idSuffix, repo } from '@agentport/db';
import * as S from '@agentport/shared';

import { authorizeObject, requireUser } from '../../http/access.js';
import { actorOf, type RequestContext as Ctx } from '../../http/context.js';
import { isPgCode } from '../../http/errors.js';
import { routerFor } from '../../http/orpc.js';
import { cursorOption, requireCursorPage } from '../../http/pagination.js';
import { isoDates } from '../../lib/iso.js';
import * as MC from '../memory/changes.js';
import { listMemoryFiles } from '../memory/memory-files.js';
import { enqueueRunJob } from '../runs/enqueue.js';

const os = routerFor(memoryReviewsContract);
const { memory: mem, chat, agents: agR } = repo;
const MAX_B = 256 * 1024;
const ENQ_FAIL = '记忆审核入队失败，请稍后重试';
const CONV_NF = '会话不存在，可能已被删除';
const bad: (m: string) => never = (m) => fail('INVALID_INPUT', m);
const cfl: (m: string) => never = (m) => fail('CONFLICT', m);
const nf: (m: string) => never = (m) => fail('NOT_FOUND', m);
const uid = (c: Ctx) => requireUser(c).businessId;
type PgQ = { limit: number; cursor?: string | undefined };
const pg = (q: PgQ) => ({ limit: q.limit, ...cursorOption(q.cursor) });
type Tgt = S.MemoryReviewTarget;
type Src = S.MemoryReviewSource;
type Req = { modelAgentId: string; target: Tgt; sources: Src[] };

async function msgsIn(db: Db, src: Src) {
  const rows = await chat.listMessages(db, src.conversationId);
  const ms = rows.map((r) => ({ id: r.id, role: r.role, text: chat.messageText(r.content) ?? '' }));
  const win = C.selectReviewWindow(ms, src);
  if (win.kind === 'missing') bad(C.reviewAnchorMissingMessage(win.anchor));
  if (win.from > win.through) bad('审核起止消息顺序颠倒');
  return win.messages;
}
async function toReviews(db: Db, rows: repo.memory.MemoryReviewDetail[]): Promise<S.MemoryReview[]> {
  if (rows.length === 0) return [];
  const allSources = rows.flatMap((d) => d.sources);
  const [titles, counts] = await Promise.all([
    chat.getConversationTitles(
      db,
      allSources.map((s) => s.conversationId),
    ),
    chat.countReviewWindowMessages(db, allSources),
  ]);
  let offset = 0;
  return rows.map((d) => {
    const sources = d.sources.map((s) => ({
      conversationId: s.conversationId,
      title: titles.get(s.conversationId) ?? '',
      messageCount: counts[offset++] ?? 0,
    }));
    const [proposal, appliedChangeId] = [d.proposal ?? null, d.appliedChangeId ?? null];
    const [costUsd, error] = [d.costUsd ?? null, d.error ?? null];
    return isoDates(d, { sources, proposal, appliedChangeId, costUsd, error });
  });
}
const readRev = async (db: Db, u: string, id: string) => {
  const detail = (await mem.findReviewForUser(db, u, id)) ?? nf(S.MEMORY_REVIEW_NOT_FOUND_MESSAGE);
  const [review] = await toReviews(db, [detail]);
  if (!review) nf(S.MEMORY_REVIEW_NOT_FOUND_MESSAGE);
  return review;
};
async function ownRev(db: Db, u: string, runId: string) {
  const r = await mem.findReview(db, runId);
  if (!r || r.businessId !== u) nf(S.MEMORY_REVIEW_NOT_FOUND_MESSAGE);
  return r;
}
async function authzTgt(c: Ctx, t: Tgt, pPerm: 'personal_memory.review' | 'personal_memory.write') {
  if (t.kind === 'personal') {
    const id = uid(c);
    const res = { objectId: id, createdBy: id, privateContent: true };
    return authorizeObject(c, pPerm, res, S.MEMORY_REVIEW_NOT_FOUND_MESSAGE);
  }
  const ps =
    t.kind === 'agent_memory'
      ? (['agents.memory.read', 'agents.memory.write'] as const)
      : (['agents.rules.read', 'agents.rules.write'] as const);
  const res = { objectId: t.agentId, agentId: t.agentId };
  for (const p of ps) await authorizeObject(c, p, res, C.AGENT_SELECTION_MISSING_MESSAGE);
}
async function authzIn(c: Ctx, scope: 'own' | undefined, sources: Src[], t: Tgt) {
  const u = uid(c);
  const out: Array<{ source: Src; conversation: repo.chat.Conversation }> = [];
  for (const source of sources) {
    const conv = (await chat.getConversation(c.db, source.conversationId)) ?? notFound('conversation');
    if (scope === 'own' && conv.createdBy !== u) nf(CONV_NF);
    const res = { objectId: conv.id, createdBy: conv.createdBy, privateContent: true };
    await authorizeObject(c, 'conversations.read', res, CONV_NF);
    out.push({ source, conversation: conv });
  }
  await authzTgt(c, t, 'personal_memory.review');
  return out;
}
async function validProposal(db: Db, rev: { proposal: unknown; sources: Src[] }) {
  const p = S.memoryReviewProposalSchema.safeParse(rev.proposal);
  if (!p.success) bad('记忆提案格式非法，无法采纳');
  if (p.data.proposedContent === null) return p.data;
  const msgs = new Map<string, { id: string; role: string; text: string }>();
  for (const s of rev.sources) {
    try {
      for (const m of await msgsIn(db, s)) msgs.set(m.id, m);
    } catch (e) {
      if (!C.isAppError(e)) throw e;
    }
  }
  let hasUser = false;
  for (const ev of p.data.evidence) {
    const m = msgs.get(ev.messageId);
    if (!m) bad('记忆提案引用了来源窗口之外的消息，无法采纳');
    if (!m.text.includes(ev.quote)) bad('记忆提案的引用不是消息原文的连续片段，无法采纳');
    if (ev.kind === 'assistant_suggestion') {
      if (m.role !== 'assistant') bad('助手建议必须引用助手消息，无法采纳');
    } else {
      if (m.role !== 'user') bad('用户事实与已确认决定必须引用用户消息，无法采纳');
      hasUser = true;
    }
  }
  if (!hasUser) bad('记忆提案没有用户事实或已确认决定作为依据，无法采纳');
  return p.data;
}
const enqRev = (c: Ctx, r: { id: string; agentId: string; conversationId: string }) => {
  const deps = { db: c.db, log: c.log, requestId: c.requestId };
  const job = {
    runId: r.id,
    agentId: r.agentId,
    conversationId: r.conversationId,
    prompt: '记忆审核',
  };
  const onE = (e: unknown) => {
    if (C.isAppError(e)) throw e;
    fail('SERVICE_UNAVAILABLE', ENQ_FAIL, { cause: e });
  };
  return enqueueRunJob(deps, job).catch(onE);
};
const auditNew = (c: Ctx, target: string, b: Req) => {
  const input = { modelAgentId: b.modelAgentId, target: b.target, sourceCount: b.sources.length };
  const a1 = { actor: actorOf(c), action: 'review.created', target, input, status: 'ok' as const };
  const dedupeKey = `aud_memrev_${idSuffix(target)}`;
  return repo.audit.writeAudit(c.db, c.log, { ...a1, requestId: c.requestId, dedupeKey });
};
type RevRow = repo.memory.MemoryReviewRow;
async function replayRev(c: Ctx, rev: RevRow, hash: string, b: Req, scope?: 'own') {
  if (rev.requestHash !== hash) cfl('幂等键已用于不同的审核请求');
  c.responseHeaders.set('idempotency-replayed', 'true');
  await auditNew(c, rev.runId, b);
  if (rev.decision !== 'pending') return { runId: rev.runId };
  const run = (await chat.getRun(c.db, rev.runId)) ?? fail('SERVICE_UNAVAILABLE', ENQ_FAIL);
  if (run.status === 'queued' || repo.runs.isNeverStartedFailure(run)) {
    await authzIn(c, scope, b.sources, b.target);
    if (run.status === 'queued' || (await chat.requeueInfraFailedRun(c.db, run.id))) await enqRev(c, run);
    else {
      const lat = await chat.getRun(c.db, run.id);
      if (!lat || repo.runs.isNeverStartedFailure(lat)) fail('SERVICE_UNAVAILABLE', ENQ_FAIL);
      if (lat.status === 'queued') await enqRev(c, lat);
    }
  }
  return { runId: rev.runId };
}

export const memoryReviewsRouter = os.router({
  create: os.create.handler(async ({ input: i, context: c }) => {
    const { body: b, headers: h, query: q } = i;
    const [u, key, hash] = [uid(c), h['idempotency-key'], C.sha256Hex(C.canonicalJson(b))];
    const { target: t, modelAgentId: maid } = b;
    if (q.scope === 'own') {
      for (const s of b.sources) {
        const conv = await chat.getConversation(c.db, s.conversationId);
        if (!conv || conv.createdBy !== u) nf(CONV_NF);
      }
    }
    const ex = await mem.findReviewByRequest(c.db, u, key);
    if (ex) return replayRev(c, ex, hash, b, q.scope);
    const ag = (await agR.getAgent(c.db, maid)) ?? notFound('agent');
    if (!ag.enabled) fail('AGENT_DISABLED', '该智能体已停用，无法执行记忆审核');
    const pv = ag.publishedVersion;
    const ver = pv === null ? null : await agR.getAgentVersion(c.db, maid, pv);
    const bgt = { agentId: maid, initiatedBy: u, definition: ver?.definition ?? null };
    await c.db.transaction((tx) => repo.governance.assertRunBudget(tx, bgt));
    await authorizeObject(c, 'agents.use', { agentId: maid }, C.AGENT_SELECTION_MISSING_MESSAGE);
    const authed = await authzIn(c, q.scope, b.sources, t);
    const root = c.config.WORKSPACES_DIR;
    if (t.kind === 'agent_memory') {
      const pol = (await agR.getAgentMemoryPolicy(c.db, t.agentId)) ?? S.DEFAULT_MEMORY_POLICY;
      if (!pol.enabled) cfl('该专家的记忆已停用，暂不接受新的记忆提案');
      if (t.name !== S.INDEX_FILE_NAME) {
        const slug = (await agR.findAgentSlug(c.db, t.agentId)) ?? notFound('agent');
        if (!(await listMemoryFiles(root, slug)).files.some((f) => f.name === t.name))
          await MC.assertTopicCapacity(c.db, root, slug, t.agentId);
      }
    }
    const loaded = [];
    for (const { source, conversation: conv } of authed) {
      if (t.kind !== 'personal' && conv.agentId !== t.agentId) bad('所选会话不属于目标专家，无法用于该专家的记忆审核');
      loaded.push({ source, messages: await msgsIn(c.db, source) });
    }
    const snap = loaded.flatMap((l) => l.messages);
    if (snap.length === 0) bad('所选会话没有可审核的用户或助手文本消息');
    const before = MC.memorySnapshot(await MC.readMemoryTarget(c.db, root, t, u), t);
    const bl = (s: string) => Buffer.byteLength(s, 'utf8');
    const bytes = snap.reduce((s, m) => s + bl(m.text), 0) + bl(before.content ?? '') + bl(before.index?.content ?? '');
    if (bytes > MAX_B) fail('PAYLOAD_TOO_LARGE', `审核快照与目标内容合计不能超过 ${MAX_B / 1024} KiB`);
    const sources: Src[] = loaded.map(({ source: s, messages: ms }) => {
      const [first, last] = [ms[0], ms.at(-1)];
      return first && last
        ? { conversationId: s.conversationId, fromMessageId: first.id, throughMessageId: last.id }
        : s;
    });
    const r1 = { businessId: u, modelAgentId: maid, requestKey: key, requestHash: hash, target: t };
    const r2 = { ...r1, sources, instruction: b.instruction, before, agentVersion: pv };
    let rev: Awaited<ReturnType<typeof mem.createReviewWithRun>>;
    try {
      rev = await mem.createReviewWithRun(c.db, r2);
    } catch (e) {
      if (!isPgCode(e, '23505')) throw e;
      const raced = await mem.findReviewByRequest(c.db, u, key);
      if (!raced) throw e;
      return replayRev(c, raced, hash, b, q.scope);
    }
    const first = sources[0];
    if (!first) fail('INTERNAL_ERROR', 'memory review needs at least one source');
    await enqRev(c, { id: rev.runId, agentId: maid, conversationId: first.conversationId });
    await auditNew(c, rev.runId, b);
    return { runId: rev.runId };
  }),
  list: os.list.handler(async ({ input: { query: q }, context: c }) => {
    const f1 = q.conversationId !== undefined ? { conversationId: q.conversationId } : {};
    const f2 = q.agentId !== undefined ? { agentId: q.agentId } : {};
    const page = requireCursorPage(await mem.listReviewsForUser(c.db, uid(c), { ...pg(q), ...f1, ...f2 }));
    const items = await toReviews(c.db, page.items);
    return { items, nextCursor: page.nextCursor };
  }),
  detail: os.detail.handler(({ input: i, context: c }) => readRev(c.db, uid(c), i.params.runId)),
  apply: os.apply.handler(async ({ input: i, context: c }) => {
    const init = await ownRev(c.db, uid(c), i.params.runId);
    const pt = S.memoryReviewTargetSchema.safeParse(init.target);
    if (!pt.success) bad('记忆审核目标非法，无法采纳');
    const t = pt.data;
    await authzTgt(c, t, 'personal_memory.write');
    const root = c.config.WORKSPACES_DIR;
    return MC.withMemoryTargetLock(c.client, t, init.businessId, async () => {
      const rev = (await mem.findReview(c.db, i.params.runId)) ?? nf(S.MEMORY_REVIEW_NOT_FOUND_MESSAGE);
      if (rev.decision === 'applied') {
        const ex = rev.appliedChangeId ? await mem.findChange(c.db, rev.appliedChangeId) : null;
        if (!ex) cfl('该审核已采纳，但变更记录不存在');
        await MC.discardReviewWriteJournal(c.db, root, rev, c.log);
        return mem.toMemoryChange(ex);
      }
      if (rev.decision === 'rejected') cfl(S.MEMORY_REVIEW_REJECTED_MESSAGE);
      if ((await chat.getRun(c.db, rev.runId))?.status !== 'succeeded') cfl('审核尚未成功完成，暂时不能采纳');
      const before = S.memoryContentSnapshotSchema.safeParse(rev.before);
      if (!before.success) bad('记忆审核基线非法，无法采纳');
      const prop = await validProposal(c.db, rev);
      if (!S.memoryReviewHasChanges(t, before.data, prop)) cfl('该审核没有需要写入的内容');
      const after = S.memoryReviewAfter(t, before.data, prop.proposedContent);
      if (after.content !== null && Buffer.byteLength(after.content, 'utf8') > S.MEMORY_FILE_MAX_BYTES)
        fail('PAYLOAD_TOO_LARGE', S.MEMORY_FILE_TOO_LARGE_MESSAGE);
      const tName = t.kind === 'agent_memory' ? t.name : '';
      const pairs = [
        [tName, after.content],
        [S.INDEX_FILE_NAME, after.index?.content ?? null],
      ] as const;
      for (const [n, txt] of pairs) {
        const err = txt === null ? null : S.validateMemoryContent(n, txt);
        if (err) bad(err);
      }
      const w1 = { workspacesDir: root, businessId: rev.businessId, target: t };
      const w2 = { ...w1, before: before.data, after, sourceReviewRunId: rev.runId, logger: c.log };
      const ch = await MC.writeMemoryTargetLocked(c.db, w2);
      if (!ch) fail('INTERNAL_ERROR', 'memory apply produced no change');
      return mem.toMemoryChange(ch);
    });
  }),
  decide: os.decide.handler(async ({ input: i, context: c }) => {
    const u = uid(c);
    const init = await ownRev(c.db, u, i.params.runId);
    const pt = S.memoryReviewTargetSchema.safeParse(init.target);
    if (pt.success) await authzTgt(c, pt.data, 'personal_memory.review');
    const reject = async () => {
      if (init.decision === 'pending' && pt.success)
        await MC.assertNoPendingReviewWrite(c.db, c.config.WORKSPACES_DIR, {
          runId: init.runId,
          target: pt.data,
        });
      const res = await mem.rejectReviewIfRunNotActive(c.db, init.runId);
      if (res === 'missing') nf(S.MEMORY_REVIEW_NOT_FOUND_MESSAGE);
      if (res === 'applied') cfl('已采纳的审核不能改为拒绝');
      if (res === 'run_active') cfl('审核尚未完成，暂时不能拒绝，请稍候');
      return readRev(c.db, u, i.params.runId);
    };
    return pt.success ? MC.withMemoryTargetLock(c.client, pt.data, init.businessId, reject) : reject();
  }),
});
