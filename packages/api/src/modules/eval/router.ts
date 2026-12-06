import { evalContract } from '@agentport/contract/eval';
import { AGENT_SELECTION_MISSING_MESSAGE, fail, notFound } from '@agentport/core';
import { newId, repo, schema } from '@agentport/db';
import { DEFAULT_JOB_RETENTION } from '@agentport/shared';
import { eq } from 'drizzle-orm';

import { accessFilter, authorizeObject, requireUser } from '../../http/access.js';
import { domainAudit, writeCrossUserAudit } from '../../http/audit.js';
import type { RequestContext as Ctx } from '../../http/context.js';
import { EVAL_RUN_MISSING_MESSAGE } from '../../http/errors.js';
import { withIdempotency } from '../../http/idempotency.js';
import { routerFor } from '../../http/orpc.js';
import { cursorOption, isoPage, mapPage } from '../../http/pagination.js';
import { isoDates, omitIso } from '../../lib/iso.js';
import { getEvalQueue, getQueue } from '../../queue/producer.js';
import { authorizeRun, authorizeRunFeedback, RUN_MISSING } from '../runs/access.js';
import { requireRunQueueCapacity } from '../runs/capacity.js';

const CASE_NF = '用例不存在，可能已被删除；请刷新后重试';
const FB_CONV = '该反馈已转为评测用例';
const ENQ_FAIL = '评估入队失败，请稍后重试';
const os = routerFor(evalContract);
const ev = repo.evalRepo;
const audit = domainAudit('eval');
type PgQ = { limit: number; cursor?: string | undefined; agentId?: string | undefined };
const pg = (q: PgQ) => ({
  ...(q.agentId !== undefined && { agentId: q.agentId }),
  limit: q.limit,
  ...cursorOption(q.cursor),
});
const toCase = (r: repo.evalRepo.EvalCase) => omitIso(r, ['sourceRunId']);
type EvalPerm = 'eval.read' | 'eval.manage' | 'eval.execute' | 'agents.use';
async function authzAg(c: Ctx, agentId: string, ...perms: EvalPerm[]) {
  for (const p of perms) await authorizeObject(c, p, { agentId }, AGENT_SELECTION_MISSING_MESSAGE);
}
async function reqCase(c: Ctx, id: string) {
  const r = (await ev.getCase(c.db, id)) ?? fail('NOT_FOUND', CASE_NF);
  await authzAg(c, r.agentId, 'eval.read', 'eval.manage');
  return r;
}

export const evalRouter = os.router({
  cases: {
    list: os.cases.list.handler(async ({ input: { query: q }, context: c }) =>
      mapPage(await ev.listCases(c.db, accessFilter(c, 'eval.read'), pg(q)), toCase),
    ),
    create: os.cases.create.handler(async ({ input: { body: b }, context: c }) => {
      const createdBy = requireUser(c).businessId;
      await authzAg(c, b.agentId, 'eval.read', 'eval.manage');
      const r = await ev.createCase(c.db, newId('evalCase'), { ...b, createdBy });
      await audit(c, 'case.created', r.id, { agentId: b.agentId, name: b.name });
      return toCase(r);
    }),
    fromRun: os.cases.fromRun.handler(async ({ input: { body: b }, context: c }) => {
      const createdBy = requireUser(c).businessId;
      const run = (await repo.chat.getRun(c.db, b.runId)) ?? notFound('run', RUN_MISSING);
      if (run.channelId === null) await authorizeRun(c, run.id, 'runs.read');
      else if ((await authorizeRunFeedback(c, run.id, 'runs.read')).channelRole === 'viewer')
        fail('FORBIDDEN', '当前频道角色无权转评测用例');
      const d = (await repo.runs.getRunDetail(c.db, run.id)) ?? notFound('run', RUN_MISSING);
      const prompt = d.steps.find((s) => s.kind === 'user')?.text;
      if (!prompt?.trim()) fail('INVALID_INPUT', '该运行没有可用的用户输入，无法生成评估用例');
      const last = [...d.steps].reverse().find((s) => s.kind === 'assistant')?.text;
      if (last !== undefined && b.expectation.trim() === last.trim())
        fail('INVALID_INPUT', '期望答案不能直接使用原回答，请人工填写正确答案');
      const { feedbackId: fid, expectation, judgeMode } = b;
      if (fid !== undefined) {
        const fb = await repo.runs.getRunFeedback(c.db, fid);
        if (!fb || fb.runId !== run.id) fail('INVALID_INPUT', '反馈不属于该运行');
        if (fb.decision !== 'rejected') fail('INVALID_INPUT', '只有退回的样本可以转评测用例');
        if (fb.evalCaseId !== null) fail('CONFLICT', FB_CONV);
      }
      const { agentId, id: sourceRunId } = d.run;
      await authzAg(c, agentId, 'eval.read', 'eval.manage');
      const name = ((b.name ?? d.conversation.title).trim() || `运行 ${sourceRunId}`).slice(0, 128);
      const row = await c.db.transaction(async (tx) => {
        const c1 = { agentId, name, prompt: prompt.slice(0, 20_000), expectation, judgeMode };
        const created = await ev.createCase(tx, newId('evalCase'), {
          ...c1,
          sourceRunId,
          createdBy,
        });
        if (fid !== undefined && !(await repo.runs.setRunFeedbackEvalCase(tx, fid, created.id)))
          fail('CONFLICT', FB_CONV);
        return created;
      });
      const a = { agentId, name, fromRun: sourceRunId, fromFeedback: fid ?? null };
      await audit(c, 'case.created', row.id, a);
      return toCase(row);
    }),
    sampleCandidates: os.cases.sampleCandidates.handler(async ({ input: { query: q }, context: c }) => {
      await authzAg(c, q.agentId, 'eval.read');
      const actor = requireUser(c).businessId;
      const access = accessFilter(c, 'runs.read');
      const o = { agentId: q.agentId, limit: q.limit, access };
      const rows = await ev.sampleProductionRuns(c.db, o);
      if (access.scopes.includes('platform'))
        for (const r of rows)
          if (r.initiatedBy !== null && r.initiatedBy !== actor) {
            const x1 = { actor, permissionId: 'runs.read' as const, target: r.runId };
            const x2 = { subjectBusinessId: r.initiatedBy, requestId: c.requestId };
            await writeCrossUserAudit(c.db, c.log, { ...x1, ...x2 });
          }
      return rows.map((r) => omitIso(r, ['initiatedBy']));
    }),
    update: os.cases.update.handler(async ({ input: i, context: c }) => {
      await reqCase(c, i.params.id);
      const r = (await ev.updateCase(c.db, i.params.id, i.body)) ?? fail('NOT_FOUND', CASE_NF);
      await audit(c, 'case.updated', i.params.id, { fields: Object.keys(i.body) });
      return toCase(r);
    }),
    remove: os.cases.remove.handler(async ({ input: i, context: c }) => {
      await reqCase(c, i.params.id);
      if (!(await ev.deleteCase(c.db, i.params.id))) fail('NOT_FOUND', CASE_NF);
      await audit(c, 'case.deleted', i.params.id);
    }),
    import: os.cases.import.handler(async ({ input: { body: b }, context: c }) => {
      const uid = requireUser(c).businessId;
      await authzAg(c, b.agentId, 'eval.read', 'eval.manage');
      const res = await ev.importCases(c.db, b.agentId, b.dataset.cases, uid);
      await audit(c, 'cases.imported', b.agentId, { imported: res.imported, skipped: res.skipped });
      return res;
    }),
  },
  runs: {
    list: os.runs.list.handler(async ({ input: { query: q }, context: c }) =>
      isoPage(await ev.listRuns(c.db, { ...pg(q), access: accessFilter(c, 'eval.read') })),
    ),
    create: os.runs.create.handler(async ({ input: { body: b }, context: c }) => {
      const uid = requireUser(c).businessId;
      const { agentId, target = 'published' } = b;
      await authzAg(c, agentId, 'eval.read', 'eval.execute', 'agents.use');
      return withIdempotency(c, { scope: 'eval.runs.create', actor: uid, payload: { agentId, target } }, async () => {
        await requireRunQueueCapacity(undefined, [getQueue(), getEvalQueue()]);
        const run =
          (await ev.startRun(c.db, agentId, uid, target)) ?? fail('EVAL_RUN_IN_PROGRESS', '该智能体已有正在运行的评估');
        try {
          const opts = { jobId: run.id, ...DEFAULT_JOB_RETENTION };
          await getEvalQueue().add('eval-run', { evalRunId: run.id }, opts);
        } catch {
          try {
            if (await ev.failUnclaimedEvalRun(c.db, run.id, ENQ_FAIL))
              await getEvalQueue()
                .getJob(run.id)
                .then((j) => j?.remove())
                .catch(() => undefined);
          } catch {}
          fail('SERVICE_UNAVAILABLE', ENQ_FAIL);
        }
        await audit(c, 'run.requested', run.id, { agentId, target: b.target });
        return { evalRunId: run.id };
      });
    }),
    cancel: os.runs.cancel.handler(async ({ input: i, context: c }) => {
      const er = schema.evalRuns;
      const cols = { id: er.id, agentId: er.agentId };
      const [run] = await c.db.select(cols).from(er).where(eq(er.id, i.params.id)).limit(1);
      if (!run) fail('NOT_FOUND', EVAL_RUN_MISSING_MESSAGE);
      await authzAg(c, run.agentId, 'eval.read', 'eval.manage');
      if (await ev.cancelEvalRun(c.db, i.params.id)) await audit(c, 'run.cancelled', i.params.id);
      return { ok: true as const };
    }),
    compare: os.runs.compare.handler(async ({ input: { params: p, query: q }, context: c }) => {
      if (p.id === q.head) fail('INVALID_INPUT', '不能把评估运行与自身对比');
      const cmp = (await ev.getComparison(c.db, p.id, q.head)) ?? fail('NOT_FOUND', EVAL_RUN_MISSING_MESSAGE);
      await authzAg(c, cmp.baseRun.agentId, 'eval.read');
      await authzAg(c, cmp.headRun.agentId, 'eval.read');
      if (cmp.baseRun.agentId !== cmp.headRun.agentId) fail('INVALID_INPUT', '只能对比同一智能体的评估运行');
      if (cmp.baseRun.status === 'running' || cmp.headRun.status === 'running')
        fail('EVAL_RUN_IN_PROGRESS', '评估运行尚未结束，无法对比');
      return { baseRun: isoDates(cmp.baseRun), headRun: isoDates(cmp.headRun), rows: cmp.rows };
    }),
    detail: os.runs.detail.handler(async ({ input: i, context: c }) => {
      const d = (await ev.getRunDetail(c.db, i.params.id)) ?? fail('NOT_FOUND', EVAL_RUN_MISSING_MESSAGE);
      await authzAg(c, d.evalRun.agentId, 'eval.read');
      return { ...d, evalRun: isoDates(d.evalRun) };
    }),
  },
});
