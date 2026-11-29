import {
  AGENT_SELECTION_MISSING_MESSAGE,
  compareResults,
  fail,
  messageText,
  toPublicResult,
} from '@agentport/core';
import type { AccessFilter, EvalDataset, EvalDatasetImportResult } from '@agentport/shared';
import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  inArray,
  isNotNull,
  isNull,
  type SQL,
  sql,
} from 'drizzle-orm';
import type { Database, DbHandle } from '../client.js';
import { newId } from '../id.js';
import * as s from '../schema.js';
import { maintainedAgentScopeWhere, ownerScopeWhere } from './access.js';
import { assertDefinitionResources, getAgentVersion, latestAgentVersion } from './agent-configs.js';
import { loadLiveDefinition } from './agents.js';
import * as c from './crud.js';
import { type CursorPage, keysetQueryPage } from './pagination.js';
import { isPgCode } from './pg-errors.js';

export type EvalCase = typeof s.evalCases.$inferSelect;
export type EvalRunSummary = Omit<
  typeof s.evalRuns.$inferSelect,
  'caseSnapshot' | 'definitionSnapshot' | 'createdBy' | 'claimedAt'
>;

const SAMPLE_WINDOW = 200;
const caseFilters = (access: AccessFilter, agentId?: string) => [
  maintainedAgentScopeWhere(access, s.evalCases.agentId),
  c.eqIf(s.evalCases.agentId, agentId),
];
const pickRefs = (items: Array<{ id: string; name: string; updatedAt: string }>) =>
  items.map(({ id, name, updatedAt }) => ({ id, name, updatedAt }));

export const listCases = (
  db: Database,
  access: AccessFilter,
  options: { agentId?: string | undefined; cursor?: string | undefined; limit: number },
) =>
  keysetQueryPage(db, {
    table: s.evalCases,
    cursor: options.cursor,
    limit: options.limit,
    where: caseFilters(access, options.agentId),
  });

export const listAllCases = (db: Database, access: AccessFilter, agentId?: string) =>
  c.listWhere(
    db,
    s.evalCases,
    c.whereAll(...caseFilters(access, agentId)),
    desc(s.evalCases.createdAt),
    desc(s.evalCases.id),
  );

export const getCase = (db: Database, id: string) => c.getById(db, s.evalCases, id);

export const createCase = (
  db: DbHandle,
  id: string,
  input: Omit<typeof s.evalCases.$inferInsert, 'id' | 'createdAt' | 'updatedAt'>,
) => c.insertRow(db, s.evalCases, { id, ...input }, 'eval case');

export function importCases(
  db: Database,
  agentId: string,
  cases: EvalDataset['cases'],
  createdBy: string,
): Promise<EvalDatasetImportResult> {
  const warnings: string[] = [];
  return db.transaction(async (tx) => {
    if (!(await c.lockById(tx, s.agents, agentId)))
      fail('NOT_FOUND', AGENT_SELECTION_MISSING_MESSAGE);
    const existing = await tx
      .select({ name: s.evalCases.name })
      .from(s.evalCases)
      .where(
        and(
          eq(s.evalCases.agentId, agentId),
          inArray(
            s.evalCases.name,
            cases.map((item) => item.name),
          ),
        ),
      );
    const taken = new Set(existing.map((r) => r.name));
    const rows: Array<typeof s.evalCases.$inferInsert> = [];
    let skipped = 0;
    for (const item of cases) {
      if (taken.has(item.name)) {
        skipped += 1;
        warnings.push(`用例「${item.name}」已存在，已跳过`);
        continue;
      }
      taken.add(item.name);
      rows.push({ id: newId('evalCase'), agentId, createdBy, ...item });
    }
    if (rows.length > 0) await tx.insert(s.evalCases).values(rows);
    return { imported: rows.length, skipped, warnings };
  });
}

export async function sampleProductionRuns(
  db: Database,
  options: { agentId: string; limit: number; access: AccessFilter },
) {
  const ar = s.agentRuns;
  const linkedCaseRuns = sql`select ${s.evalCases.sourceRunId} from ${s.evalCases} where ${s.evalCases.sourceRunId} is not null`;
  const linkedFeedbackRuns = sql`select ${s.runFeedback.runId} from ${s.runFeedback} where ${s.runFeedback.evalCaseId} is not null`;
  const rows = await db
    .select({
      runId: ar.id,
      conversationId: ar.conversationId,
      title: s.conversations.title,
      endedAt: ar.endedAt,
      initiatedBy: ar.initiatedBy,
    })
    .from(ar)
    .innerJoin(s.conversations, eq(s.conversations.id, ar.conversationId))
    .where(
      c.whereAll(
        eq(ar.agentId, options.agentId),
        eq(ar.status, 'succeeded'),
        eq(ar.trigger, 'chat'),
        isNull(ar.evalRunId),
        isNull(ar.channelId),
        isNull(ar.definitionSnapshot),
        isNotNull(ar.endedAt),
        sql`${ar.id} not in (${linkedCaseRuns})`,
        sql`${ar.id} not in (${linkedFeedbackRuns})`,
        ownerScopeWhere(ar.initiatedBy, options.access),
      ),
    )
    .orderBy(desc(ar.endedAt))
    .limit(SAMPLE_WINDOW);
  const prompts = new Map<string, string>();
  if (rows.length > 0) {
    const userMessages = await db
      .selectDistinctOn([s.messages.runId], {
        runId: s.messages.runId,
        content: s.messages.content,
      })
      .from(s.messages)
      .where(
        and(
          inArray(
            s.messages.runId,
            rows.map((r) => r.runId),
          ),
          eq(s.messages.role, 'user'),
        ),
      )
      .orderBy(asc(s.messages.runId), asc(s.messages.createdAt), asc(s.messages.id));
    for (const m of userMessages) {
      if (m.runId === null) continue;
      const text = messageText(m.content);
      if (text !== null && text.trim() !== '') prompts.set(m.runId, text.slice(0, 20_000));
    }
  }
  const eligible = rows.filter((row) => prompts.has(row.runId));
  for (let i = eligible.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const current = eligible[i];
    const target = eligible[j];
    if (current !== undefined && target !== undefined) {
      eligible[i] = target;
      eligible[j] = current;
    }
  }
  return eligible.slice(0, options.limit).flatMap((row) => {
    const prompt = prompts.get(row.runId);
    return prompt === undefined || row.endedAt === null
      ? []
      : [
          {
            runId: row.runId,
            conversationId: row.conversationId,
            title: row.title.trim() || `运行 ${row.runId.slice(-8)}`,
            prompt,
            endedAt: row.endedAt,
            initiatedBy: row.initiatedBy,
          },
        ];
  });
}

export const updateCase = (
  db: Database,
  id: string,
  patch: {
    [K in keyof Pick<
      EvalCase,
      'name' | 'prompt' | 'expectation' | 'judgeMode' | 'expectedTools' | 'forbiddenTools'
    >]?: EvalCase[K] | undefined;
  },
) => {
  const clean = c.definedPatch(patch);
  return Object.keys(clean).length === 0
    ? getCase(db, id)
    : c.updateById(db, s.evalCases, id, clean);
};

export const deleteCase = (db: Database, id: string) => c.deleteById(db, s.evalCases, id);

export const createEvalRun = (
  db: DbHandle,
  input: typeof s.evalRuns.$inferInsert & { total: number },
) => c.insertRow(db, s.evalRuns, input, 'eval run');

export async function startRun(
  db: Database,
  agentId: string,
  createdBy: string,
  target: 'published' | 'draft' = 'published',
) {
  try {
    return await db.transaction(async (tx) => {
      const lockedAgent = await c.lockById(tx, s.agents, agentId);
      if (!lockedAgent) fail('NOT_FOUND', AGENT_SELECTION_MISSING_MESSAGE);
      const { id, name, prompt, expectation, judgeMode, expectedTools, forbiddenTools } =
        s.evalCases;
      const cases = await tx
        .select({ id, name, prompt, expectation, judgeMode, expectedTools, forbiddenTools })
        .from(s.evalCases)
        .where(eq(s.evalCases.agentId, agentId))
        .orderBy(asc(s.evalCases.createdAt), asc(s.evalCases.id));
      if (cases.length === 0) fail('INVALID_INPUT', '该智能体还没有用例');
      if (
        await c.existsWhere(
          tx,
          s.evalRuns,
          and(eq(s.evalRuns.agentId, agentId), eq(s.evalRuns.status, 'running')),
        )
      )
        return undefined;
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
        .insert(s.evalRuns)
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

const updateRunningEvalRun = (
  db: DbHandle,
  id: string,
  set: Partial<typeof s.evalRuns.$inferInsert>,
  extraWhere?: SQL,
) =>
  c.updateAny(
    db,
    s.evalRuns,
    c.whereAll(eq(s.evalRuns.id, id), eq(s.evalRuns.status, 'running'), extraWhere),
    set,
  );

export const failUnclaimedEvalRun = (db: Database, id: string, error: string) =>
  updateRunningEvalRun(
    db,
    id,
    { status: 'failed', error, finishedAt: new Date() },
    isNull(s.evalRuns.claimedAt),
  );
export const claimEvalRun = (db: Database, id: string) =>
  updateRunningEvalRun(db, id, { claimedAt: new Date() }, isNull(s.evalRuns.claimedAt));
export const getEvalRun = (db: Database, id: string) => c.getById(db, s.evalRuns, id);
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
): Promise<CursorPage<EvalRunSummary> | null> {
  const {
    caseSnapshot: _c,
    definitionSnapshot: _d,
    createdBy: _cb,
    claimedAt: _cl,
    ...columns
  } = getTableColumns(s.evalRuns);
  return keysetQueryPage(db, {
    table: s.evalRuns,
    cursor: options.cursor,
    limit: options.limit,
    where: [
      maintainedAgentScopeWhere(options.access, s.evalRuns.agentId),
      c.eqIf(s.evalRuns.agentId, options.agentId),
    ],
    columns,
  });
}

export async function addResult(
  db: DbHandle,
  input: typeof s.evalResults.$inferInsert & { caseId: string; runId: string | null },
  options: { recordProgress?: boolean } = {},
) {
  await db.transaction(async (tx) => {
    if (options.recordProgress) {
      const [batch] = await tx
        .select({ status: s.evalRuns.status })
        .from(s.evalRuns)
        .where(eq(s.evalRuns.id, input.evalRunId))
        .for('update');
      if (batch?.status !== 'running') return;
    }
    const [locked] = await tx
      .select({ id: s.evalCases.id })
      .from(s.evalCases)
      .where(eq(s.evalCases.id, input.caseId))
      .limit(1)
      .for('key share');
    const inserted = await tx
      .insert(s.evalResults)
      .values({
        ...input,
        caseId: locked ? input.caseId : null,
        caseSnapshot: input.caseSnapshot ?? null,
      })
      .onConflictDoNothing()
      .returning({ id: s.evalResults.id });
    if (options.recordProgress && inserted.length > 0 && input.passed) {
      await tx
        .update(s.evalRuns)
        .set({ passed: sql`${s.evalRuns.passed} + 1` })
        .where(eq(s.evalRuns.id, input.evalRunId));
    }
  });
}

function selectRunResults(db: Database, runId: string, limit?: number) {
  const er = s.evalResults;
  const query = db
    .select({
      id: er.id,
      caseId: er.caseId,
      caseSnapshot: er.caseSnapshot,
      name: sql<string>`coalesce(${er.caseSnapshot}->>'name', ${s.evalCases.name}, 'Deleted case')`,
      prompt: sql<string>`coalesce(${er.caseSnapshot}->>'prompt', ${s.evalCases.prompt}, '')`,
      expectation: sql<string>`coalesce(${er.caseSnapshot}->>'expectation', ${s.evalCases.expectation}, '')`,
      passed: er.passed,
      output: er.output,
      judgeReason: er.judgeReason,
      runId: er.runId,
    })
    .from(er)
    .leftJoin(s.evalCases, eq(s.evalCases.id, er.caseId))
    .where(eq(er.evalRunId, runId))
    .orderBy(asc(er.createdAt), asc(er.id));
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
