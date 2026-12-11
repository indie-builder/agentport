import * as core from '@agentport/core';
import type * as SH from '@agentport/shared';
import * as D from 'drizzle-orm';

import type { Database, DbHandle } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import { maintainedAgentScopeWhere, ownerScopeWhere } from './access.js';
import { assertDefinitionResources, getAgentVersion, latestAgentVersion, loadLiveDefinition } from './agents.js';
import * as C from './crud.js';

const { and, asc, desc, eq, inArray, isNotNull, isNull, sql } = D;
const { agentRuns: ar, agents: ag, conversations: cv, messages: msg, runFeedback: rf } = S;
const { evalCases: ec, evalResults: er, evalRuns: erun } = S;
const [ecCrud, erunCrud] = [C.entityCrud(ec), C.entityCrud(erun)];

export type EvalCase = typeof ec.$inferSelect;

const caseFilters = (access: SH.AccessFilter, agentId?: string): (D.SQL | undefined)[] => [
  maintainedAgentScopeWhere(access, ec.agentId),
  C.optEq(ec.agentId, agentId),
];

export const listCases = (
  db: Database,
  access: SH.AccessFilter,
  opts: { agentId?: string | undefined; cursor?: string | undefined; limit: number },
) => ecCrud.page(db, { cursor: opts.cursor, limit: opts.limit, where: caseFilters(access, opts.agentId) });
export const listAllCases = (db: Database, access: SH.AccessFilter, agentId?: string) =>
  ecCrud.list(db, { where: caseFilters(access, agentId), orderBy: C.orderPair(ec.createdAt, ec.id) });
export const getCase = ecCrud.get;
export const deleteCase = ecCrud.del;
export const createCase = (db: DbHandle, id: string, input: Omit<typeof ec.$inferInsert, 'id' | 'createdAt'>) =>
  ecCrud.insert(db, { id, ...input });

export const updateCase = (
  db: Database,
  id: string,
  patch: C.PatchOf<
    Pick<typeof ec.$inferInsert, 'name' | 'prompt' | 'expectation' | 'judgeMode' | 'expectedTools' | 'forbiddenTools'>
  >,
) => {
  const set = C.patchFields(patch);
  return Object.keys(set).length === 0 ? getCase(db, id) : ecCrud.update(db, id, set);
};

export const importCases = (
  db: Database,
  agentId: string,
  cases: SH.EvalDataset['cases'],
  createdBy: string,
): Promise<SH.EvalDatasetImportResult> =>
  db.transaction(async (tx) => {
    if (!(await C.forUpd(tx, ag, eq(ag.id, agentId)))) core.fail('NOT_FOUND', core.AGENT_SELECTION_MISSING_MESSAGE);
    const names = cases.map((c) => c.name);
    const taken = new Set(
      await C.pluck(tx, ec, ec.name, { where: [eq(ec.agentId, agentId), inArray(ec.name, names)] }),
    );
    const rows: (typeof ec.$inferInsert)[] = [];
    const warnings: string[] = [];
    for (const c of cases) {
      if (taken.has(c.name)) warnings.push(`用例「${c.name}」已存在，已跳过`);
      else {
        taken.add(c.name);
        rows.push({ id: newId('evalCase'), agentId, createdBy, ...c });
      }
    }
    if (rows.length > 0) await tx.insert(ec).values(rows);
    return { imported: rows.length, skipped: warnings.length, warnings };
  });

export async function sampleProductionRuns(
  db: Database,
  opts: { agentId: string; limit: number; access: SH.AccessFilter },
) {
  const rows = await db
    .select({
      runId: ar.id,
      conversationId: ar.conversationId,
      title: cv.title,
      endedAt: ar.endedAt,
      initiatedBy: ar.initiatedBy,
    })
    .from(ar)
    .innerJoin(cv, eq(cv.id, ar.conversationId))
    .where(
      and(
        eq(ar.agentId, opts.agentId),
        eq(ar.status, 'succeeded'),
        eq(ar.trigger, 'chat'),
        isNull(ar.evalRunId),
        isNull(ar.channelId),
        isNull(ar.definitionSnapshot),
        isNotNull(ar.endedAt),
        sql`${ar.id} not in (select ${ec.sourceRunId} from ${ec} where ${ec.sourceRunId} is not null)`,
        sql`${ar.id} not in (select ${rf.runId} from ${rf} where ${rf.evalCaseId} is not null)`,
        ownerScopeWhere(ar.initiatedBy, opts.access),
      ),
    )
    .orderBy(desc(ar.endedAt))
    .limit(200);
  if (rows.length === 0) return [];
  const runIds = rows.map((r) => r.runId);
  const msgs = await db
    .selectDistinctOn([msg.runId], { runId: msg.runId, content: msg.content })
    .from(msg)
    .where(and(inArray(msg.runId, runIds), eq(msg.role, 'user')))
    .orderBy(asc(msg.runId), ...C.orderPair(msg.createdAt, msg.id, 'asc'));
  const prompts = new Map(
    msgs.flatMap((m) => {
      const text = m.runId !== null ? core.messageText(m.content) : null;
      return m.runId !== null && text?.trim() ? [[m.runId, text.slice(0, 20_000)] as const] : [];
    }),
  );
  const eligible = rows.filter((r) => prompts.has(r.runId));
  for (let i = eligible.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const [a, b] = [eligible[i], eligible[j]];
    if (a && b) [eligible[i], eligible[j]] = [b, a];
  }
  return eligible.slice(0, opts.limit).flatMap((r) => {
    const prompt = prompts.get(r.runId);
    return prompt === undefined || r.endedAt === null
      ? []
      : [{ ...r, endedAt: r.endedAt, title: r.title.trim() || `运行 ${r.runId.slice(-8)}`, prompt }];
  });
}

export const createEvalRun = (
  db: DbHandle,
  input: Omit<typeof erun.$inferInsert, 'status' | 'passed' | 'error' | 'claimedAt' | 'createdAt' | 'finishedAt'>,
) => erunCrud.insert(db, input);

const pickRes = <T extends { id: string; name: string; updatedAt: string }>(xs: T[]) =>
  xs.map(({ id, name, updatedAt }) => ({ id, name, updatedAt }));

export async function startRun(
  db: Database,
  agentId: string,
  createdBy: string,
  target: 'published' | 'draft' = 'published',
) {
  try {
    return await db.transaction(async (tx) => {
      const agent = await C.forUpd(tx, ag, eq(ag.id, agentId));
      if (!agent) core.fail('NOT_FOUND', core.AGENT_SELECTION_MISSING_MESSAGE);
      const cases = await ecCrud.list(tx, {
        where: [eq(ec.agentId, agentId)],
        orderBy: C.orderPair(ec.createdAt, ec.id, 'asc'),
      });
      if (cases.length === 0) core.fail('INVALID_INPUT', '该智能体还没有用例');
      if (await C.existsWhere(tx, erun, eq(erun.agentId, agentId), eq(erun.status, 'running'))) return undefined;
      const def =
        target === 'draft'
          ? await loadLiveDefinition(tx, agentId)
          : agent.publishedVersion === null
            ? null
            : ((await getAgentVersion(tx, agentId, agent.publishedVersion))?.definition ?? null);
      if (target === 'draft' && def) await assertDefinitionResources(tx, def);
      return erunCrud.insert(tx, {
        id: newId('evalRun'),
        agentId,
        createdBy,
        total: cases.length,
        caseSnapshot: cases.map((c) => ({
          ...C.pickCols(c, 'id', 'name', 'prompt', 'expectation', 'judgeMode'),
          ...(c.expectedTools === null ? {} : { expectedTools: c.expectedTools }),
          ...(c.forbiddenTools === null ? {} : { forbiddenTools: c.forbiddenTools }),
        })),
        agentVersion: target === 'draft' ? await latestAgentVersion(tx, agentId) : agent.publishedVersion,
        definitionSnapshot: def,
        resourceVersions: def && {
          servers: pickRes(def.resources.servers),
          skills: pickRes(def.resources.skills),
          plugins: pickRes(def.resources.plugins),
          subAgents: pickRes(def.resources.subAgents),
          runtimeEnvironment: def.resources.runtimeEnvironment,
        },
      });
    });
  } catch (err) {
    if (!C.isPgCode(err, '23505')) throw err;
    return undefined;
  }
}

const updateRunning = (
  db: DbHandle,
  id: string,
  set: Partial<typeof erun.$inferInsert>,
  ...extra: (D.SQL | undefined)[]
) => C.updateExists(db, erun, set, eq(erun.id, id), eq(erun.status, 'running'), ...extra);

export const failUnclaimedEvalRun = (db: Database, id: string, error: string) =>
  updateRunning(db, id, { status: 'failed', error, finishedAt: new Date() }, isNull(erun.claimedAt));
export const claimEvalRun = (db: Database, id: string) =>
  updateRunning(db, id, { claimedAt: new Date() }, isNull(erun.claimedAt));
export const getEvalRun = erunCrud.get;
export const finishEvalRun = async (
  db: DbHandle,
  id: string,
  result: { status: 'succeeded' | 'failed'; passed: number; error?: string | null },
): Promise<void> => {
  await updateRunning(db, id, { ...result, finishedAt: new Date() });
};
export const cancelEvalRun = (db: Database, id: string) =>
  updateRunning(db, id, { status: 'cancelled', finishedAt: new Date() });
export const failEvalRun = (db: Database, id: string, error: string) =>
  updateRunning(db, id, { status: 'failed', error, finishedAt: new Date() });

const evalRunCols = {
  ...C.pickCols(erun, 'id', 'agentId', 'agentVersion', 'resourceVersions', 'status'),
  ...C.pickCols(erun, 'total', 'passed', 'error', 'createdAt', 'finishedAt'),
};

export const listRuns = (
  db: Database,
  opts: { agentId?: string; cursor?: string; limit: number; access: SH.AccessFilter },
) =>
  C.keysetPage(db, {
    table: erun,
    cursor: opts.cursor,
    limit: opts.limit,
    where: [maintainedAgentScopeWhere(opts.access, erun.agentId), C.optEq(erun.agentId, opts.agentId)],
    load: ({ where, limit }) =>
      db
        .select(evalRunCols)
        .from(erun)
        .where(where)
        .orderBy(...C.orderPair(erun.createdAt, erun.id))
        .limit(limit),
  });

export const addResult = async (
  db: DbHandle,
  input: Omit<typeof er.$inferInsert, 'createdAt' | 'caseId' | 'caseSnapshot'> & {
    caseId: string;
    caseSnapshot?: S.EvalCaseSnapshot;
  },
  opts: { recordProgress?: boolean } = {},
): Promise<void> => {
  await db.transaction(async (tx) => {
    if (opts.recordProgress && (await erunCrud.lock(tx, input.evalRunId))?.status !== 'running') return;
    const [locked] = await tx.select({ id: ec.id }).from(ec).where(eq(ec.id, input.caseId)).limit(1).for('key share');
    const row = { ...input, caseId: locked ? input.caseId : null, caseSnapshot: input.caseSnapshot ?? null };
    const inserted = await C.insertIgnore(tx, er, row);
    if (opts.recordProgress && inserted && input.passed)
      await tx
        .update(erun)
        .set({ passed: sql`${erun.passed} + 1` })
        .where(eq(erun.id, input.evalRunId));
  });
};

function selectRunResults(db: Database, runId: string, limit?: number): Promise<core.StoredEvalResult[]> {
  const q = db
    .select({
      ...C.pickCols(er, 'id', 'caseId', 'caseSnapshot', 'passed', 'output', 'judgeReason', 'runId'),
      name: sql<string>`coalesce(${er.caseSnapshot}->>'name', ${ec.name}, 'Deleted case')`,
      prompt: sql<string>`coalesce(${er.caseSnapshot}->>'prompt', ${ec.prompt}, '')`,
      expectation: sql<string>`coalesce(${er.caseSnapshot}->>'expectation', ${ec.expectation}, '')`,
    })
    .from(er)
    .leftJoin(ec, eq(ec.id, er.caseId))
    .where(eq(er.evalRunId, runId))
    .orderBy(...C.orderPair(er.createdAt, er.id, 'asc'));
  return limit === undefined ? q : q.limit(limit);
}

export async function getRunDetail(db: Database, id: string, limit?: number) {
  const evalRun = await getEvalRun(db, id);
  return evalRun && { evalRun, results: (await selectRunResults(db, id, limit)).map(core.toPublicResult) };
}

export async function getComparison(db: Database, baseId: string, headId: string) {
  const [baseRun, headRun] = await Promise.all([getEvalRun(db, baseId), getEvalRun(db, headId)]);
  if (!baseRun || !headRun) return null;
  const [baseResults, headResults] = await Promise.all([selectRunResults(db, baseId), selectRunResults(db, headId)]);
  return { baseRun, headRun, rows: core.compareResults(baseResults, headResults) };
}
