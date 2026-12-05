import {
  AGENT_SELECTION_MISSING_MESSAGE,
  compareResults,
  type EvalComparisonRow,
  type EvalComparisonStatus,
  type EvalResultRow,
  fail,
  messageText,
  type StoredEvalResult,
  toPublicResult,
} from '@agentport/core';
import type {
  AccessFilter,
  AgentDefinition,
  AgentResourceVersions,
  EvalDataset,
  EvalDatasetImportResult,
} from '@agentport/shared';
import { and, asc, desc, eq, inArray, isNotNull, isNull, type SQL, sql } from 'drizzle-orm';
import type { Database, DbHandle } from '../client.js';
import { newId } from '../id.js';
import {
  agentRuns,
  agents,
  conversations,
  type EvalCaseSnapshot,
  evalCases,
  evalResults,
  evalRuns,
  messages,
  runFeedback,
} from '../schema.js';
import { maintainedAgentScopeWhere, ownerScopeWhere } from './access.js';
import {
  assertDefinitionResources,
  getAgentVersion,
  latestAgentVersion,
  loadLiveDefinition,
} from './agents.js';
import {
  deleteById,
  getById,
  insertOne,
  isPgCode,
  keysetPage,
  listKeyset,
  listRows,
  type PatchOf,
  patchFields,
  updateById,
  updateExists,
} from './crud.js';

export type EvalCase = typeof evalCases.$inferSelect;
export type EvalRunSummary = Pick<
  typeof evalRuns.$inferSelect,
  | 'id'
  | 'agentId'
  | 'agentVersion'
  | 'resourceVersions'
  | 'status'
  | 'total'
  | 'passed'
  | 'error'
  | 'createdAt'
  | 'finishedAt'
>;
export type { EvalComparisonRow, EvalComparisonStatus, EvalResultRow };

const caseFilters = (access: AccessFilter, agentId?: string): (SQL | undefined)[] => [
  maintainedAgentScopeWhere(access, evalCases.agentId),
  agentId !== undefined ? eq(evalCases.agentId, agentId) : undefined,
];

export const listCases = (
  db: Database,
  access: AccessFilter,
  opts: { agentId?: string | undefined; cursor?: string | undefined; limit: number },
) =>
  listKeyset(db, evalCases, {
    cursor: opts.cursor,
    limit: opts.limit,
    where: caseFilters(access, opts.agentId),
  });

export const listAllCases = (db: Database, access: AccessFilter, agentId?: string) =>
  listRows(db, evalCases, {
    where: caseFilters(access, agentId),
    orderBy: [desc(evalCases.createdAt), desc(evalCases.id)],
  });

export const getCase = (db: Database, id: string) => getById(db, evalCases, id);

export const createCase = (
  db: DbHandle,
  id: string,
  input: Omit<typeof evalCases.$inferInsert, 'id' | 'createdAt'>,
) => insertOne(db, evalCases, { id, ...input });

export function importCases(
  db: Database,
  agentId: string,
  cases: EvalDataset['cases'],
  createdBy: string,
): Promise<EvalDatasetImportResult> {
  return db.transaction(async (tx) => {
    const [agent] = await tx
      .select({ id: agents.id })
      .from(agents)
      .where(eq(agents.id, agentId))
      .for('update');
    if (!agent) fail('NOT_FOUND', AGENT_SELECTION_MISSING_MESSAGE);
    const existing = await tx
      .select({ name: evalCases.name })
      .from(evalCases)
      .where(
        and(
          eq(evalCases.agentId, agentId),
          inArray(
            evalCases.name,
            cases.map((c) => c.name),
          ),
        ),
      );
    const taken = new Set(existing.map((r) => r.name));
    const rows: (typeof evalCases.$inferInsert)[] = [];
    const warnings: string[] = [];
    let skipped = 0;
    for (const c of cases) {
      if (taken.has(c.name)) {
        skipped += 1;
        warnings.push(`用例「${c.name}」已存在，已跳过`);
        continue;
      }
      taken.add(c.name);
      rows.push({ id: newId('evalCase'), agentId, createdBy, ...c });
    }
    if (rows.length > 0) await tx.insert(evalCases).values(rows);
    return { imported: rows.length, skipped, warnings };
  });
}

export async function sampleProductionRuns(
  db: Database,
  opts: { agentId: string; limit: number; access: AccessFilter },
) {
  const rows = await db
    .select({
      runId: agentRuns.id,
      conversationId: agentRuns.conversationId,
      title: conversations.title,
      endedAt: agentRuns.endedAt,
      initiatedBy: agentRuns.initiatedBy,
    })
    .from(agentRuns)
    .innerJoin(conversations, eq(conversations.id, agentRuns.conversationId))
    .where(
      and(
        eq(agentRuns.agentId, opts.agentId),
        eq(agentRuns.status, 'succeeded'),
        eq(agentRuns.trigger, 'chat'),
        isNull(agentRuns.evalRunId),
        isNull(agentRuns.channelId),
        isNull(agentRuns.definitionSnapshot),
        isNotNull(agentRuns.endedAt),
        sql`${agentRuns.id} not in (select ${evalCases.sourceRunId} from ${evalCases} where ${evalCases.sourceRunId} is not null)`,
        sql`${agentRuns.id} not in (select ${runFeedback.runId} from ${runFeedback} where ${runFeedback.evalCaseId} is not null)`,
        ownerScopeWhere(agentRuns.initiatedBy, opts.access),
      ),
    )
    .orderBy(desc(agentRuns.endedAt))
    .limit(200);
  const prompts = new Map<string, string>();
  if (rows.length > 0) {
    const msgs = await db
      .selectDistinctOn([messages.runId], { runId: messages.runId, content: messages.content })
      .from(messages)
      .where(
        and(
          inArray(
            messages.runId,
            rows.map((r) => r.runId),
          ),
          eq(messages.role, 'user'),
        ),
      )
      .orderBy(asc(messages.runId), asc(messages.createdAt), asc(messages.id));
    for (const m of msgs) {
      if (m.runId === null) continue;
      const text = messageText(m.content);
      if (text?.trim()) prompts.set(m.runId, text.slice(0, 20_000));
    }
  }
  const eligible = rows.filter((r) => prompts.has(r.runId));
  for (let i = eligible.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const a = eligible[i];
    const b = eligible[j];
    if (a && b) [eligible[i], eligible[j]] = [b, a];
  }
  return eligible.slice(0, opts.limit).flatMap((r) => {
    const prompt = prompts.get(r.runId);
    return prompt === undefined || r.endedAt === null
      ? []
      : [
          {
            ...r,
            endedAt: r.endedAt,
            title: r.title.trim() || `运行 ${r.runId.slice(-8)}`,
            prompt,
          },
        ];
  });
}

export const updateCase = (
  db: Database,
  id: string,
  patch: PatchOf<
    Pick<
      typeof evalCases.$inferInsert,
      'name' | 'prompt' | 'expectation' | 'judgeMode' | 'expectedTools' | 'forbiddenTools'
    >
  >,
) => {
  const set = patchFields(patch);
  return Object.keys(set).length === 0 ? getCase(db, id) : updateById(db, evalCases, id, set);
};

export const deleteCase = (db: Database, id: string) => deleteById(db, evalCases, id);

export const createEvalRun = (
  db: DbHandle,
  input: {
    id: string;
    agentId: string;
    total: number;
    createdBy: string;
    caseSnapshot?: EvalCaseSnapshot[];
    agentVersion?: number | null;
    definitionSnapshot?: AgentDefinition | null;
    resourceVersions?: AgentResourceVersions | null;
  },
) => insertOne(db, evalRuns, input);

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
      const [agent] = await tx
        .select({ id: agents.id, publishedVersion: agents.publishedVersion })
        .from(agents)
        .where(eq(agents.id, agentId))
        .for('update');
      if (!agent) fail('NOT_FOUND', AGENT_SELECTION_MISSING_MESSAGE);
      const cases = await listRows(tx, evalCases, {
        where: [eq(evalCases.agentId, agentId)],
        orderBy: [asc(evalCases.createdAt), asc(evalCases.id)],
      });
      if (cases.length === 0) fail('INVALID_INPUT', '该智能体还没有用例');
      const running = await tx
        .select({ id: evalRuns.id })
        .from(evalRuns)
        .where(and(eq(evalRuns.agentId, agentId), eq(evalRuns.status, 'running')))
        .limit(1);
      if (running.length > 0) return undefined;
      const def =
        target === 'draft'
          ? await loadLiveDefinition(tx, agentId)
          : agent.publishedVersion === null
            ? null
            : ((await getAgentVersion(tx, agentId, agent.publishedVersion))?.definition ?? null);
      if (target === 'draft' && def) await assertDefinitionResources(tx, def);
      const agentVersion =
        target === 'draft' ? await latestAgentVersion(tx, agentId) : agent.publishedVersion;
      const [created] = await tx
        .insert(evalRuns)
        .values({
          id: newId('evalRun'),
          agentId,
          createdBy,
          total: cases.length,
          caseSnapshot: cases.map(
            ({ id, name, prompt, expectation, judgeMode, expectedTools, forbiddenTools }) => ({
              id,
              name,
              prompt,
              expectation,
              judgeMode,
              ...(expectedTools === null ? {} : { expectedTools }),
              ...(forbiddenTools === null ? {} : { forbiddenTools }),
            }),
          ),
          agentVersion,
          definitionSnapshot: def,
          resourceVersions: def && {
            servers: pickRes(def.resources.servers),
            skills: pickRes(def.resources.skills),
            plugins: pickRes(def.resources.plugins),
            subAgents: pickRes(def.resources.subAgents),
            runtimeEnvironment: def.resources.runtimeEnvironment,
          },
        })
        .returning();
      return created;
    });
  } catch (err) {
    if (!isPgCode(err, '23505')) throw err;
    return undefined;
  }
}

export const failUnclaimedEvalRun = (db: Database, id: string, error: string) =>
  updateExists(
    db,
    evalRuns,
    { status: 'failed', error, finishedAt: new Date() },
    eq(evalRuns.id, id),
    eq(evalRuns.status, 'running'),
    isNull(evalRuns.claimedAt),
  );

export const claimEvalRun = (db: Database, id: string) =>
  updateExists(
    db,
    evalRuns,
    { claimedAt: new Date() },
    eq(evalRuns.id, id),
    isNull(evalRuns.claimedAt),
    eq(evalRuns.status, 'running'),
  );

export const getEvalRun = (db: Database, id: string) => getById(db, evalRuns, id);

export async function finishEvalRun(
  db: DbHandle,
  id: string,
  result: { status: 'succeeded' | 'failed'; passed: number; error?: string | null },
): Promise<void> {
  await db
    .update(evalRuns)
    .set({ ...result, finishedAt: new Date() })
    .where(and(eq(evalRuns.id, id), eq(evalRuns.status, 'running')));
}

export const cancelEvalRun = (db: Database, id: string) =>
  updateExists(
    db,
    evalRuns,
    { status: 'cancelled', finishedAt: new Date() },
    eq(evalRuns.id, id),
    eq(evalRuns.status, 'running'),
  );

export const failEvalRun = (db: Database, id: string, error: string) =>
  updateExists(
    db,
    evalRuns,
    { status: 'failed', error, finishedAt: new Date() },
    eq(evalRuns.id, id),
    eq(evalRuns.status, 'running'),
  );

export const listRuns = (
  db: Database,
  opts: { agentId?: string; cursor?: string; limit: number; access: AccessFilter },
) =>
  keysetPage(db, {
    table: evalRuns,
    cursor: opts.cursor,
    limit: opts.limit,
    where: [
      maintainedAgentScopeWhere(opts.access, evalRuns.agentId),
      opts.agentId !== undefined ? eq(evalRuns.agentId, opts.agentId) : undefined,
    ],
    load: ({ where, limit }) =>
      db
        .select({
          id: evalRuns.id,
          agentId: evalRuns.agentId,
          agentVersion: evalRuns.agentVersion,
          resourceVersions: evalRuns.resourceVersions,
          status: evalRuns.status,
          total: evalRuns.total,
          passed: evalRuns.passed,
          error: evalRuns.error,
          createdAt: evalRuns.createdAt,
          finishedAt: evalRuns.finishedAt,
        })
        .from(evalRuns)
        .where(where)
        .orderBy(desc(evalRuns.createdAt), desc(evalRuns.id))
        .limit(limit),
  });

export async function addResult(
  db: DbHandle,
  input: {
    id: string;
    evalRunId: string;
    caseId: string;
    caseSnapshot?: EvalCaseSnapshot;
    runId: string | null;
    passed: boolean;
    output: string;
    judgeReason?: string | null;
  },
  opts: { recordProgress?: boolean } = {},
): Promise<void> {
  await db.transaction(async (tx) => {
    if (opts.recordProgress) {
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
    if (opts.recordProgress && inserted.length > 0 && input.passed) {
      await tx
        .update(evalRuns)
        .set({ passed: sql`${evalRuns.passed} + 1` })
        .where(eq(evalRuns.id, input.evalRunId));
    }
  });
}

function selectRunResults(
  db: Database,
  runId: string,
  limit?: number,
): Promise<StoredEvalResult[]> {
  const q = db
    .select({
      id: evalResults.id,
      caseId: evalResults.caseId,
      caseSnapshot: evalResults.caseSnapshot,
      name: sql<string>`coalesce(${evalResults.caseSnapshot}->>'name', ${evalCases.name}, 'Deleted case')`,
      prompt: sql<string>`coalesce(${evalResults.caseSnapshot}->>'prompt', ${evalCases.prompt}, '')`,
      expectation: sql<string>`coalesce(${evalResults.caseSnapshot}->>'expectation', ${evalCases.expectation}, '')`,
      passed: evalResults.passed,
      output: evalResults.output,
      judgeReason: evalResults.judgeReason,
      runId: evalResults.runId,
    })
    .from(evalResults)
    .leftJoin(evalCases, eq(evalCases.id, evalResults.caseId))
    .where(eq(evalResults.evalRunId, runId))
    .orderBy(asc(evalResults.createdAt), asc(evalResults.id));
  return limit === undefined ? q : q.limit(limit);
}

export async function getRunDetail(db: Database, id: string, limit?: number) {
  const evalRun = await getEvalRun(db, id);
  return (
    evalRun && { evalRun, results: (await selectRunResults(db, id, limit)).map(toPublicResult) }
  );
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
