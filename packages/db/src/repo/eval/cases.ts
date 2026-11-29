import { AGENT_SELECTION_MISSING_MESSAGE, fail } from '@agentport/core';
import type { AccessFilter, EvalDataset, EvalDatasetImportResult } from '@agentport/shared';
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { Database, DbHandle } from '../../client.js';
import { newId } from '../../id.js';
import {
  agentRuns,
  agents,
  conversations,
  evalCases,
  messages,
  runFeedback,
} from '../../schema.js';
import { maintainedAgentScopeWhere, ownerScopeWhere } from '../access.js';
import { messageText } from '../chat/messages.js';
import { deleteById, firstOrNull, getById, insertOne } from '../crud.js';
import { type CursorPage, keysetQueryPage } from '../pagination.js';
import { eqIf, whereAll } from '../query-helpers.js';

export type EvalCase = typeof evalCases.$inferSelect;

export interface EvalCaseInput {
  agentId: string;
  name: string;
  prompt: string;
  expectation: string;
  judgeMode: 'contains' | 'llm';
  expectedTools?: string[] | null | undefined;
  forbiddenTools?: string[] | null | undefined;
  sourceRunId?: string | null | undefined;
  createdBy: string;
}

export interface EvalCasePatch {
  name?: string | undefined;
  prompt?: string | undefined;
  expectation?: string | undefined;
  judgeMode?: 'contains' | 'llm' | undefined;
  expectedTools?: string[] | null | undefined;
  forbiddenTools?: string[] | null | undefined;
}

export interface EvalSampleCandidate {
  runId: string;
  conversationId: string;
  title: string;
  prompt: string;
  endedAt: Date;
  initiatedBy: string | null;
}

const SAMPLE_WINDOW = 200;
const caseFilters = (access: AccessFilter, agentId?: string) => [
  maintainedAgentScopeWhere(access, evalCases.agentId),
  eqIf(evalCases.agentId, agentId),
];

export function listCases(
  db: Database,
  access: AccessFilter,
  options: { agentId?: string | undefined; cursor?: string | undefined; limit: number },
): Promise<CursorPage<EvalCase> | null> {
  return keysetQueryPage(db, {
    table: evalCases,
    cursor: options.cursor,
    limit: options.limit,
    where: caseFilters(access, options.agentId),
  });
}

export async function listAllCases(
  db: Database,
  access: AccessFilter,
  agentId?: string,
): Promise<EvalCase[]> {
  return db
    .select()
    .from(evalCases)
    .where(whereAll(...caseFilters(access, agentId)))
    .orderBy(desc(evalCases.createdAt), desc(evalCases.id));
}

export function getCase(db: Database, id: string): Promise<EvalCase | null> {
  return getById(db, evalCases, id);
}

export async function createCase(
  db: DbHandle,
  id: string,
  input: EvalCaseInput,
): Promise<EvalCase> {
  return insertOne(
    await db
      .insert(evalCases)
      .values({ id, ...input })
      .returning(),
    'eval case',
  );
}

export async function importCases(
  db: Database,
  agentId: string,
  cases: EvalDataset['cases'],
  createdBy: string,
): Promise<EvalDatasetImportResult> {
  const warnings: string[] = [];
  return db.transaction(async (tx): Promise<EvalDatasetImportResult> => {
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
            cases.map((evalCase) => evalCase.name),
          ),
        ),
      );
    const taken = new Set(existing.map((row) => row.name));
    const rows: Array<typeof evalCases.$inferInsert> = [];
    let skipped = 0;
    for (const evalCase of cases) {
      if (taken.has(evalCase.name)) {
        skipped += 1;
        warnings.push(`用例「${evalCase.name}」已存在，已跳过`);
        continue;
      }
      taken.add(evalCase.name);
      rows.push({ id: newId('evalCase'), agentId, createdBy, ...evalCase });
    }
    if (rows.length > 0) await tx.insert(evalCases).values(rows);
    return { imported: rows.length, skipped, warnings };
  });
}

export async function sampleProductionRuns(
  db: Database,
  options: { agentId: string; limit: number; access: AccessFilter },
): Promise<EvalSampleCandidate[]> {
  const linkedCaseRuns = sql`select ${evalCases.sourceRunId} from ${evalCases} where ${evalCases.sourceRunId} is not null`;
  const linkedFeedbackRuns = sql`select ${runFeedback.runId} from ${runFeedback} where ${runFeedback.evalCaseId} is not null`;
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
      whereAll(
        eq(agentRuns.agentId, options.agentId),
        eq(agentRuns.status, 'succeeded'),
        eq(agentRuns.trigger, 'chat'),
        isNull(agentRuns.evalRunId),
        isNull(agentRuns.channelId),
        isNull(agentRuns.definitionSnapshot),
        isNotNull(agentRuns.endedAt),
        sql`${agentRuns.id} not in (${linkedCaseRuns})`,
        sql`${agentRuns.id} not in (${linkedFeedbackRuns})`,
        ownerScopeWhere(agentRuns.initiatedBy, options.access),
      ),
    )
    .orderBy(desc(agentRuns.endedAt))
    .limit(SAMPLE_WINDOW);
  const prompts = new Map<string, string>();
  if (rows.length > 0) {
    const userMessages = await db
      .selectDistinctOn([messages.runId], { runId: messages.runId, content: messages.content })
      .from(messages)
      .where(
        and(
          inArray(
            messages.runId,
            rows.map((row) => row.runId),
          ),
          eq(messages.role, 'user'),
        ),
      )
      .orderBy(asc(messages.runId), asc(messages.createdAt), asc(messages.id));
    for (const message of userMessages) {
      if (message.runId === null) continue;
      const text = messageText(message.content);
      if (text !== null && text.trim() !== '') prompts.set(message.runId, text.slice(0, 20_000));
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

export async function updateCase(
  db: Database,
  id: string,
  patch: EvalCasePatch,
): Promise<EvalCase | null> {
  if (Object.keys(patch).length === 0) return getCase(db, id);
  return firstOrNull(await db.update(evalCases).set(patch).where(eq(evalCases.id, id)).returning());
}

export function deleteCase(db: Database, id: string): Promise<boolean> {
  return deleteById(db, evalCases, id);
}
