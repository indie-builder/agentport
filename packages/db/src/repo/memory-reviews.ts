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
import { getAgentVersion } from './agent-versions.js';
import { firstOrNull, getOneWhere, insertOne } from './crud.js';
import { getDepartmentIdForBusinessId } from './governance.js';
import { type CursorPage, keysetPage } from './pagination.js';
import { definedPatch, eqIf } from './query-helpers.js';

export type MemoryReviewRow = typeof memoryReviews.$inferSelect;

export interface InsertMemoryReviewInput {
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

const reviewColumns = {
  runId: memoryReviews.runId,
  businessId: memoryReviews.businessId,
  modelAgentId: memoryReviews.modelAgentId,
  requestKey: memoryReviews.requestKey,
  requestHash: memoryReviews.requestHash,
  target: memoryReviews.target,
  sources: memoryReviews.sources,
  instruction: memoryReviews.instruction,
  before: memoryReviews.before,
  proposal: memoryReviews.proposal,
  decision: memoryReviews.decision,
  appliedChangeId: memoryReviews.appliedChangeId,
  createdAt: memoryReviews.createdAt,
};

export type MemoryReviewDetail = Pick<MemoryReviewRow, keyof typeof reviewColumns> & {
  status: (typeof agentRuns.$inferSelect)['status'];
  error: string | null;
  costUsd: string | null;
  runAgentId: string;
  conversationId: string;
};

export async function insert(
  db: DbHandle,
  input: InsertMemoryReviewInput,
): Promise<MemoryReviewRow> {
  const rows = await db.insert(memoryReviews).values(input).returning();
  return insertOne(rows, 'memory review');
}

export async function createWithRun(
  db: Database,
  input: Omit<InsertMemoryReviewInput, 'runId'> & { agentVersion: number | null },
): Promise<MemoryReviewRow> {
  const first = input.sources[0];
  if (!first) throw new Error('memory review needs at least one source');
  return db.transaction(async (tx) => {
    const [agent] = await tx
      .select({ model: agents.model })
      .from(agents)
      .where(eq(agents.id, input.modelAgentId))
      .limit(1);
    if (!agent) throw new Error('memory review model agent not found');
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
      model: definition?.agent.model ?? agent.model,
      departmentId: await getDepartmentIdForBusinessId(tx, input.businessId),
    });
    return insert(tx, { ...input, runId });
  });
}

export function find(db: Database, runId: string): Promise<MemoryReviewRow | null> {
  return getOneWhere(db, memoryReviews, eq(memoryReviews.runId, runId));
}

export function findByRequest(
  db: Database,
  businessId: string,
  requestKey: string,
): Promise<MemoryReviewRow | null> {
  return getOneWhere(
    db,
    memoryReviews,
    and(eq(memoryReviews.businessId, businessId), eq(memoryReviews.requestKey, requestKey)),
  );
}

export async function findForUser(
  db: Database,
  businessId: string,
  runId: string,
): Promise<MemoryReviewDetail | null> {
  const rows = await db
    .select({ ...reviewColumns, ...runColumns })
    .from(memoryReviews)
    .innerJoin(agentRuns, eq(agentRuns.id, memoryReviews.runId))
    .where(and(eq(memoryReviews.businessId, businessId), eq(memoryReviews.runId, runId)))
    .limit(1);
  return firstOrNull(rows);
}

export interface ListMemoryReviewsOptions {
  limit: number;
  cursor?: string;
  conversationId?: string;
  agentId?: string;
}

export async function listForUser(
  db: Database,
  businessId: string,
  options: ListMemoryReviewsOptions,
): Promise<CursorPage<MemoryReviewDetail> | null> {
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
  if (page === null) return null;
  return { items: page.items.map(({ id: _, ...row }) => row), nextCursor: page.nextCursor };
}

export type RejectReviewOutcome =
  | 'rejected'
  | 'already_rejected'
  | 'applied'
  | 'run_active'
  | 'missing';

export async function rejectIfRunNotActive(
  db: Database,
  runId: string,
): Promise<RejectReviewOutcome> {
  return db.transaction(async (tx) => {
    const [run] = await tx
      .select({ status: agentRuns.status })
      .from(agentRuns)
      .where(eq(agentRuns.id, runId))
      .limit(1)
      .for('update');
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

export async function updateDecisionIfPending(
  db: DbHandle,
  runId: string,
  decision: Exclude<MemoryReviewDecision, 'pending'>,
  appliedChangeId?: string | null,
): Promise<MemoryReviewRow | null> {
  const rows = await db
    .update(memoryReviews)
    .set({ decision, ...definedPatch({ appliedChangeId }) })
    .where(and(eq(memoryReviews.runId, runId), eq(memoryReviews.decision, 'pending')))
    .returning();
  return firstOrNull(rows);
}

export async function updateProposal(
  db: Database,
  runId: string,
  proposal: MemoryReviewProposal | null,
): Promise<MemoryReviewRow | null> {
  const rows = await db
    .update(memoryReviews)
    .set({ proposal })
    .where(eq(memoryReviews.runId, runId))
    .returning();
  return firstOrNull(rows);
}
