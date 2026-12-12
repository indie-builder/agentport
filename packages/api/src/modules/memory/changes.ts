import { fail, notFound, writePersonalMemoryProjection } from '@agentport/core';
import { type Database as Db, type DbHandle, newId, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import type { SQL } from 'bun';
import { and, eq } from 'drizzle-orm';

import type { RequestContext as Ctx } from '../../http/context.js';
import * as MF from './memory-files.js';

const P_LIM = `个人偏好最多 ${S.PERSONAL_MEMORY_MAX_CHARS} 个字符，请精简后保存`;
const [STALE, MANUAL_STALE, PENDING, IDX] = [
  '目标内容在审核后已被修改，请重新生成',
  '目标内容已被修改，请刷新后重试',
  '存在未完成的记忆写入，请先重试原操作或重新生成',
  S.INDEX_FILE_NAME,
];
const { memory: mem, agents: agR, access: acc } = repo;
type Snap = S.MemoryContentSnapshot;
type Tgt = S.MemoryReviewTarget;
type Jrn = MF.MemoryJournalEntry;
type Log = { warn(obj: unknown, msg?: string): void };
type Extra = { id?: string; rev?: string | null; revOf?: string | null };
type Ins = Parameters<typeof mem.insertChange>[1];
type State = { content: string | null; globs: string | null; index: Snap['index']; revision?: number };
type BeforeOpt = { before?: Snap; beforeContent?: never } | { before?: never; beforeContent?: string | null };
type Base = Record<'workspacesDir' | 'businessId', string> &
  Partial<Record<'sourceReviewRunId' | 'reversesChangeId', string | null>> &
  BeforeOpt & {
    target: Tgt;
    logger?: Log;
  };
type WriteInput = Base & ({ after: Snap; manualContent?: never } | { after?: never; manualContent: string | null });
const bad: (m: string) => never = (m) => fail('INVALID_INPUT', m);
const cfl: (m: string) => never = (m) => fail('CONFLICT', m);
const nf: (m: string) => never = (m) => fail('NOT_FOUND', m);
const snap = (content: string | null): Snap => ({ content, globs: null, index: null });
const eqI = (a: Snap['index'], b: Snap['index']) => (!a || !b ? !a && !b : a.content === b.content);
const eqS = (a: Snap, b: Snap) =>
  a.content === b.content && (a.globs ?? '') === (b.globs ?? '') && eqI(a.index, b.index);
const fOf = (t: MF.AgentMemoryTarget, s: Snap, n: string) => (n === t.name ? s.content : (s.index?.content ?? null));
const u8 = (s: string | null) => (s === null ? null : Buffer.from(s, 'utf8'));
const b64 = (s: string | null) => (s === null ? null : Buffer.from(s, 'base64').toString('utf8'));
const reqSlug = async (db: Db, id: string) => (await agR.findAgentSlug(db, id)) ?? notFound('agent');
const rd = (r: string, s: string, n: string) => MF.readMemoryFile(r, s, n);
const applyFile = (r: string, s: string, n: string, d: string | Buffer | null) =>
  d === null ? MF.deleteMemoryFile(r, s, n) : MF.writeMemoryFile(r, s, n, d);
const dropJrn = (r: string, s: string, id: string, log?: Log) =>
  MF.deleteMemoryJournal(r, s, id).catch((err: unknown) => log?.warn({ err }, 'failed to remove memory write journal'));
const mkIns = (businessId: string, target: Tgt, before: Snap, after: Snap, x?: Extra): Ins => {
  const b = {
    ...(x?.id !== undefined && { id: x.id }),
    businessId,
    ...(target.kind !== 'personal' && { agentId: target.agentId }),
  };
  return { ...b, target, before, after, sourceReviewRunId: x?.rev ?? null, reversesChangeId: x?.revOf ?? null };
};
async function recordChange(db: DbHandle, ins: Ins) {
  const c = await mem.insertChange(db, ins);
  if (c.sourceReviewRunId && !(await mem.updateReviewDecisionIfPending(db, c.sourceReviewRunId, 'applied', c.id)))
    throw new Error('review decision changed under memory lock');
  return c;
}
const txRec = (db: Db, ins: Ins) => db.transaction((tx) => recordChange(tx, ins));
export async function readPersonalMemory(db: Db, uid: string) {
  const r = await acc.getUserPreference(db, uid);
  return r
    ? { content: r.content, revision: r.revision, updatedAt: r.updatedAt }
    : { content: '', revision: 0, updatedAt: null };
}
async function writePers(
  db: Db,
  r: string,
  u: string,
  c: string,
  rev: number,
  o?: Extra & { exp?: string; log?: Log },
) {
  if (Array.from(c).length > S.PERSONAL_MEMORY_MAX_CHARS || Buffer.byteLength(c, 'utf8') > S.PERSONAL_MEMORY_MAX_BYTES)
    fail('PAYLOAD_TOO_LARGE', P_LIM);
  const b = (await acc.getUserPreference(db, u))?.content ?? '';
  if (o?.exp !== undefined && b !== o.exp) cfl('目标内容在审核后已被修改，请刷新后重试');
  const saved = await db.transaction(async (tx) => {
    const row = await acc.upsertUserPreferenceWithRevision(tx, u, c, rev);
    if (!row) return null;
    const ch = await recordChange(tx, mkIns(u, { kind: 'personal' }, snap(b), snap(c), o));
    return {
      personal: { content: row.content, revision: row.revision, updatedAt: row.updatedAt, changeId: ch.id },
      change: ch,
    };
  });
  if (!saved) return null;
  const msg = 'personal memory projection failed; database content will be projected before the next run';
  await writePersonalMemoryProjection(r, u, c).catch((err: unknown) => o?.log?.warn({ err }, msg));
  return saved;
}
export const writePersonalMemory = (c: Ctx, uid: string, content: string, rev: number) =>
  withMemoryTargetLock(
    c.client,
    { kind: 'personal' },
    uid,
    async () => (await writePers(c.db, c.config.WORKSPACES_DIR, uid, content, rev, { log: c.log }))?.personal ?? null,
  );
export async function readMemoryTarget(db: Db, r: string, t: Tgt, u: string): Promise<State> {
  if (t.kind === 'personal') {
    const m = await readPersonalMemory(db, u);
    return { content: m.content, globs: null, index: null, revision: m.revision };
  }
  const slug = await reqSlug(db, t.agentId);
  if (t.kind === 'agent_memory') {
    const f = await rd(r, slug, t.name);
    const index = t.name === IDX ? null : { content: (await rd(r, slug, IDX))?.content ?? null };
    return { content: f?.content ?? null, globs: null, index };
  }
  const ar = schema.agentRules;
  const w = and(eq(ar.agentId, t.agentId), eq(ar.slug, t.slug));
  const [rule] = await db.select({ content: ar.content, globs: ar.globs }).from(ar).where(w).limit(1);
  return { content: rule?.content ?? null, globs: rule?.globs ?? '', index: null };
}
export const memorySnapshot = (s: State, t: Tgt): Snap => ({
  content: s.content,
  globs: t.kind === 'agent_rule' ? s.globs : null,
  index: s.index,
});
export const withMemoryTargetLock = <T>(sql: SQL, t: Tgt, u: string, fn: () => Promise<T>) =>
  repo.locks.withAdvisoryLock(sql, repo.locks.memoryTargetLockKey(t, u), fn);
export async function assertTopicCapacity(db: Db, r: string, slug: string, aid: string) {
  const pol = (await agR.getAgentMemoryPolicy(db, aid)) ?? S.DEFAULT_MEMORY_POLICY;
  if ((await MF.countMemoryTopics(r, slug)) >= pol.topicLimit)
    cfl(`主题数量已达上限 ${pol.topicLimit}，请先合并或删除现有主题`);
}
export async function discardReviewWriteJournal(db: Db, r: string, rev: { runId: string; target: Tgt }, log?: Log) {
  if (rev.target.kind !== 'agent_memory') return;
  try {
    await MF.deleteMemoryJournal(r, await reqSlug(db, rev.target.agentId), rev.runId);
  } catch (err) {
    log?.warn({ err }, 'failed to remove settled memory write journal');
  }
}
async function curHashes(r: string, slug: string, e: Jrn) {
  const m = new Map<string, string | null>();
  for (const f of e.files) m.set(f.name, MF.bufferSha256(await MF.readMemoryFileBytes(r, slug, f.name)));
  return m;
}
function jrnState(e: Jrn, hashes: Map<string, string | null>) {
  let [b, a] = [0, 0];
  for (const f of e.files) {
    const h = hashes.get(f.name) ?? null;
    if (h === f.beforeSha256) b += 1;
    else if (h === f.afterSha256) a += 1;
    else return 'conflict' as const;
  }
  return b === e.files.length ? 'all-before' : a === e.files.length ? 'all-after' : 'mixed';
}
async function restoreFiles(r: string, slug: string, e: Jrn) {
  for (const f of e.files)
    await applyFile(r, slug, f.name, f.beforeBase64 === null ? null : Buffer.from(f.beforeBase64, 'base64'));
  const rest = await curHashes(r, slug, e);
  for (const f of e.files)
    if ((rest.get(f.name) ?? null) !== f.beforeSha256)
      throw new Error('memory write journal restore did not restore the baseline bytes');
}
function assertSide(e: Jrn, t: MF.AgentMemoryTarget, s: Snap, side: 'before' | 'after') {
  for (const f of e.files)
    if (MF.bufferSha256(u8(fOf(t, s, f.name))) !== (side === 'before' ? f.beforeSha256 : f.afterSha256))
      throw new Error(`memory write journal does not match the ${side} snapshot`);
}
function reqTgt(e: Jrn, raw: unknown, badM: string, misM: string): MF.AgentMemoryTarget {
  const t = S.memoryReviewTargetSchema.safeParse(raw);
  if (!t.success || t.data.kind !== 'agent_memory') bad(badM);
  if (!MF.journalMatchesTarget(e, t.data)) throw new Error(misM);
  return t.data;
}
async function settledJrn(db: Db, e: Jrn) {
  const id = e.operationId;
  if (e.operation === 'review') {
    const r = await mem.findReview(db, id);
    if (!r || r.decision === 'pending') return null;
    if (r.decision === 'rejected') return { change: null };
    const c = r.appliedChangeId ? await mem.findChange(db, r.appliedChangeId) : null;
    return c ? { change: c } : null;
  }
  const c = e.operation === 'manual' ? await mem.findChange(db, id) : await mem.findChangeByReverses(db, id);
  return c ? { change: c } : null;
}
async function finalizeJrn(db: Db, r: string, slug: string, e: Jrn) {
  const id = e.operationId;
  if (e.operation === 'review') {
    const rev = (await mem.findReview(db, id)) ?? nf(S.MEMORY_REVIEW_NOT_FOUND_MESSAGE);
    const [b, p] = [
      S.memoryContentSnapshotSchema.safeParse(rev.before),
      S.memoryReviewProposalSchema.safeParse(rev.proposal),
    ];
    const badM = '记忆审核记录非法，无法恢复到账本';
    if (!b.success || !p.success) bad(badM);
    const t = reqTgt(e, rev.target, badM, 'memory write journal target does not match the review');
    if (rev.decision === 'rejected') cfl(S.MEMORY_REVIEW_REJECTED_MESSAGE);
    if (rev.decision === 'applied') {
      const c = rev.appliedChangeId ? await mem.findChange(db, rev.appliedChangeId) : null;
      if (!c) throw new Error('applied memory review has no change row');
      return c;
    }
    const after = S.memoryReviewAfter(t, b.data, p.data.proposedContent);
    assertSide(e, t, b.data, 'before');
    assertSide(e, t, after, 'after');
    return txRec(db, mkIns(rev.businessId, t, b.data, after, { rev: rev.runId }));
  }
  if (e.operation === 'rollback') {
    const ex = await mem.findChangeByReverses(db, id);
    if (ex) return ex;
    const c = (await mem.findChange(db, id)) ?? nf(S.MEMORY_VERSION_NOT_FOUND_MESSAGE);
    const mis = 'memory write journal target does not match the rolled back change';
    const t = reqTgt(e, c.target, '记忆版本的目标非法，无法恢复', mis);
    assertSide(e, t, c.before, 'after');
    return txRec(db, mkIns(c.businessId, t, c.after, c.before, { revOf: c.id }));
  }
  const ex = await mem.findChange(db, id);
  if (ex) return ex;
  const { target: t } = e;
  const isIdx = t.name === IDX;
  const aC = (await rd(r, slug, t.name))?.content ?? null;
  const aI = isIdx ? null : ((await rd(r, slug, IDX))?.content ?? null);
  const [tf, iF] = [e.files.find((f) => f.name === t.name), isIdx ? undefined : e.files.find((f) => f.name === IDX)];
  const bIdx = isIdx ? null : { content: iF ? b64(iF.beforeBase64) : aI };
  const before: Snap = { content: tf ? b64(tf.beforeBase64) : aC, globs: null, index: bIdx };
  const after: Snap = { content: aC, globs: null, index: isIdx ? null : { content: aI } };
  assertSide(e, t, before, 'before');
  assertSide(e, t, after, 'after');
  return mem.insertChange(db, mkIns(e.businessId, t, before, after, { id }));
}
async function resolveJrns(db: Db, r: string, slug: string, op: Jrn['operation'], ownId?: string, log?: Log) {
  let res: repo.memory.MemoryChangeRow | null = null;
  for (const e of await MF.listMemoryJournals(r, slug)) {
    const own = ownId !== undefined && e.operationId === ownId && e.operation === op;
    const settled = await settledJrn(db, e);
    if (settled) {
      await dropJrn(r, slug, e.operationId, log);
      if (own && settled.change) res = settled.change;
      continue;
    }
    const st = jrnState(e, await curHashes(r, slug, e));
    if (st === 'conflict') cfl('目标记忆文件已被修改，存在未完成的写入，请重新生成或重试原操作');
    if (!own && st !== 'all-before' && !(op === 'manual' && e.operation === 'manual')) cfl(PENDING);
    if (st === 'all-before') await MF.deleteMemoryJournal(r, slug, e.operationId);
    else if (st === 'mixed') {
      await restoreFiles(r, slug, e).catch((err: unknown) => {
        log?.warn({ err }, 'failed to restore a partially written memory journal');
        throw err;
      });
      await MF.deleteMemoryJournal(r, slug, e.operationId);
    } else {
      const c = await finalizeJrn(db, r, slug, e);
      await dropJrn(r, slug, e.operationId, log);
      if (own) res = c;
    }
  }
  return res;
}
export async function assertNoPendingReviewWrite(db: Db, r: string, rev: { runId: string; target: Tgt }) {
  if (rev.target.kind !== 'agent_memory') return;
  const slug = await reqSlug(db, rev.target.agentId);
  for (const e of await MF.listMemoryJournals(r, slug)) {
    if (await settledJrn(db, e)) {
      await dropJrn(r, slug, e.operationId);
      continue;
    }
    if (e.operationId !== rev.runId || !MF.journalMatchesTarget(e, rev.target)) cfl(PENDING);
    if (jrnState(e, await curHashes(r, slug, e)) !== 'all-before') cfl('目标写入未完成，请先重试采用或重新生成');
    await MF.deleteMemoryJournal(r, slug, rev.runId);
  }
}
function assertLimits(t: MF.AgentMemoryTarget, after: Snap, chg: string[]) {
  if (after.content !== null && Buffer.byteLength(after.content, 'utf8') > S.MEMORY_FILE_MAX_BYTES)
    fail('PAYLOAD_TOO_LARGE', S.MEMORY_FILE_TOO_LARGE_MESSAGE);
  const chk = (s: string | null) => {
    const err = s === null ? null : S.validateMemoryContent(IDX, s);
    if (err) bad(err);
  };
  if (t.name === IDX) chk(after.content);
  if (chg.includes(IDX)) chk(after.index?.content ?? null);
}
export async function writeMemoryTargetLocked(db: Db, inp: WriteInput) {
  const { workspacesDir: root, businessId: u, target: t, logger: log } = inp;
  if (t.kind === 'personal') {
    if (inp.manualContent !== undefined) bad('个人记忆不支持手工正文意图');
    if (inp.after.content === null) bad('个人记忆不能写入空内容');
    const rev = (await readPersonalMemory(db, u)).revision;
    const e = inp.before !== undefined ? { exp: inp.before.content ?? '' } : {};
    const r1 = inp.sourceReviewRunId ? { rev: inp.sourceReviewRunId } : {};
    const r2 = inp.reversesChangeId ? { revOf: inp.reversesChangeId } : {};
    const saved = await writePers(db, root, u, inp.after.content, rev, { ...e, ...r1, ...r2, ...(log && { log }) });
    return saved?.change ?? cfl(S.PERSONAL_MEMORY_STALE_MESSAGE);
  }
  const agT = schema.agents;
  const cols = { enabled: agT.enabled, parentId: agT.parentId };
  const [ag] = await db.select(cols).from(agT).where(eq(agT.id, t.agentId)).limit(1);
  const ids = ag?.enabled && ag.parentId ? [t.agentId, ag.parentId] : [t.agentId];
  if (await agR.hasActiveRunUsingAgents(db, ids))
    cfl('该专家或其发起中的父专家仍有运行未结束，请等待完成或取消后再修改记忆');
  const slug = await reqSlug(db, t.agentId);
  const op: Jrn['operation'] = inp.sourceReviewRunId ? 'review' : inp.reversesChangeId ? 'rollback' : 'manual';
  const ownId = inp.sourceReviewRunId ?? inp.reversesChangeId ?? undefined;
  const rec = await resolveJrns(db, root, slug, op, ownId, log);
  if (rec) return rec;
  const cur = memorySnapshot(await readMemoryTarget(db, root, t, u), t);
  const mc = inp.manualContent;
  const after: Snap =
    mc === undefined
      ? inp.after
      : mc === null
        ? { content: null, globs: null, index: cur.index }
        : S.memoryReviewAfter(t, cur, mc);
  const ex = { rev: inp.sourceReviewRunId ?? null, revOf: inp.reversesChangeId ?? null };
  const insOf = (before: Snap, id?: string) => mkIns(u, t, before, after, { ...ex, ...(id !== undefined && { id }) });
  if (t.kind === 'agent_memory') {
    const base = inp.before ?? cur;
    const chg: string[] = [];
    if ((base.content ?? null) !== (after.content ?? null)) chg.push(t.name);
    if (t.name !== IDX && !eqI(base.index, after.index)) chg.push(IDX);
    if (inp.beforeContent !== undefined && (cur.content ?? null) !== inp.beforeContent) {
      fail('CONFLICT_STALE', MANUAL_STALE);
    }
    if (inp.before !== undefined) {
      if (inp.reversesChangeId !== undefined) {
        for (const n of chg) if (fOf(t, inp.before, n) !== fOf(t, cur, n)) cfl(S.MEMORY_ROLLBACK_STALE_MESSAGE);
      } else if (!eqS(cur, inp.before)) fail('CONFLICT_STALE', STALE);
    }
    if (t.name !== IDX && cur.content === null && after.content !== null)
      await assertTopicCapacity(db, root, slug, t.agentId);
    if (mc !== undefined) assertLimits(t, after, mc === null ? [] : [IDX]);
    if (!chg.length) {
      if (inp.before === undefined) {
        const f = { agentId: t.agentId, kind: 'agent_memory' as const, name: t.name, limit: 1 };
        const [lat] = await mem.listFilteredChanges(db, { ...f, includeIndexChanges: t.name === IDX });
        const isI = lat?.target.kind === 'agent_memory' && lat.target.name === IDX;
        const lIdx = isI ? (lat.after.content ?? null) : (lat?.after.index?.content ?? null);
        const same = lat !== undefined && (t.name === IDX ? lIdx === cur.content : eqS(lat.after, cur));
        return same ? null : mem.insertChange(db, mkIns(u, t, cur, cur));
      }
      if (inp.sourceReviewRunId) cfl('该提案不需要改动记忆文件');
      return txRec(db, insOf(inp.before));
    }
    assertLimits(t, after, chg);
    const opId = ownId ?? newId('memoryChange');
    const ordered = [...new Set([t.name, IDX])].filter((n) => chg.includes(n));
    const files = await Promise.all(
      ordered.map(async (name) => {
        const b = await MF.readMemoryFileBytes(root, slug, name);
        const [beforeSha256, afterSha256] = [MF.bufferSha256(b), MF.bufferSha256(u8(fOf(t, after, name)))];
        return { name, beforeSha256, afterSha256, beforeBase64: b?.toString('base64') ?? null };
      }),
    );
    const entry: Jrn = { operation: op, operationId: opId, businessId: u, target: t, files };
    await MF.writeMemoryJournal(root, slug, entry);
    try {
      for (const n of ordered) await applyFile(root, slug, n, fOf(t, after, n));
      const ch = await txRec(db, insOf(inp.before ?? cur, op === 'manual' ? opId : undefined));
      await dropJrn(root, slug, opId, log);
      return ch;
    } catch (error) {
      try {
        await restoreFiles(root, slug, entry);
        await dropJrn(root, slug, opId, log);
      } catch (rErr) {
        const m = 'memory write failed and the original files could not be restored; journal kept';
        throw new AggregateError([error, rErr], m);
      }
      throw error;
    }
  }
  if (inp.beforeContent !== undefined && (cur.content ?? null) !== inp.beforeContent) {
    fail('CONFLICT_STALE', MANUAL_STALE);
  }
  if (inp.before !== undefined && !eqS(cur, inp.before)) fail('CONFLICT_STALE', STALE);
  if (eqS(cur, after)) return inp.before === undefined ? null : txRec(db, insOf(inp.before));
  return agR.retryOnVersionConflict(() =>
    db.transaction(async (tx) => {
      if (after.content === null) await agR.deleteRule(tx, t.agentId, t.slug);
      else await agR.upsertRule(tx, t.agentId, { slug: t.slug, content: after.content, globs: after.globs ?? '' });
      await agR.recordDraftVersionTx(tx, t.agentId, null);
      return recordChange(tx, insOf(cur));
    }),
  );
}
export const writeMemoryTarget = (
  c: Ctx,
  ch: { businessId: string; id: string; before: Snap; after: Snap },
  target: Tgt,
) =>
  withMemoryTargetLock(c.client, target, ch.businessId, () => {
    const w1 = { workspacesDir: c.config.WORKSPACES_DIR, businessId: ch.businessId, target };
    return writeMemoryTargetLocked(c.db, { ...w1, before: ch.after, after: ch.before, reversesChangeId: ch.id });
  });
