import type {
  MemoryContentSnapshot,
  MemoryReviewDecision,
  MemoryReviewProposal,
  MemoryReviewSource,
  MemoryReviewTarget,
} from '@agentport/shared';
import { and, desc, eq, exists, or, sql } from 'drizzle-orm';
import type { Database, DbHandle } from '../client.js';
import { newId } from '../id.js';
import { agentRuns, agents, memoryReviews } from '../schema.js';
import { getAgentVersion } from './agent-configs.js';
import {
  definedPatch,
  eqIf,
  firstOrNull,
  getOneWhere,
  insertRow,
  lockById,
  pickVal,
  updateOne,
} from './crud.js';
import { getDepartmentIdForBusinessId } from './governance/org.js';
import { keysetPage } from './pagination.js';

export type MemoryReviewRow = typeof memoryReviews.$inferSelect;
interface InsertMemoryReviewInput {
  runId: string;
  businessId: string;
  modelAgentId: string;
  requestKey: string;
  requestHash: string;
  target: MemoryReviewTarget;
  sources: MemoryReviewSource[];
  instruction: string;
  before: MemoryContentSnapshot;
}

const runColumns = {
  status: agentRuns.status,
  error: agentRuns.error,
  costUsd: agentRuns.costUsd,
  runAgentId: agentRuns.agentId,
  conversationId: agentRuns.conversationId,
};
const {
  runId: mrRunId,
  businessId: mrBiz,
  modelAgentId,
  requestKey,
  requestHash,
  target,
  sources,
  instruction,
  before,
  proposal,
  decision,
  appliedChangeId,
  createdAt,
} = memoryReviews;
const reviewColumns = {
  runId: mrRunId,
  businessId: mrBiz,
  modelAgentId,
  requestKey,
  requestHash,
  target,
  sources,
  instruction,
  before,
  proposal,
  decision,
  appliedChangeId,
  createdAt,
};

export type MemoryReviewDetail = Pick<MemoryReviewRow, keyof typeof reviewColumns> & {
  status: (typeof agentRuns.$inferSelect)['status'];
  error: string | null;
  costUsd: string | null;
  runAgentId: string;
  conversationId: string;
};

export const insert = (db: DbHandle, input: InsertMemoryReviewInput) =>
  insertRow(db, memoryReviews, input, 'memory review');

export function createWithRun(
  db: Database,
  input: Omit<InsertMemoryReviewInput, 'runId'> & { agentVersion: number | null },
) {
  const first = input.sources[0];
  if (!first) throw new Error('memory review needs at least one source');
  return db.transaction(async (tx) => {
    const model = await pickVal(tx, agents, agents.model, eq(agents.id, input.modelAgentId));
    if (model === null) throw new Error('memory review model agent not found');
    const definition =
      input.agentVersion === null
        ? null
        : ((await getAgentVersion(tx, input.modelAgentId, input.agentVersion))?.definition ?? null);
    const runId = newId('run');
    await tx.insert(agentRuns).values({
      id: runId,
      conversationId: first.conversationId,
      agentId: input.modelAgentId,
      status: 'queued',
      trigger: 'review',
      subjectKind: 'user',
      initiatedBy: input.businessId,
      agentVersion: input.agentVersion,
      model: definition?.agent.model ?? model,
      departmentId: await getDepartmentIdForBusinessId(tx, input.businessId),
    });
    return insert(tx, { ...input, runId });
  });
}

export const find = (db: Database, runId: string) =>
  getOneWhere(db, memoryReviews, eq(memoryReviews.runId, runId));

export const findByRequest = (db: Database, businessId: string, key: string) =>
  getOneWhere(
    db,
    memoryReviews,
    and(eq(memoryReviews.businessId, businessId), eq(memoryReviews.requestKey, key)),
  );

export async function findForUser(db: Database, businessId: string, runId: string) {
  return firstOrNull(
    await db
      .select({ ...reviewColumns, ...runColumns })
      .from(memoryReviews)
      .innerJoin(agentRuns, eq(agentRuns.id, memoryReviews.runId))
      .where(and(eq(memoryReviews.businessId, businessId), eq(memoryReviews.runId, runId)))
      .limit(1),
  );
}

export async function listForUser(
  db: Database,
  businessId: string,
  options: { limit: number; cursor?: string; conversationId?: string; agentId?: string },
) {
  const run = db
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.id, memoryReviews.runId),
        eqIf(agentRuns.conversationId, options.conversationId),
        options.agentId === undefined
          ? undefined
          : or(
              eq(agentRuns.agentId, options.agentId),
              sql`${memoryReviews.target}->>'agentId' = ${options.agentId}`,
            ),
      ),
    );
  const page = await keysetPage(db, {
    table: memoryReviews,
    id: memoryReviews.runId,
    column: memoryReviews.createdAt,
    cursor: options.cursor,
    limit: options.limit,
    where: [
      eq(memoryReviews.businessId, businessId),
      options.conversationId === undefined && options.agentId === undefined
        ? undefined
        : exists(run),
    ],
    load: ({ where, limit }) =>
      db
        .select({ id: memoryReviews.runId, ...reviewColumns, ...runColumns })
        .from(memoryReviews)
        .innerJoin(agentRuns, eq(agentRuns.id, memoryReviews.runId))
        .where(where)
        .orderBy(desc(memoryReviews.createdAt), desc(memoryReviews.runId))
        .limit(limit),
  });
  return page === null
    ? null
    : { items: page.items.map(({ id: _, ...row }) => row), nextCursor: page.nextCursor };
}

export function rejectIfRunNotActive(
  db: Database,
  runId: string,
): Promise<'rejected' | 'already_rejected' | 'applied' | 'run_active' | 'missing'> {
  return db.transaction(async (tx) => {
    const run = await lockById(tx, agentRuns, runId);
    const [review] = await tx
      .select({ decision: memoryReviews.decision })
      .from(memoryReviews)
      .where(eq(memoryReviews.runId, runId))
      .limit(1)
      .for('update');
    if (!review) return 'missing';
    if (review.decision === 'applied') return 'applied';
    if (review.decision === 'rejected') return 'already_rejected';
    if (run?.status === 'queued' || run?.status === 'running') return 'run_active';
    await tx
      .update(memoryReviews)
      .set({ decision: 'rejected' })
      .where(eq(memoryReviews.runId, runId));
    return 'rejected';
  });
}

export const updateDecisionIfPending = (
  db: DbHandle,
  runId: string,
  decisionValue: Exclude<MemoryReviewDecision, 'pending'>,
  appliedId?: string | null,
) =>
  updateOne(
    db,
    memoryReviews,
    and(eq(memoryReviews.runId, runId), eq(memoryReviews.decision, 'pending')),
    {
      decision: decisionValue,
      ...definedPatch({ appliedChangeId: appliedId }),
    },
  );

export const updateProposal = (db: Database, runId: string, prop: MemoryReviewProposal | null) =>
  updateOne(db, memoryReviews, eq(memoryReviews.runId, runId), { proposal: prop });
