import { memoryContract } from '@agentport/contract/memory';
import { memoryReviewsContract } from '@agentport/contract/memory-reviews';
import * as C from '@agentport/core';
import { AGENT_SELECTION_MISSING_MESSAGE, fail, notFound } from '@agentport/core';
import { type Database as Db, idSuffix, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { asc, eq } from 'drizzle-orm';

import { authorizeObject, requireUser } from '../../http/access.js';
import { domainAudit } from '../../http/audit.js';
import { actorOf, type RequestContext as Ctx } from '../../http/context.js';
import { isPgCode } from '../../http/errors.js';
import { routerFor } from '../../http/orpc.js';
import { cursorOption, mapPage, requireCursorPage } from '../../http/pagination.js';
import { enqueueRunJob } from '../runs/enqueue.js';
import * as MC from './changes.js';
import { countMemoryTopics, listMemoryFiles, readMemoryFile } from './memory-files.js';

const [os, ros, audit] = [routerFor(memoryContract), routerFor(memoryReviewsContract), domainAudit('agent.memory')];
const { memory: mem, agents: agR, chat } = repo;
const [IDX, L_NEAR, B_NEAR, UNACC_MS, MAX_B] = [
  S.INDEX_FILE_NAME,
  Math.ceil(S.AGENT_MEMORY_MAX_LINES * 0.9),
  22 * 1024,
  60_000,
  256 * 1024,
];
const [ENQ_FAIL, CONV_NF] = ['记忆审核入队失败，请稍后重试', '会话不存在，可能已被删除'];
const bad: (m: string) => never = (m) => fail('INVALID_INPUT', m);
const cfl: (m: string) => never = (m) => fail('CONFLICT', m);
const nf: (m: string) => never = (m) => fail('NOT_FOUND', m);
const uid = (c: Ctx) => requireUser(c).businessId;
const utf8 = (s: string | null) => (s === null ? 0 : Buffer.byteLength(s, 'utf8'));
const named = (ns: string[]) => (ns.length > 3 ? `${ns.slice(0, 3).join('、')} 等 ${ns.length} 个` : ns.join('、'));
const reqSlug = async (db: Db, id: string) => (await agR.findAgentSlug(db, id)) ?? notFound('agent');
const pg = (q: { limit: number; cursor?: string | undefined }) => ({ limit: q.limit, ...cursorOption(q.cursor) });
const authz = (c: Ctx, agentId: string, perm: `agents.${'memory' | 'rules'}.${'read' | 'write'}`) =>
  authorizeObject(c, perm, { agentId }, AGENT_SELECTION_MISSING_MESSAGE);
type H = S.MemoryHealth;
type Tgt = S.MemoryReviewTarget;
type Src = S.MemoryReviewSource;
type Req = { modelAgentId: string; target: Tgt; sources: Src[] };

async function listVers(
  c: Ctx,
  agentId: string,
  f: { kind: 'agent_memory'; name: string; includeIndexChanges: boolean } | { kind: 'agent_rule'; slug: string },
  q: { limit: number; cursor?: string | undefined },
) {
  await authz(c, agentId, f.kind === 'agent_memory' ? 'agents.memory.read' : 'agents.rules.read');
  await reqSlug(c.db, agentId);
  return mapPage(await mem.listFilteredChangesPage(c.db, { agentId, ...f, ...pg(q) }), mem.toMemoryChange);
}
async function loadState(c: Ctx, aid: string) {
  await authz(c, aid, 'agents.memory.read');
  const [slug, root, ar] = [await reqSlug(c.db, aid), c.config.WORKSPACES_DIR, schema.agentRules];
  const cols = { slug: ar.slug, content: ar.content, globs: ar.globs };
  const [pol, { files }, personal, rules] = await Promise.all([
    agR.getAgentMemoryPolicy(c.db, aid),
    listMemoryFiles(root, slug),
    MC.readPersonalMemory(c.db, uid(c)),
    c.db.select(cols).from(ar).where(eq(ar.agentId, aid)).orderBy(asc(ar.slug)),
  ]);
  const ic = files.some((f) => f.name === IDX) ? ((await readMemoryFile(root, slug, IDX))?.content ?? null) : null;
  const [topics, pc] = [files.filter((f) => f.name !== IDX), Array.from(personal.content).length];
  return { policy: pol ?? S.DEFAULT_MEMORY_POLICY, files, topics, ic, pc, rules };
}
function buildHealth(
  pol: S.AgentMemoryOverview['policy'],
  idx: { present: boolean; lines: number; bytes: number },
  tp: { count: number; unlinked: string[]; stale: string[] },
  pc: number,
  unacc: number,
): H[] {
  const mk = (code: H['code'], level: H['level'], title: string, detail: string): H => ({ code, level, title, detail });
  const offMsg = '该专家主会话运行时不挂载、不加载主会话记忆；子智能体记忆不受此开关约束。';
  if (!pol.enabled) return [mk('policy_disabled', 'ok', '专家记忆已停用', offMsg)];
  const out: H[] = [];
  const add = (c: H['code'], l: H['level'], t: string, d: string) => out.push(mk(c, l, t, d));
  if (!idx.present) add('index_missing', 'warn', '缺少记忆索引', '还没有 MEMORY.md，主题不会随运行自动加载。');
  const cap = (v: number, n: number, m: number, k: 'lines' | 'bytes', lb: string, u: string) => {
    if (v < n) return null;
    const full = v >= m;
    const detail = `MEMORY.md 共 ${v} ${u}，${full ? '' : '接近'}上限 ${m} ${u}。`;
    return mk(
      `index_${k}_${full ? 'full' : 'near'}`,
      full ? 'danger' : 'warn',
      `记忆索引${full ? '超过' : '接近'}${lb}上限`,
      detail,
    );
  };
  const lh = cap(idx.lines, L_NEAR, S.AGENT_MEMORY_MAX_LINES, 'lines', '行数', '行');
  const bh = cap(idx.bytes, B_NEAR, S.AGENT_MEMORY_MAX_BYTES, 'bytes', '大小', '字节');
  const sh = lh && bh ? (bh.level === 'danger' && lh.level !== 'danger' ? bh : lh) : (lh ?? bh);
  if (sh) out.push(sh);
  if (tp.unlinked.length) add('topics_unlinked', 'danger', '主题没有进入索引', `索引未链接：${named(tp.unlinked)}`);
  if (tp.stale.length)
    add('topics_stale', 'warn', '主题长期未更新', `超过 ${S.MEMORY_TOPIC_STALE_DAYS} 天未更新：${named(tp.stale)}`);
  const td = `现有 ${tp.count} 个主题，上限 ${pol.topicLimit} 个。`;
  if (tp.count > pol.topicLimit) add('topics_over_limit', 'danger', '主题数量超过上限', td);
  else if (tp.count >= Math.ceil(pol.topicLimit * 0.9)) add('topics_over_limit', 'warn', '主题数量接近上限', td);
  const pm = S.PERSONAL_MEMORY_MAX_CHARS;
  if (pc >= Math.ceil(pm * 0.9))
    add('personal_near_limit', 'warn', '个人记忆接近上限', `当前用户个人记忆 ${pc} 个字符，上限 ${pm} 个字符。`);
  if (unacc > 0)
    add(
      'unaccounted_changes',
      'warn',
      '存在未记账的记忆改动',
      `有 ${unacc} 个记忆文件的更新时间晚于最近一次平台写入，可能由模型直接写入。`,
    );
  return out.length ? out : [mk('healthy', 'ok', '记忆状态正常', '索引、主题、规则与账本都没有需要处理的问题。')];
}

export const memoryRouter = os.router({
  readPersonal: os.readPersonal.handler(({ context: c }) => MC.readPersonalMemory(c.db, uid(c))),
  writePersonal: os.writePersonal.handler(
    async ({ input: { body: b }, context: c }) =>
      (await MC.writePersonalMemory(c, uid(c), b.content, b.expectedRevision)) ?? cfl(S.PERSONAL_MEMORY_STALE_MESSAGE),
  ),
  personalVersions: os.personalVersions.handler(async ({ input: i, context: c }) =>
    mapPage(await mem.listPersonalChanges(c.db, uid(c), pg(i.query)), mem.toMemoryChange),
  ),
  agentFileVersions: os.agentFileVersions.handler(
    ({
      input: {
        params: { id },
        query,
      },
      context: c,
    }) => listVers(c, id, { kind: 'agent_memory', name: query.name, includeIndexChanges: query.name === IDX }, query),
  ),
  agentRuleVersions: os.agentRuleVersions.handler(({ input: i, context: c }) =>
    listVers(c, i.params.id, { kind: 'agent_rule', slug: i.params.slug }, i.query),
  ),
  agentMemoryOverview: os.agentMemoryOverview.handler(async ({ input: i, context: c }) => {
    const id = i.params.id;
    const st = await loadState(c, id);
    const { ic, policy } = st;
    const [accAt, recent, changesTotal] = await Promise.all([
      mem.latestChangeCreatedAtByTarget(c.db, id, 'agent_memory'),
      mem.listFilteredChanges(c.db, { agentId: id, kind: 'agent_memory', limit: 5 }),
      mem.countFilteredChanges(c.db, { agentId: id, kind: 'agent_memory' }),
    ]);
    const staleAt = Date.now() - S.MEMORY_TOPIC_STALE_DAYS * 86_400_000;
    const { AGENT_MEMORY_MAX_LINES: maxLines, AGENT_MEMORY_MAX_BYTES: maxBytes } = S;
    const lines = ic === null ? 0 : S.countMemoryLines(ic);
    const index = { present: ic !== null, lines, bytes: utf8(ic), maxLines, maxBytes };
    const unlinked = ic === null ? [] : st.topics.filter((t) => !S.memoryIndexLinksFile(ic, t.name)).map((t) => t.name);
    const stale = st.topics.filter((t) => t.updatedAt !== null && Date.parse(t.updatedAt) < staleAt).map((t) => t.name);
    const topics = { count: st.topics.length, bytes: st.topics.reduce((s, t) => s + t.size, 0), unlinked, stale };
    const isUnacc = (f: S.MemoryFile) => {
      const at = accAt.get(f.name)?.getTime();
      return at === undefined || (f.updatedAt === null ? 0 : Date.parse(f.updatedAt)) - at > UNACC_MS;
    };
    const names = st.files.filter(isUnacc).map((f) => f.name);
    const recentChanges = recent.map((r) => {
      const l =
        (r.after.content ?? '')
          .split('\n')
          .find((x) => x.trim() !== '')
          ?.trim() ?? '';
      const name = r.target.kind === 'agent_memory' ? r.target.name : '';
      return {
        name,
        createdAt: r.createdAt,
        summary: Array.from(l.replace(/^#{1,6}\s*/, ''))
          .slice(0, 120)
          .join(''),
      };
    });
    const rules = { count: st.rules.length, bytes: st.rules.reduce((s, r) => s + utf8(r.content), 0) };
    const personal = { chars: st.pc, maxChars: S.PERSONAL_MEMORY_MAX_CHARS };
    const unaccounted = { count: names.length, names };
    const health = buildHealth(policy, index, topics, st.pc, names.length);
    return { policy, index, topics, rules, personal, unaccounted, health, recentChanges, changesTotal };
  }),
  agentMemoryAssembly: os.agentMemoryAssembly.handler(async ({ input: i, context: c }) => {
    const { policy: pol, topics, ic, pc, rules } = await loadState(c, i.params.id);
    const pSkip = !pol.injectPersonalMemory ? '策略未注入个人记忆' : !pc ? '当前用户还没有个人记忆' : null;
    const iSkip = !pol.enabled ? '专家记忆已停用' : ic === null ? '还没有 MEMORY.md 索引' : null;
    const [rSkip, tSkip] = [
      pol.injectRules ? null : '该专家运行时不渲染项目规则',
      !pol.enabled ? '专家记忆已停用' : null,
    ];
    type B = S.AgentMemoryAssembly['blocks'][number];
    const mkB = (
      kind: B['kind'],
      name: string,
      path: string,
      chars: number,
      reason: string | null,
      o?: { lines?: number | null; globs?: string | null; active?: B['trigger'] },
    ): B => ({
      kind,
      name,
      path,
      chars,
      reason,
      lines: o?.lines ?? null,
      globs: o?.globs ?? null,
      trigger: reason === null ? (o?.active ?? 'every-run') : 'skipped',
    });
    const [dir, rDir, pFn] = [
      S.MEMORY_CONTAINER_DIR,
      `${S.WORKSPACE_CONTAINER_DIR}/.claude/rules`,
      S.PERSONAL_MEMORY_FILENAME,
    ];
    const blocks: B[] = [
      mkB('personal', pFn, `${S.USER_CONTAINER_DIR}/${pFn}`, pc, pSkip),
      mkB('index', IDX, `${dir}/${IDX}`, utf8(ic), iSkip, { lines: ic === null ? null : S.countMemoryLines(ic) }),
      ...rules.map((r) =>
        mkB('rule', r.slug, `${rDir}/${r.slug}.md`, utf8(r.content), rSkip, {
          lines: S.countMemoryLines(r.content),
          globs: r.globs,
        }),
      ),
      ...topics.map((t) => mkB('topic', t.name, `${dir}/${t.name}`, t.size, tSkip, { active: 'on-demand' })),
    ];
    const live = blocks.filter((b) => b.trigger !== 'skipped');
    const sum = (k: B['kind']) => live.filter((b) => b.kind === k).reduce((s, b) => s + b.chars, 0);
    return {
      blocks,
      totals: {
        personalChars: sum('personal'),
        indexBytes: sum('index'),
        rulesBytes: sum('rule'),
        topicBytes: sum('topic'),
      },
      notes: ['频道与服务主体由运行期固定不注入个人记忆。'],
    };
  }),
  updateAgentMemoryPolicy: os.updateAgentMemoryPolicy.handler(async ({ input: i, context: c }) => {
    const [{ id }, { policy }] = [i.params, i.body];
    await authz(c, id, 'agents.memory.write');
    const cur = (await agR.getAgentMemoryPolicy(c.db, id)) ?? nf(AGENT_SELECTION_MISSING_MESSAGE);
    const topics = await countMemoryTopics(c.config.WORKSPACES_DIR, await reqSlug(c.db, id));
    if (policy.topicLimit < topics) cfl(`现有 ${topics} 个主题超过上限 ${policy.topicLimit}，请先合并或删除`);
    const ok = await agR.retryOnVersionConflict(() =>
      c.db.transaction(async (tx) => {
        if (!(await agR.updateAgentMemoryPolicy(tx, id, policy))) return false;
        await agR.recordDraftVersionTx(tx, id, null);
        return true;
      }),
    );
    if (!ok) nf(AGENT_SELECTION_MISSING_MESSAGE);
    await audit(c, 'policy.updated', id, { agentId: id, before: cur, after: policy });
    return { policy };
  }),
  rollback: os.rollback.handler(async ({ input: i, context: c }) => {
    const mc = schema.memoryChanges;
    const [ch] = await c.db.select().from(mc).where(eq(mc.id, i.params.id)).limit(1);
    if (!ch) nf(S.MEMORY_VERSION_NOT_FOUND_MESSAGE);
    const t = S.memoryReviewTargetSchema.safeParse(ch.target);
    if (!t.success) bad('记忆版本的目标非法，无法回滚');
    if (t.data.kind === 'personal') {
      if (ch.businessId !== uid(c)) nf(S.MEMORY_VERSION_NOT_FOUND_MESSAGE);
      const res = { objectId: ch.id, createdBy: ch.businessId, privateContent: true };
      await authorizeObject(c, 'personal_memory.write', res, S.MEMORY_VERSION_NOT_FOUND_MESSAGE);
    } else
      await authz(c, t.data.agentId, t.data.kind === 'agent_memory' ? 'agents.memory.write' : 'agents.rules.write');
    const rev = (await MC.writeMemoryTarget(c, ch, t.data)) ?? cfl(S.MEMORY_ROLLBACK_STALE_MESSAGE);
    return mem.toMemoryChange(rev);
  }),
});

async function msgsIn(db: Db, src: Src) {
  const rows = await chat.listMessages(db, src.conversationId);
  const ms = rows.map((r) => ({ id: r.id, role: r.role, text: chat.messageText(r.content) ?? '' }));
  const win = C.selectReviewWindow(ms, src);
  if (win.kind === 'missing') bad(C.reviewAnchorMissingMessage(win.anchor));
  if (win.from > win.through) bad('审核起止消息顺序颠倒');
  return win.messages;
}
async function toReviews(db: Db, rows: repo.memory.MemoryReviewDetail[]) {
  if (!rows.length) return [];
  const allS = rows.flatMap((d) => d.sources);
  const [metaMap, counts] = await Promise.all([
    chat.getConversationReviewMeta(
      db,
      allS.map((s) => s.conversationId),
    ),
    chat.countReviewWindowMessages(db, allS),
  ]);
  let offset = 0;
  return rows.map((d) => {
    const sources = d.sources.map((s) => {
      const meta = metaMap.get(s.conversationId);
      return {
        conversationId: s.conversationId,
        title: meta?.title ?? '',
        messageCount: counts[offset++] ?? 0,
        agentId: meta?.agentId ?? null,
      };
    });
    const [proposal, appliedChangeId] = [d.proposal ?? null, d.appliedChangeId ?? null];
    return { ...d, sources, proposal, appliedChangeId, costUsd: d.costUsd ?? null, error: d.error ?? null };
  });
}
const readRev = async (db: Db, u: string, id: string) => {
  const detail = (await mem.findReviewForUser(db, u, id)) ?? nf(S.MEMORY_REVIEW_NOT_FOUND_MESSAGE);
  return (await toReviews(db, [detail]))[0] ?? nf(S.MEMORY_REVIEW_NOT_FOUND_MESSAGE);
};
async function ownRev(db: Db, u: string, runId: string) {
  const r = await mem.findReview(db, runId);
  return r && r.businessId === u ? r : nf(S.MEMORY_REVIEW_NOT_FOUND_MESSAGE);
}
async function authzTgt(c: Ctx, t: Tgt, pPerm: 'personal_memory.review' | 'personal_memory.write') {
  if (t.kind === 'personal') {
    const id = uid(c);
    return authorizeObject(
      c,
      pPerm,
      { objectId: id, createdBy: id, privateContent: true },
      S.MEMORY_REVIEW_NOT_FOUND_MESSAGE,
    );
  }
  const ps =
    t.kind === 'agent_memory'
      ? (['agents.memory.read', 'agents.memory.write'] as const)
      : (['agents.rules.read', 'agents.rules.write'] as const);
  for (const p of ps)
    await authorizeObject(c, p, { objectId: t.agentId, agentId: t.agentId }, AGENT_SELECTION_MISSING_MESSAGE);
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
  const job = { runId: r.id, agentId: r.agentId, conversationId: r.conversationId, prompt: '记忆审核' };
  return enqueueRunJob({ db: c.db, log: c.log, requestId: c.requestId }, job).catch((e: unknown) => {
    if (C.isAppError(e)) throw e;
    fail('SERVICE_UNAVAILABLE', ENQ_FAIL, { cause: e });
  });
};
const auditNew = (c: Ctx, target: string, b: Req) => {
  const input = { modelAgentId: b.modelAgentId, target: b.target, sourceCount: b.sources.length };
  const a1 = { actor: actorOf(c), action: 'review.created', target, input, status: 'ok' as const };
  return repo.audit.writeAudit(c.db, c.log, {
    ...a1,
    requestId: c.requestId,
    dedupeKey: `aud_memrev_${idSuffix(target)}`,
  });
};
async function replayRev(c: Ctx, rev: repo.memory.MemoryReviewRow, hash: string, b: Req, scope?: 'own') {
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

function isAllowedReviewSourceAgent(
  convAgentId: string,
  targetAgent: { id: string; parentId: string | null },
): boolean {
  return convAgentId === targetAgent.id || (targetAgent.parentId !== null && convAgentId === targetAgent.parentId);
}

export const memoryReviewsRouter = ros.router({
  create: ros.create.handler(async ({ input: { body: b, headers: h, query: q }, context: c }) => {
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
    await authorizeObject(c, 'agents.use', { agentId: maid }, AGENT_SELECTION_MISSING_MESSAGE);
    const authed = await authzIn(c, q.scope, b.sources, t);
    const ag = (await agR.getAgent(c.db, maid)) ?? notFound('agent');
    if (!ag.enabled) fail('AGENT_DISABLED', '该智能体已停用，无法执行记忆审核');
    const ver = ag.publishedVersion === null ? null : await agR.getAgentVersion(c.db, maid, ag.publishedVersion);
    const bgt = { agentId: maid, initiatedBy: u, definition: ver?.definition ?? null };
    const root = c.config.WORKSPACES_DIR;
    const targetAgent = t.kind === 'personal' ? null : ((await agR.getAgent(c.db, t.agentId)) ?? notFound('agent'));
    if (targetAgent && t.kind === 'agent_memory') {
      const pol = S.resolveMemoryPolicy(targetAgent.memoryPolicy);
      if (!pol.enabled) cfl('该专家的记忆已停用，暂不接受新的记忆提案');
      if (t.name !== IDX && !(await listMemoryFiles(root, targetAgent.slug)).files.some((f) => f.name === t.name))
        await MC.assertTopicCapacity(c.db, root, targetAgent.slug, t.agentId);
    }
    const loaded = [];
    for (const { source, conversation: conv } of authed) {
      if (targetAgent && !isAllowedReviewSourceAgent(conv.agentId, targetAgent)) {
        bad('所选会话不属于目标专家或其父专家，无法用于该专家的记忆审核');
      }
      loaded.push({ source, messages: await msgsIn(c.db, source) });
    }
    const snap = loaded.flatMap((l) => l.messages);
    if (!snap.length) bad('所选会话没有可审核的用户或助手文本消息');
    const before = MC.memorySnapshot(await MC.readMemoryTarget(c.db, root, t, u), t);
    const bytes =
      snap.reduce((s, m) => s + utf8(m.text), 0) + utf8(before.content) + utf8(before.index?.content ?? null);
    if (bytes > MAX_B) fail('PAYLOAD_TOO_LARGE', `审核快照与目标内容合计不能超过 ${MAX_B / 1024} KiB`);
    const sources: Src[] = loaded.map(({ source: s, messages: ms }) => {
      const [first, last] = [ms[0], ms.at(-1)];
      return first && last
        ? { conversationId: s.conversationId, fromMessageId: first.id, throughMessageId: last.id }
        : s;
    });
    const r1 = { businessId: u, modelAgentId: maid, requestKey: key, requestHash: hash, target: t };
    const r2 = { ...r1, sources, instruction: b.instruction, before, agentVersion: ag.publishedVersion };
    let rev: Awaited<ReturnType<typeof mem.createReviewWithRun>>;
    try {
      rev = await c.db.transaction(async (tx) => {
        await repo.governance.assertRunBudget(tx, bgt);
        return mem.createReviewWithRun(tx, r2);
      });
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
  list: ros.list.handler(async ({ input: { query: q }, context: c }) => {
    const f1 = q.conversationId !== undefined ? { conversationId: q.conversationId } : {};
    const f2 = q.agentId !== undefined ? { agentId: q.agentId } : {};
    const page = requireCursorPage(await mem.listReviewsForUser(c.db, uid(c), { ...pg(q), ...f1, ...f2 }));
    return { items: await toReviews(c.db, page.items), nextCursor: page.nextCursor };
  }),
  detail: ros.detail.handler(({ input: i, context: c }) => readRev(c.db, uid(c), i.params.runId)),
  apply: ros.apply.handler(async ({ input: i, context: c }) => {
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
      if (after.content !== null && utf8(after.content) > S.MEMORY_FILE_MAX_BYTES)
        fail('PAYLOAD_TOO_LARGE', S.MEMORY_FILE_TOO_LARGE_MESSAGE);
      const pairs = [
        [t.kind === 'agent_memory' ? t.name : '', after.content],
        [IDX, after.index?.content ?? null],
      ] as const;
      for (const [n, txt] of pairs) {
        const err = txt === null ? null : S.validateMemoryContent(n, txt);
        if (err) bad(err);
      }
      const w1 = { workspacesDir: root, businessId: rev.businessId, target: t };
      const ch = await MC.writeMemoryTargetLocked(c.db, {
        ...w1,
        before: before.data,
        after,
        sourceReviewRunId: rev.runId,
        logger: c.log,
      });
      if (!ch) fail('INTERNAL_ERROR', 'memory apply produced no change');
      return mem.toMemoryChange(ch);
    });
  }),
  decide: ros.decide.handler(async ({ input: i, context: c }) => {
    const u = uid(c);
    const init = await ownRev(c.db, u, i.params.runId);
    const pt = S.memoryReviewTargetSchema.safeParse(init.target);
    if (pt.success) await authzTgt(c, pt.data, 'personal_memory.review');
    const reject = async () => {
      if (init.decision === 'pending' && pt.success)
        await MC.assertNoPendingReviewWrite(c.db, c.config.WORKSPACES_DIR, { runId: init.runId, target: pt.data });
      const res = await mem.rejectReviewIfRunNotActive(c.db, init.runId);
      if (res === 'missing') nf(S.MEMORY_REVIEW_NOT_FOUND_MESSAGE);
      if (res === 'applied') cfl('已采纳的审核不能改为拒绝');
      if (res === 'run_active') cfl('审核尚未完成，暂时不能拒绝，请稍候');
      return readRev(c.db, u, i.params.runId);
    };
    return pt.success ? MC.withMemoryTargetLock(c.client, pt.data, init.businessId, reject) : reject();
  }),
});
