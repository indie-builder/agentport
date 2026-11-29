import {
  INDEX_FILE_NAME,
  type MemoryChange,
  type MemoryContentSnapshot,
  type MemoryReviewTarget,
} from '@agentport/shared';
import { desc, eq, or, type SQL, sql } from 'drizzle-orm';
import type { Database, DbHandle } from '../client.js';
import { newId } from '../id.js';
import { memoryChanges } from '../schema.js';
import { countWhere, deleteById, getById, getOneWhere, insertRow, when, whereAll } from './crud.js';
import { keysetQueryPage } from './pagination.js';

export type MemoryChangeRow = typeof memoryChanges.$inferSelect;
interface MemoryChangeFilterOptions {
  agentId: string;
  kind: 'personal' | 'agent_memory' | 'agent_rule';
  slug?: string;
  name?: string;
  includeIndexChanges?: boolean;
}

export const insert = (
  db: DbHandle,
  input: {
    id?: string;
    businessId: string;
    agentId?: string | null;
    target: MemoryReviewTarget;
    before: MemoryContentSnapshot;
    after: MemoryContentSnapshot;
    sourceReviewRunId?: string | null;
    reversesChangeId?: string | null;
  },
) =>
  insertRow(
    db,
    memoryChanges,
    { id: input.id ?? newId('memoryChange'), ...input, state: 'applied' },
    'memory change',
  );

export const find = (db: Database, id: string) => getById(db, memoryChanges, id);
export const remove = (db: Database, id: string) => deleteById(db, memoryChanges, id);
export const findByReverses = (db: Database, reversesChangeId: string) =>
  getOneWhere(db, memoryChanges, eq(memoryChanges.reversesChangeId, reversesChangeId));

export const listPersonalByUser = (
  db: Database,
  businessId: string,
  options: { cursor?: string; limit: number },
) =>
  keysetQueryPage(db, {
    table: memoryChanges,
    cursor: options.cursor,
    limit: options.limit,
    where: [
      eq(memoryChanges.businessId, businessId),
      sql`${memoryChanges.target}->>'kind' = 'personal'`,
    ],
  });

const changeFilters = (options: MemoryChangeFilterOptions): (SQL | undefined)[] => [
  eq(memoryChanges.agentId, options.agentId),
  sql`${memoryChanges.target}->>'kind' = ${options.kind}`,
  when(options.slug !== undefined, () => sql`${memoryChanges.target}->>'slug' = ${options.slug}`),
  when(options.name !== undefined, () => {
    const ownTarget = sql`${memoryChanges.target}->>'name' = ${options.name}`;
    return options.includeIndexChanges
      ? or(
          ownTarget,
          sql`${memoryChanges.before}->'index' IS DISTINCT FROM ${memoryChanges.after}->'index'`,
        )
      : ownTarget;
  }),
];

export const listFiltered = (
  db: Database,
  options: MemoryChangeFilterOptions & { limit: number },
) =>
  db
    .select()
    .from(memoryChanges)
    .where(whereAll(...changeFilters(options)))
    .orderBy(desc(memoryChanges.createdAt), desc(memoryChanges.id))
    .limit(options.limit);

export const listFilteredPage = (
  db: Database,
  options: MemoryChangeFilterOptions & { limit: number; cursor?: string | undefined },
) =>
  keysetQueryPage(db, {
    table: memoryChanges,
    cursor: options.cursor,
    limit: options.limit,
    where: changeFilters(options),
  });

export const countFiltered = (db: Database, options: MemoryChangeFilterOptions) =>
  countWhere(db, memoryChanges, whereAll(...changeFilters(options)));

export async function latestCreatedAtByTarget(
  db: Database,
  agentId: string,
  kind: MemoryChangeFilterOptions['kind'],
) {
  const rows = await db.execute<{ name: string | null; latest: Date | string }>(sql`
    select entries.name as name, max(entries.created_at) as latest from (
      select ${memoryChanges.target}->>'name' as name, ${memoryChanges.createdAt} as created_at from ${memoryChanges}
      where ${memoryChanges.agentId} = ${agentId} and ${memoryChanges.target}->>'kind' = ${kind}
      union all
      select ${INDEX_FILE_NAME}::text as name, ${memoryChanges.createdAt} as created_at from ${memoryChanges}
      where ${memoryChanges.agentId} = ${agentId} and ${memoryChanges.target}->>'kind' = ${kind} and ${memoryChanges.before}->'index' IS DISTINCT FROM ${memoryChanges.after}->'index'
    ) entries group by entries.name
  `);
  const latest = new Map<string, Date>();
  for (const row of rows) {
    if (row.name !== null)
      latest.set(row.name, row.latest instanceof Date ? row.latest : new Date(row.latest));
  }
  return latest;
}

export const toMemoryChange = (row: MemoryChangeRow): MemoryChange => ({
  id: row.id,
  target: row.target,
  before: row.before,
  after: row.after,
  sourceReviewRunId: row.sourceReviewRunId,
  reversesChangeId: row.reversesChangeId,
  state: row.state,
  createdAt: row.createdAt.toISOString(),
});
