import {
  AGENT_SELECTION_MISSING_MESSAGE,
  compareResults,
  type EvalComparisonRow,
  type EvalComparisonStatus,
  type EvalResultRow,
  fail,
  toPublicResult,
} from '@agentport/core';
import type { AccessFilter } from '@agentport/shared';
import { and, asc, eq, getTableColumns, isNull, type SQL, sql } from 'drizzle-orm';
import type { Database, DbHandle } from '../../client.js';
import { newId } from '../../id.js';
import { agents, evalCases, evalResults, evalRuns } from '../../schema.js';
import { maintainedAgentScopeWhere } from '../access.js';
import { loadLiveDefinition } from '../agent-definitions.js';
import {
  assertDefinitionResources,
  getAgentVersion,
  latestAgentVersion,
} from '../agent-versions.js';
import { existsWhere, getById, insertOne } from '../crud.js';
import { type CursorPage, keysetQueryPage } from '../pagination.js';
import { isPgCode } from '../pg-errors.js';
import { eqIf, whereAll } from '../query-helpers.js';

export type { EvalComparisonRow, EvalComparisonStatus, EvalResultRow };
export type EvalRun = typeof evalRuns.$inferSelect;
export type EvalRunSummary = Omit<
  EvalRun,
  'caseSnapshot' | 'definitionSnapshot' | 'createdBy' | 'claimedAt'
>;
export type EvalRunPage = CursorPage<EvalRunSummary>;

const pickRefs = (items: Array<{ id: string; name: string; updatedAt: string }>) =>
  items.map(({ id, name, updatedAt }) => ({ id, name, updatedAt }));

export const createEvalRun = async (
  db: DbHandle,
  input: typeof evalRuns.$inferInsert & { total: number },
) => insertOne(await db.insert(evalRuns).values(input).returning(), 'eval run');

export async function startRun(
  db: Database,
  agentId: string,
  createdBy: string,
  target: 'published' | 'draft' = 'published',
): Promise<EvalRun | undefined> {
  try {
    return await db.transaction(async (tx) => {
      const [lockedAgent] = await tx
        .select({ id: agents.id, publishedVersion: agents.publishedVersion })
        .from(agents)
        .where(eq(agents.id, agentId))
        .for('update');
      if (!lockedAgent) fail('NOT_FOUND', AGENT_SELECTION_MISSING_MESSAGE);
      const { id, name, prompt, expectation, judgeMode, expectedTools, forbiddenTools } = evalCases;
      const cases = await tx
        .select({ id, name, prompt, expectation, judgeMode, expectedTools, forbiddenTools })
        .from(evalCases)
        .where(eq(evalCases.agentId, agentId))
        .orderBy(asc(evalCases.createdAt), asc(evalCases.id));
      if (cases.length === 0) fail('INVALID_INPUT', '该智能体还没有用例');
      if (
        await existsWhere(
          tx,
          evalRuns,
          and(eq(evalRuns.agentId, agentId), eq(evalRuns.status, 'running')),
        )
      ) {
        return undefined;
      }
      const definition =
        target === 'draft'
          ? await loadLiveDefinition(tx, agentId)
          : lockedAgent.publishedVersion === null
            ? null
            : ((await getAgentVersion(tx, agentId, lockedAgent.publishedVersion))?.definition ??
              null);
      if (target === 'draft' && definition) await assertDefinitionResources(tx, definition);
      const agentVersion =
        target === 'draft' ? await latestAgentVersion(tx, agentId) : lockedAgent.publishedVersion;
      const r = definition?.resources;
      const [created] = await tx
        .insert(evalRuns)
        .values({
          id: newId('evalRun'),
          agentId,
          createdBy,
          total: cases.length,
          caseSnapshot: cases.map(({ expectedTools: et, forbiddenTools: ft, ...rest }) => ({
            ...rest,
            ...(et === null ? {} : { expectedTools: et }),
            ...(ft === null ? {} : { forbiddenTools: ft }),
          })),
          agentVersion,
          definitionSnapshot: definition,
          resourceVersions: r
            ? {
                servers: pickRefs(r.servers),
                skills: pickRefs(r.skills),
                plugins: pickRefs(r.plugins),
                subAgents: pickRefs(r.subAgents),
                runtimeEnvironment: r.runtimeEnvironment,
              }
            : null,
        })
        .returning();
      return created;
    });
  } catch (err) {
    if (!isPgCode(err, '23505')) throw err;
    return undefined;
  }
}

async function updateRunningEvalRun(
  db: DbHandle,
  id: string,
  set: Partial<typeof evalRuns.$inferInsert>,
  extraWhere?: SQL,
) {
  const rows = await db
    .update(evalRuns)
    .set(set)
    .where(whereAll(eq(evalRuns.id, id), eq(evalRuns.status, 'running'), extraWhere))
    .returning({ id: evalRuns.id });
  return rows.length > 0;
}

export const failUnclaimedEvalRun = (db: Database, id: string, error: string) =>
  updateRunningEvalRun(
    db,
    id,
    { status: 'failed', error, finishedAt: new Date() },
    isNull(evalRuns.claimedAt),
  );
export const claimEvalRun = (db: Database, id: string) =>
  updateRunningEvalRun(db, id, { claimedAt: new Date() }, isNull(evalRuns.claimedAt));
export const getEvalRun = (db: Database, id: string) => getById(db, evalRuns, id);
export const finishEvalRun = (
  db: DbHandle,
  id: string,
  result: { status: 'succeeded' | 'failed'; passed: number; error?: string | null },
) => updateRunningEvalRun(db, id, { ...result, finishedAt: new Date() }).then(() => undefined);
export const cancelEvalRun = (db: Database, id: string) =>
  updateRunningEvalRun(db, id, { status: 'cancelled', finishedAt: new Date() });
export const failEvalRun = (db: Database, id: string, error: string) =>
  updateRunningEvalRun(db, id, { status: 'failed', error, finishedAt: new Date() });

export function listRuns(
  db: Database,
  options: { agentId?: string; cursor?: string; limit: number; access: AccessFilter },
): Promise<EvalRunPage | null> {
  const {
    caseSnapshot: _c,
    definitionSnapshot: _d,
    createdBy: _cb,
    claimedAt: _cl,
    ...columns
  } = getTableColumns(evalRuns);
  return keysetQueryPage(db, {
    table: evalRuns,
    cursor: options.cursor,
    limit: options.limit,
    where: [
      maintainedAgentScopeWhere(options.access, evalRuns.agentId),
      eqIf(evalRuns.agentId, options.agentId),
    ],
    columns,
  });
}

export async function addResult(
  db: DbHandle,
  input: typeof evalResults.$inferInsert & { caseId: string; runId: string | null },
  options: { recordProgress?: boolean } = {},
) {
  await db.transaction(async (tx) => {
    if (options.recordProgress) {
      const [batch] = await tx
        .select({ status: evalRuns.status })
        .from(evalRuns)
        .where(eq(evalRuns.id, input.evalRunId))
        .for('update');
      if (batch?.status !== 'running') return;
    }
    const [locked] = await tx
      .select({ id: evalCases.id })
      .from(evalCases)
      .where(eq(evalCases.id, input.caseId))
      .limit(1)
      .for('key share');
    const inserted = await tx
      .insert(evalResults)
      .values({
        ...input,
        caseId: locked ? input.caseId : null,
        caseSnapshot: input.caseSnapshot ?? null,
      })
      .onConflictDoNothing()
      .returning({ id: evalResults.id });
    if (options.recordProgress && inserted.length > 0 && input.passed) {
      await tx
        .update(evalRuns)
        .set({ passed: sql`${evalRuns.passed} + 1` })
        .where(eq(evalRuns.id, input.evalRunId));
    }
  });
}

function selectRunResults(db: Database, runId: string, limit?: number) {
  const { id, caseId, caseSnapshot, passed, output, judgeReason, runId: resultRunId } = evalResults;
  const query = db
    .select({
      id,
      caseId,
      caseSnapshot,
      name: sql<string>`coalesce(${evalResults.caseSnapshot}->>'name', ${evalCases.name}, 'Deleted case')`,
      prompt: sql<string>`coalesce(${evalResults.caseSnapshot}->>'prompt', ${evalCases.prompt}, '')`,
      expectation: sql<string>`coalesce(${evalResults.caseSnapshot}->>'expectation', ${evalCases.expectation}, '')`,
      passed,
      output,
      judgeReason,
      runId: resultRunId,
    })
    .from(evalResults)
    .leftJoin(evalCases, eq(evalCases.id, evalResults.caseId))
    .where(eq(evalResults.evalRunId, runId))
    .orderBy(asc(evalResults.createdAt), asc(evalResults.id));
  return limit === undefined ? query : query.limit(limit);
}

export async function getRunDetail(db: Database, id: string, limit?: number) {
  const evalRun = await getEvalRun(db, id);
  return evalRun
    ? { evalRun, results: (await selectRunResults(db, id, limit)).map(toPublicResult) }
    : null;
}

export async function getComparison(db: Database, baseId: string, headId: string) {
  const [baseRun, headRun] = await Promise.all([getEvalRun(db, baseId), getEvalRun(db, headId)]);
  if (!baseRun || !headRun) return null;
  const [baseResults, headResults] = await Promise.all([
    selectRunResults(db, baseId),
    selectRunResults(db, headId),
  ]);
  return { baseRun, headRun, rows: compareResults(baseResults, headResults) };
}
