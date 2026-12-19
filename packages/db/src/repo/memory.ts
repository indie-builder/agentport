import { fail } from '@agentport/core';
import * as SH from '@agentport/shared';
import { and, asc, eq, exists, getTableColumns, gte, or, type SQL, sql } from 'drizzle-orm';

import type { Database, DbHandle } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import { getAgentVersion } from './agents.js';
import * as C from './crud.js';
import { getDepartmentIdForBusinessId } from './governance.js';

const { agentRuns: ar, agents: ag, memoryChanges: mc, memoryReviews: mr } = S;
const mcCrud = C.entityCrud(mc);

export type MemoryChangeRow = typeof mc.$inferSelect;
export type MemoryReviewRow = typeof mr.$inferSelect;
export type MemoryReviewDetail = MemoryReviewRow &
  Pick<typeof ar.$inferSelect, 'status' | 'error' | 'costUsd' | 'conversationId'> & { runAgentId: string };
type ChangeFilter = {
  agentId: string;
  kind: 'personal' | 'agent_memory' | 'agent_rule';
  slug?: string;
  name?: string;
  includeIndexChanges?: boolean;
};

const changeFilters = (o: ChangeFilter): (SQL | undefined)[] => [
  eq(mc.agentId, o.agentId),
  sql`${mc.target}->>'kind' = ${o.kind}`,
  o.slug !== undefined ? sql`${mc.target}->>'slug' = ${o.slug}` : undefined,
  o.name !== undefined
    ? o.includeIndexChanges
      ? or(sql`${mc.target}->>'name' = ${o.name}`, sql`${mc.before}->'index' IS DISTINCT FROM ${mc.after}->'index'`)
      : sql`${mc.target}->>'name' = ${o.name}`
    : undefined,
];

export const insertChange = (
  db: DbHandle,
  input: Omit<typeof mc.$inferInsert, 'id' | 'state' | 'createdAt'> & { id?: string },
) => mcCrud.insert(db, { id: input.id ?? newId('memoryChange'), ...input, state: 'applied' });
export const findChange = mcCrud.get;
export const findChangeByReverses = (db: Database, reversesChangeId: string) =>
  C.getOne(db, mc, eq(mc.reversesChangeId, reversesChangeId));
export const listPersonalChanges = (db: Database, businessId: string, opts: { cursor?: string; limit: number }) =>
  mcCrud.page(db, { ...opts, where: [eq(mc.businessId, businessId), sql`${mc.target}->>'kind' = 'personal'`] });
export const listFilteredChanges = (db: Database, opts: ChangeFilter & { limit: number }) =>
  mcCrud.list(db, { where: changeFilters(opts), orderBy: C.orderPair(mc.createdAt, mc.id), limit: opts.limit });
export const listFilteredChangesPage = (
  db: Database,
  opts: ChangeFilter & { limit: number; cursor?: string | undefined },
) => mcCrud.page(db, { cursor: opts.cursor, limit: opts.limit, where: changeFilters(opts) });
export const countFilteredChanges = (db: Database, opts: ChangeFilter) => C.countWhere(db, mc, ...changeFilters(opts));

export async function latestChangeCreatedAtByTarget(db: Database, agentId: string, kind: ChangeFilter['kind']) {
  const rows = await db.execute<{ name: string | null; latest: Date | string }>(sql`
    select entries.name as name, max(entries.created_at) as latest from (
      select ${mc.target}->>'name' as name, ${mc.createdAt} as created_at
      from ${mc} where ${mc.agentId} = ${agentId} and ${mc.target}->>'kind' = ${kind}
      union all
      select ${SH.INDEX_FILE_NAME}::text as name, ${mc.createdAt} as created_at
      from ${mc} where ${mc.agentId} = ${agentId} and ${mc.target}->>'kind' = ${kind}
        and ${mc.before}->'index' IS DISTINCT FROM ${mc.after}->'index'
    ) entries group by entries.name
  `);
  const entries = rows.flatMap((r) =>
    r.name === null ? [] : [[r.name, r.latest instanceof Date ? r.latest : new Date(r.latest)] as const],
  );
  return new Map(entries);
}

export async function latestAgentMemoryContentsSince(
  db: DbHandle,
  agentId: string,
  since: Date,
): Promise<Map<string, string | null>> {
  const rows = await db
    .select({ target: mc.target, before: mc.before, after: mc.after })
    .from(mc)
    .where(and(eq(mc.agentId, agentId), sql`${mc.target}->>'kind' = 'agent_memory'`, gte(mc.createdAt, since)))
    .orderBy(asc(mc.createdAt), asc(mc.id));

  const map = new Map<string, string | null>();
  for (const row of rows) {
    if (row.target.kind !== 'agent_memory') continue;
    map.set(row.target.name, row.after.content);
    if (
      row.target.name !== SH.INDEX_FILE_NAME &&
      (row.before.index?.content !== row.after.index?.content ||
        (row.before.index === null) !== (row.after.index === null))
    ) {
      map.set(SH.INDEX_FILE_NAME, row.after.index?.content ?? null);
    }
  }
  return map;
}

export const toMemoryChange = (r: MemoryChangeRow): SH.MemoryChange => ({
  ...C.pickCols(r, 'id', 'target', 'before', 'after', 'sourceReviewRunId', 'reversesChangeId', 'state'),
  createdAt: r.createdAt.toISOString(),
});

const reviewDetailCols = {
  ...getTableColumns(mr),
  ...C.pickCols(ar, 'status', 'error', 'costUsd', 'conversationId'),
  runAgentId: ar.agentId,
};

export async function createReviewWithRun(
  db: DbHandle,
  input: Omit<typeof mr.$inferInsert, 'runId' | 'proposal' | 'decision' | 'appliedChangeId' | 'createdAt'> & {
    instruction: string;
    agentVersion: number | null;
  },
) {
  const src = input.sources[0];
  if (!src) throw new Error('memory review needs at least one source');
  return db.transaction(async (tx) => {
    const model = await C.val(tx, ag, ag.model, eq(ag.id, input.modelAgentId));
    if (model === null) throw new Error('memory review model agent not found');
    const ver = input.agentVersion === null ? null : await getAgentVersion(tx, input.modelAgentId, input.agentVersion);
    if (input.agentVersion !== null && !ver) fail('CONFLICT', '智能体发布版本不存在，请重新发布后再试');
    const def = ver?.definition ?? null;
    const runId = newId('run');
    await tx.insert(ar).values({
      id: runId,
      conversationId: src.conversationId,
      agentId: input.modelAgentId,
      status: 'queued',
      trigger: 'review',
      subjectKind: 'user',
      initiatedBy: input.businessId,
      agentVersion: input.agentVersion,
      model: def?.agent.model ?? model,
      departmentId: await getDepartmentIdForBusinessId(tx, input.businessId),
      serverIds: [],
    });
    const { agentVersion: _, ...review } = input;
    return C.insertOne(tx, mr, { ...review, runId });
  });
}

export const findReview = (db: Database, runId: string) => C.getOne(db, mr, eq(mr.runId, runId));
export const findReviewByRequest = (db: Database, businessId: string, requestKey: string) =>
  C.getOne(db, mr, eq(mr.businessId, businessId), eq(mr.requestKey, requestKey));

export const findReviewForUser = async (
  db: Database,
  businessId: string,
  runId: string,
): Promise<MemoryReviewDetail | null> =>
  C.first(
    await db
      .select(reviewDetailCols)
      .from(mr)
      .innerJoin(ar, eq(ar.id, mr.runId))
      .where(and(eq(mr.businessId, businessId), eq(mr.runId, runId)))
      .limit(1),
  );

export async function listReviewsForUser(
  db: Database,
  businessId: string,
  opts: { limit: number; cursor?: string; conversationId?: string; agentId?: string },
) {
  const agentMatch =
    opts.agentId !== undefined
      ? or(eq(ar.agentId, opts.agentId), sql`${mr.target}->>'agentId' = ${opts.agentId}`)
      : undefined;
  const run = db
    .select({ id: ar.id })
    .from(ar)
    .where(and(eq(ar.id, mr.runId), C.optEq(ar.conversationId, opts.conversationId), agentMatch));
  const hasFilter = opts.conversationId !== undefined || opts.agentId !== undefined;
  const page = await C.keysetPage(db, {
    table: mr,
    id: mr.runId,
    column: mr.createdAt,
    cursor: opts.cursor,
    limit: opts.limit,
    where: [eq(mr.businessId, businessId), hasFilter ? exists(run) : undefined],
    load: ({ where, limit }) =>
      db
        .select({ id: mr.runId, ...reviewDetailCols })
        .from(mr)
        .innerJoin(ar, eq(ar.id, mr.runId))
        .where(where)
        .orderBy(...C.orderPair(mr.createdAt, mr.runId))
        .limit(limit),
  });
  return page && { items: page.items.map(({ id: _, ...row }) => row), nextCursor: page.nextCursor };
}

export const rejectReviewIfRunNotActive = (db: Database, runId: string) =>
  db.transaction(async (tx) => {
    const [run, review] = [await C.forUpd(tx, ar, eq(ar.id, runId)), await C.forUpd(tx, mr, eq(mr.runId, runId))];
    if (!review) return 'missing' as const;
    if (review.decision !== 'pending')
      return review.decision === 'applied' ? ('applied' as const) : ('already_rejected' as const);
    if (run?.status === 'queued' || run?.status === 'running') return 'run_active' as const;
    await tx.update(mr).set({ decision: 'rejected' }).where(eq(mr.runId, runId));
    return 'rejected' as const;
  });

export const updateReviewDecisionIfPending = (
  db: DbHandle,
  runId: string,
  decision: Exclude<SH.MemoryReviewDecision, 'pending'>,
  appliedChangeId?: string | null,
) =>
  C.updateOne(
    db,
    mr,
    { decision, ...(appliedChangeId !== undefined ? { appliedChangeId } : {}) },
    eq(mr.runId, runId),
    eq(mr.decision, 'pending'),
  );
export const updateReviewProposal = (db: Database, runId: string, proposal: SH.MemoryReviewProposal | null) =>
  C.updateOne(db, mr, { proposal }, eq(mr.runId, runId));
