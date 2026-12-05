import {
  INDEX_FILE_NAME,
  type MemoryChange,
  type MemoryContentSnapshot,
  type MemoryReviewDecision,
  type MemoryReviewProposal,
  type MemoryReviewSource,
  type MemoryReviewTarget,
} from '@agentport/shared';
import { and, desc, eq, exists, or, type SQL, sql } from 'drizzle-orm';
import type { Database, DbHandle } from '../client.js';
import { newId } from '../id.js';
import { agentRuns, agents, memoryChanges, memoryReviews } from '../schema.js';
import { getAgentVersion } from './agents.js';
import {
  countWhere,
  getById,
  getOne,
  insertOne,
  keysetPage,
  listKeyset,
  listRows,
  updateOne,
} from './crud.js';
import { getDepartmentIdForBusinessId } from './governance.js';

export type MemoryChangeRow = typeof memoryChanges.$inferSelect;
export type MemoryReviewRow = typeof memoryReviews.$inferSelect;

type ChangeFilter = {
  agentId: string;
  kind: 'personal' | 'agent_memory' | 'agent_rule';
  slug?: string;
  name?: string;
  includeIndexChanges?: boolean;
};

const changeOrder = [desc(memoryChanges.createdAt), desc(memoryChanges.id)];

function changeFilters(o: ChangeFilter): SQL[] {
  const f: SQL[] = [
    eq(memoryChanges.agentId, o.agentId),
    sql`${memoryChanges.target}->>'kind' = ${o.kind}`,
  ];
  if (o.slug !== undefined) f.push(sql`${memoryChanges.target}->>'slug' = ${o.slug}`);
  if (o.name !== undefined) {
    const own = sql`${memoryChanges.target}->>'name' = ${o.name}`;
    f.push(
      o.includeIndexChanges
        ? (or(
            own,
            sql`${memoryChanges.before}->'index' IS DISTINCT FROM ${memoryChanges.after}->'index'`,
          ) as SQL)
        : own,
    );
  }
  return f;
}

export const insertChange = (
  db: DbHandle,
  input: Omit<typeof memoryChanges.$inferInsert, 'id' | 'state' | 'createdAt'> & { id?: string },
) =>
  insertOne(db, memoryChanges, {
    id: input.id ?? newId('memoryChange'),
    ...input,
    state: 'applied',
  });

export const findChange = (db: Database, id: string) => getById(db, memoryChanges, id);

export const findChangeByReverses = (db: Database, reversesChangeId: string) =>
  getOne(db, memoryChanges, eq(memoryChanges.reversesChangeId, reversesChangeId));

export const listPersonalChanges = (
  db: Database,
  businessId: string,
  opts: { cursor?: string; limit: number },
) =>
  listKeyset(db, memoryChanges, {
    ...opts,
    where: [
      eq(memoryChanges.businessId, businessId),
      sql`${memoryChanges.target}->>'kind' = 'personal'`,
    ],
  });

export const listFilteredChanges = (db: Database, opts: ChangeFilter & { limit: number }) =>
  listRows(db, memoryChanges, {
    where: changeFilters(opts),
    orderBy: changeOrder,
    limit: opts.limit,
  });

export const listFilteredChangesPage = (
  db: Database,
  opts: ChangeFilter & { limit: number; cursor?: string | undefined },
) =>
  listKeyset(db, memoryChanges, {
    cursor: opts.cursor,
    limit: opts.limit,
    where: changeFilters(opts),
  });

export const countFilteredChanges = (db: Database, opts: ChangeFilter) =>
  countWhere(db, memoryChanges, ...changeFilters(opts));

export async function latestChangeCreatedAtByTarget(
  db: Database,
  agentId: string,
  kind: ChangeFilter['kind'],
) {
  const rows = await db.execute<{ name: string | null; latest: Date | string }>(sql`
    select entries.name as name, max(entries.created_at) as latest from (
      select ${memoryChanges.target}->>'name' as name, ${memoryChanges.createdAt} as created_at
      from ${memoryChanges} where ${memoryChanges.agentId} = ${agentId} and ${memoryChanges.target}->>'kind' = ${kind}
      union all
      select ${INDEX_FILE_NAME}::text as name, ${memoryChanges.createdAt} as created_at
      from ${memoryChanges} where ${memoryChanges.agentId} = ${agentId} and ${memoryChanges.target}->>'kind' = ${kind}
        and ${memoryChanges.before}->'index' IS DISTINCT FROM ${memoryChanges.after}->'index'
    ) entries group by entries.name
  `);
  const latest = new Map<string, Date>();
  for (const r of rows) {
    if (r.name !== null)
      latest.set(r.name, r.latest instanceof Date ? r.latest : new Date(r.latest));
  }
  return latest;
}

export const toMemoryChange = (r: MemoryChangeRow): MemoryChange => ({
  id: r.id,
  target: r.target,
  before: r.before,
  after: r.after,
  sourceReviewRunId: r.sourceReviewRunId,
  reversesChangeId: r.reversesChangeId,
  state: r.state,
  createdAt: r.createdAt.toISOString(),
});

const runCols = {
  status: agentRuns.status,
  error: agentRuns.error,
  costUsd: agentRuns.costUsd,
  runAgentId: agentRuns.agentId,
  conversationId: agentRuns.conversationId,
};

const reviewCols = {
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

export type MemoryReviewDetail = MemoryReviewRow & {
  status: (typeof agentRuns.$inferSelect)['status'];
  error: string | null;
  costUsd: string | null;
  runAgentId: string;
  conversationId: string;
};

export async function createReviewWithRun(
  db: Database,
  input: {
    businessId: string;
    modelAgentId: string;
    requestKey: string;
    requestHash: string;
    target: MemoryReviewTarget;
    sources: MemoryReviewSource[];
    instruction: string;
    before: MemoryContentSnapshot;
    agentVersion: number | null;
  },
) {
  const src = input.sources[0];
  if (!src) throw new Error('memory review needs at least one source');
  return db.transaction(async (tx) => {
    const [agent] = await tx
      .select({ model: agents.model })
      .from(agents)
      .where(eq(agents.id, input.modelAgentId))
      .limit(1);
    if (!agent) throw new Error('memory review model agent not found');
    const def =
      input.agentVersion === null
        ? null
        : ((await getAgentVersion(tx, input.modelAgentId, input.agentVersion))?.definition ?? null);
    const runId = newId('run');
    await tx.insert(agentRuns).values({
      id: runId,
      conversationId: src.conversationId,
      agentId: input.modelAgentId,
      status: 'queued',
      trigger: 'review',
      subjectKind: 'user',
      initiatedBy: input.businessId,
      agentVersion: input.agentVersion,
      model: def?.agent.model ?? agent.model,
      departmentId: await getDepartmentIdForBusinessId(tx, input.businessId),
    });
    const { agentVersion: _, ...review } = input;
    return insertOne(tx, memoryReviews, { ...review, runId });
  });
}

export const findReview = (db: Database, runId: string) =>
  getOne(db, memoryReviews, eq(memoryReviews.runId, runId));

export const findReviewByRequest = (db: Database, businessId: string, requestKey: string) =>
  getOne(
    db,
    memoryReviews,
    eq(memoryReviews.businessId, businessId),
    eq(memoryReviews.requestKey, requestKey),
  );

export async function findReviewForUser(
  db: Database,
  businessId: string,
  runId: string,
): Promise<MemoryReviewDetail | null> {
  const [row] = await db
    .select({ ...reviewCols, ...runCols })
    .from(memoryReviews)
    .innerJoin(agentRuns, eq(agentRuns.id, memoryReviews.runId))
    .where(and(eq(memoryReviews.businessId, businessId), eq(memoryReviews.runId, runId)))
    .limit(1);
  return row ?? null;
}

export async function listReviewsForUser(
  db: Database,
  businessId: string,
  opts: { limit: number; cursor?: string; conversationId?: string; agentId?: string },
) {
  const run = db
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.id, memoryReviews.runId),
        opts.conversationId !== undefined
          ? eq(agentRuns.conversationId, opts.conversationId)
          : undefined,
        opts.agentId !== undefined
          ? or(
              eq(agentRuns.agentId, opts.agentId),
              sql`${memoryReviews.target}->>'agentId' = ${opts.agentId}`,
            )
          : undefined,
      ),
    );
  const page = await keysetPage(db, {
    table: memoryReviews,
    id: memoryReviews.runId,
    column: memoryReviews.createdAt,
    cursor: opts.cursor,
    limit: opts.limit,
    where: [
      eq(memoryReviews.businessId, businessId),
      opts.conversationId === undefined && opts.agentId === undefined ? undefined : exists(run),
    ],
    load: ({ where, limit }) =>
      db
        .select({ id: memoryReviews.runId, ...reviewCols, ...runCols })
        .from(memoryReviews)
        .innerJoin(agentRuns, eq(agentRuns.id, memoryReviews.runId))
        .where(where)
        .orderBy(desc(memoryReviews.createdAt), desc(memoryReviews.runId))
        .limit(limit),
  });
  return page && { items: page.items.map(({ id: _, ...row }) => row), nextCursor: page.nextCursor };
}

export function rejectReviewIfRunNotActive(db: Database, runId: string) {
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
    if (!review) return 'missing' as const;
    if (review.decision === 'applied') return 'applied' as const;
    if (review.decision === 'rejected') return 'already_rejected' as const;
    if (run?.status === 'queued' || run?.status === 'running') return 'run_active' as const;
    await tx
      .update(memoryReviews)
      .set({ decision: 'rejected' })
      .where(eq(memoryReviews.runId, runId));
    return 'rejected' as const;
  });
}

export const updateReviewDecisionIfPending = (
  db: DbHandle,
  runId: string,
  decision: Exclude<MemoryReviewDecision, 'pending'>,
  appliedChangeId?: string | null,
) =>
  updateOne(
    db,
    memoryReviews,
    { decision, ...(appliedChangeId !== undefined ? { appliedChangeId } : {}) },
    eq(memoryReviews.runId, runId),
    eq(memoryReviews.decision, 'pending'),
  );

export const updateReviewProposal = (
  db: Database,
  runId: string,
  proposal: MemoryReviewProposal | null,
) => updateOne(db, memoryReviews, { proposal }, eq(memoryReviews.runId, runId));
