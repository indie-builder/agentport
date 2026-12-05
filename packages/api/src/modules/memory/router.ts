import { memoryContract } from '@agentport/contract/memory';
import { AGENT_SELECTION_MISSING_MESSAGE, fail, notFound } from '@agentport/core';
import { type Database as Db, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { and, asc, eq } from 'drizzle-orm';
import { authorizeObject, requireUser } from '../../http/access.js';
import { domainAudit } from '../../http/audit.js';
import type { RequestContext as Ctx } from '../../http/context.js';
import { routerFor } from '../../http/orpc.js';
import { cursorOption, mapPage } from '../../http/pagination.js';
import { readPersonalMemory, writeMemoryTarget, writePersonalMemory } from './changes.js';
import { countMemoryTopics, listMemoryFiles, readMemoryFile } from './memory-files.js';

const os = routerFor(memoryContract);
const audit = domainAudit('agent.memory');
const { memory: mem, agents: ag } = repo;
const IDX = S.INDEX_FILE_NAME;
const [L_NEAR, B_NEAR, UNACC_MS] = [Math.ceil(S.AGENT_MEMORY_MAX_LINES * 0.9), 22 * 1024, 60_000];
const uid = (c: Ctx) => requireUser(c).businessId;
const utf8 = (s: string | null) => (s === null ? 0 : Buffer.byteLength(s, 'utf8'));
const named = (ns: string[]) =>
  ns.length > 3 ? `${ns.slice(0, 3).join('、')} 等 ${ns.length} 个` : ns.join('、');
const reqSlug = async (db: Db, id: string) => (await ag.findAgentSlug(db, id)) ?? notFound('agent');
type PgQ = { limit: number; cursor?: string | undefined };
const pg = (q: PgQ) => ({ limit: q.limit, ...cursorOption(q.cursor) });
type MemPerm = `agents.${'memory' | 'rules'}.${'read' | 'write'}`;
const authz = (c: Ctx, agentId: string, perm: MemPerm) =>
  authorizeObject(c, perm, { agentId }, AGENT_SELECTION_MISSING_MESSAGE);
type H = S.MemoryHealth;
type VFilter =
  | { kind: 'agent_memory'; name: string; includeIndexChanges: boolean }
  | { kind: 'agent_rule'; slug: string };

async function listVers(c: Ctx, agentId: string, f: VFilter, q: PgQ) {
  await authz(c, agentId, f.kind === 'agent_memory' ? 'agents.memory.read' : 'agents.rules.read');
  await reqSlug(c.db, agentId);
  const p = await mem.listFilteredChangesPage(c.db, { agentId, ...f, ...pg(q) });
  return mapPage(p, mem.toMemoryChange);
}
async function loadState(c: Ctx, aid: string) {
  await authz(c, aid, 'agents.memory.read');
  const slug = await reqSlug(c.db, aid);
  const root = c.config.WORKSPACES_DIR;
  const ar = schema.agentRules;
  const cols = { slug: ar.slug, content: ar.content, globs: ar.globs };
  const qR = c.db.select(cols).from(ar).where(eq(ar.agentId, aid)).orderBy(asc(ar.slug));
  const [pol, { files }, personal, rules] = await Promise.all([
    ag.getAgentMemoryPolicy(c.db, aid),
    listMemoryFiles(root, slug),
    readPersonalMemory(c.db, uid(c)),
    qR,
  ]);
  const hasIdx = files.some((f) => f.name === IDX);
  const ic = hasIdx ? ((await readMemoryFile(root, slug, IDX))?.content ?? null) : null;
  const policy = pol ?? S.DEFAULT_MEMORY_POLICY;
  const [topics, pc] = [files.filter((f) => f.name !== IDX), [...personal.content].length];
  return { policy, files, topics, ic, pc, rules };
}
type Pol = S.AgentMemoryOverview['policy'];
type IdxSt = { present: boolean; lines: number; bytes: number };
type TpSt = { count: number; unlinked: string[]; stale: string[] };
function buildHealth(pol: Pol, idx: IdxSt, tp: TpSt, pc: number, unacc: number): H[] {
  const mk = (code: H['code'], level: H['level'], title: string, detail: string): H => ({
    code,
    level,
    title,
    detail,
  });
  const offMsg = '该专家主会话运行时不挂载、不加载主会话记忆；子智能体记忆不受此开关约束。';
  if (!pol.enabled) return [mk('policy_disabled', 'ok', '专家记忆已停用', offMsg)];
  const out: H[] = [];
  const add = (c: H['code'], l: H['level'], t: string, d: string) => out.push(mk(c, l, t, d));
  if (!idx.present)
    add('index_missing', 'warn', '缺少记忆索引', '还没有 MEMORY.md，主题不会随运行自动加载。');
  const cap = (v: number, n: number, m: number, k: 'lines' | 'bytes', lb: string, u: string) => {
    if (v < n) return null;
    const full = v >= m;
    const code = `index_${k}_${full ? 'full' : 'near'}` as const;
    const title = `记忆索引${full ? '超过' : '接近'}${lb}上限`;
    const detail = `MEMORY.md 共 ${v} ${u}，${full ? '' : '接近'}上限 ${m} ${u}。`;
    return mk(code, full ? 'danger' : 'warn', title, detail);
  };
  const lh = cap(idx.lines, L_NEAR, S.AGENT_MEMORY_MAX_LINES, 'lines', '行数', '行');
  const bh = cap(idx.bytes, B_NEAR, S.AGENT_MEMORY_MAX_BYTES, 'bytes', '大小', '字节');
  const sh = lh && bh ? (bh.level === 'danger' && lh.level !== 'danger' ? bh : lh) : (lh ?? bh);
  if (sh) out.push(sh);
  if (tp.unlinked.length)
    add('topics_unlinked', 'danger', '主题没有进入索引', `索引未链接：${named(tp.unlinked)}`);
  if (tp.stale.length) {
    const sMsg = `超过 ${S.MEMORY_TOPIC_STALE_DAYS} 天未更新：${named(tp.stale)}`;
    add('topics_stale', 'warn', '主题长期未更新', sMsg);
  }
  const td = `现有 ${tp.count} 个主题，上限 ${pol.topicLimit} 个。`;
  if (tp.count > pol.topicLimit) add('topics_over_limit', 'danger', '主题数量超过上限', td);
  else if (tp.count >= Math.ceil(pol.topicLimit * 0.9))
    add('topics_over_limit', 'warn', '主题数量接近上限', td);
  const pm = S.PERSONAL_MEMORY_MAX_CHARS;
  if (pc >= Math.ceil(pm * 0.9)) {
    const pMsg = `当前用户个人记忆 ${pc} 个字符，上限 ${pm} 个字符。`;
    add('personal_near_limit', 'warn', '个人记忆接近上限', pMsg);
  }
  if (unacc > 0) {
    const uMsg = `有 ${unacc} 个记忆文件的更新时间晚于最近一次平台写入，可能由模型直接写入。`;
    add('unaccounted_changes', 'warn', '存在未记账的记忆改动', uMsg);
  }
  return out.length
    ? out
    : [mk('healthy', 'ok', '记忆状态正常', '索引、主题、规则与账本都没有需要处理的问题。')];
}

export const memoryRouter = os.router({
  readPersonal: os.readPersonal.handler(({ context: c }) => readPersonalMemory(c.db, uid(c))),
  writePersonal: os.writePersonal.handler(async ({ input: { body: b }, context: c }) => {
    const s = await writePersonalMemory(c, uid(c), b.content, b.expectedRevision);
    return s ?? fail('CONFLICT', S.PERSONAL_MEMORY_STALE_MESSAGE);
  }),
  personalVersions: os.personalVersions.handler(async ({ input: i, context: c }) =>
    mapPage(await mem.listPersonalChanges(c.db, uid(c), pg(i.query)), mem.toMemoryChange),
  ),
  agentFileVersions: os.agentFileVersions.handler(({ input: i, context: c }) => {
    const { id, name } = i.params;
    const f = { kind: 'agent_memory' as const, name, includeIndexChanges: name === IDX };
    return listVers(c, id, f, i.query);
  }),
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
    const lines = ic === null ? 0 : S.countMemoryLines(ic);
    const { AGENT_MEMORY_MAX_LINES: maxLines, AGENT_MEMORY_MAX_BYTES: maxBytes } = S;
    const index = { present: ic !== null, lines, bytes: utf8(ic), maxLines, maxBytes };
    const unlinked =
      ic === null
        ? []
        : st.topics.filter((t) => !S.memoryIndexLinksFile(ic, t.name)).map((t) => t.name);
    const stale = st.topics
      .filter((t) => t.updatedAt !== null && Date.parse(t.updatedAt) < staleAt)
      .map((t) => t.name);
    const tBytes = st.topics.reduce((s, t) => s + t.size, 0);
    const topics = { count: st.topics.length, bytes: tBytes, unlinked, stale };
    const isUnacc = (f: S.MemoryFile) => {
      const at = accAt.get(f.name)?.getTime();
      return (
        at === undefined || (f.updatedAt === null ? 0 : Date.parse(f.updatedAt)) - at > UNACC_MS
      );
    };
    const names = st.files.filter(isUnacc).map((f) => f.name);
    const sum = (txt: string | null) => {
      const l =
        (txt ?? '')
          .split('\n')
          .find((x) => x.trim() !== '')
          ?.trim() ?? '';
      return [...l.replace(/^#{1,6}\s*/, '')].slice(0, 120).join('');
    };
    const recentChanges = recent.map((r) => {
      const name = r.target.kind === 'agent_memory' ? r.target.name : '';
      return { name, createdAt: r.createdAt.toISOString(), summary: sum(r.after.content) };
    });
    const rBytes = st.rules.reduce((s, r) => s + utf8(r.content), 0);
    const rules = { count: st.rules.length, bytes: rBytes };
    const personal = { chars: st.pc, maxChars: S.PERSONAL_MEMORY_MAX_CHARS };
    const unaccounted = { count: names.length, names };
    const health = buildHealth(policy, index, topics, st.pc, names.length);
    const base = { policy, index, topics, rules, personal, unaccounted };
    return { ...base, health, recentChanges, changesTotal };
  }),
  agentMemoryAssembly: os.agentMemoryAssembly.handler(async ({ input: i, context: c }) => {
    const { policy: pol, topics, ic, pc, rules } = await loadState(c, i.params.id);
    const pSkip = !pol.injectPersonalMemory
      ? '策略未注入个人记忆'
      : !pc
        ? '当前用户还没有个人记忆'
        : null;
    const iSkip = !pol.enabled ? '专家记忆已停用' : ic === null ? '还没有 MEMORY.md 索引' : null;
    const rSkip = pol.injectRules ? null : '该专家运行时不渲染项目规则';
    const tSkip = !pol.enabled ? '专家记忆已停用' : null;
    type B = S.AgentMemoryAssembly['blocks'][number];
    type Opt = { lines?: number | null; globs?: string | null; active?: B['trigger'] };
    const mkB = (a: [B['kind'], string, string, number, string | null], o?: Opt): B => {
      const [kind, name, path, chars, reason] = a;
      const [lines, globs] = [o?.lines ?? null, o?.globs ?? null];
      const trigger = reason === null ? (o?.active ?? 'every-run') : 'skipped';
      return { kind, name, path, chars, reason, lines, globs, trigger };
    };
    const dir = S.MEMORY_CONTAINER_DIR;
    const rDir = `${S.WORKSPACE_CONTAINER_DIR}/.claude/rules`;
    const pFn = S.PERSONAL_MEMORY_FILENAME;
    const icL = ic === null ? null : S.countMemoryLines(ic);
    const rBlks = rules.map((r) => {
      const o = { lines: S.countMemoryLines(r.content), globs: r.globs };
      return mkB(['rule', r.slug, `${rDir}/${r.slug}.md`, utf8(r.content), rSkip], o);
    });
    const tBlks = topics.map((t) =>
      mkB(['topic', t.name, `${dir}/${t.name}`, t.size, tSkip], { active: 'on-demand' }),
    );
    const pBlk = mkB(['personal', pFn, `${S.USER_CONTAINER_DIR}/${pFn}`, pc, pSkip]);
    const iBlk = mkB(['index', IDX, `${dir}/${IDX}`, utf8(ic), iSkip], { lines: icL });
    const blocks: B[] = [pBlk, iBlk, ...rBlks, ...tBlks];
    const live = blocks.filter((b) => b.trigger !== 'skipped');
    const sum = (k: B['kind']) => live.filter((b) => b.kind === k).reduce((s, b) => s + b.chars, 0);
    const [personalChars, indexBytes] = [sum('personal'), sum('index')];
    const [rulesBytes, topicBytes] = [sum('rule'), sum('topic')];
    const totals = { personalChars, indexBytes, rulesBytes, topicBytes };
    return { blocks, totals, notes: ['频道与服务主体由运行期固定不注入个人记忆。'] };
  }),
  updateAgentMemoryPolicy: os.updateAgentMemoryPolicy.handler(async ({ input: i, context: c }) => {
    const { id } = i.params;
    const { policy } = i.body;
    await authz(c, id, 'agents.memory.write');
    const cur = await ag.getAgentMemoryPolicy(c.db, id);
    if (!cur) fail('NOT_FOUND', AGENT_SELECTION_MISSING_MESSAGE);
    const topics = await countMemoryTopics(c.config.WORKSPACES_DIR, await reqSlug(c.db, id));
    if (policy.topicLimit < topics)
      fail('CONFLICT', `现有 ${topics} 个主题超过上限 ${policy.topicLimit}，请先合并或删除`);
    const ok = await ag.retryOnVersionConflict(() =>
      c.db.transaction(async (tx) => {
        if (!(await ag.updateAgentMemoryPolicy(tx, id, policy))) return false;
        await ag.recordDraftVersionTx(tx, id, null);
        return true;
      }),
    );
    if (!ok) fail('NOT_FOUND', AGENT_SELECTION_MISSING_MESSAGE);
    await audit(c, 'policy.updated', id, { agentId: id, before: cur, after: policy });
    return { policy };
  }),
  rollback: os.rollback.handler(async ({ input: i, context: c }) => {
    const mc = schema.memoryChanges;
    const w = and(eq(mc.id, i.params.id), eq(mc.businessId, uid(c)));
    const [ch] = await c.db.select().from(mc).where(w).limit(1);
    if (!ch) fail('NOT_FOUND', S.MEMORY_VERSION_NOT_FOUND_MESSAGE);
    const t = S.memoryReviewTargetSchema.safeParse(ch.target);
    if (!t.success) fail('INVALID_INPUT', '记忆版本的目标非法，无法回滚');
    if (t.data.kind === 'personal') {
      const res = { objectId: ch.id, createdBy: ch.businessId, privateContent: true };
      await authorizeObject(c, 'personal_memory.write', res, S.MEMORY_VERSION_NOT_FOUND_MESSAGE);
    } else {
      const perm = t.data.kind === 'agent_memory' ? 'agents.memory.write' : 'agents.rules.write';
      await authz(c, t.data.agentId, perm);
    }
    const rev =
      (await writeMemoryTarget(c, ch, t.data)) ?? fail('CONFLICT', S.MEMORY_ROLLBACK_STALE_MESSAGE);
    return mem.toMemoryChange(rev);
  }),
});
