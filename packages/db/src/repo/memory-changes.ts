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
import { deleteById, getById, getOneWhere, insertOne } from './crud.js';
import { type CursorPage, keysetQueryPage } from './pagination.js';
import { when, whereAll } from './query-helpers.js';

export type MemoryChangeRow = typeof memoryChanges.$inferSelect;

export interface InsertMemoryChangeInput {
  id?: string;
  businessId: string;
  agentId?: string | null;
  target: MemoryReviewTarget;
  before: MemoryContentSnapshot;
  after: MemoryContentSnapshot;
  sourceReviewRunId?: string | null;
  reversesChangeId?: string | null;
}

export async function insert(
  db: DbHandle,
  input: InsertMemoryChangeInput,
): Promise<MemoryChangeRow> {
  const { id = newId('memoryChange'), ...values } = input;
  const rows = await db
    .insert(memoryChanges)
    .values({ id, ...values, state: 'applied' })
    .returning();
  return insertOne(rows, 'memory change');
}

export function find(db: Database, id: string): Promise<MemoryChangeRow | null> {
  return getById(db, memoryChanges, id);
}

export function remove(db: Database, id: string): Promise<boolean> {
  return deleteById(db, memoryChanges, id);
}

export function findByReverses(
  db: Database,
  reversesChangeId: string,
): Promise<MemoryChangeRow | null> {
  return getOneWhere(db, memoryChanges, eq(memoryChanges.reversesChangeId, reversesChangeId));
}

export function listPersonalByUser(
  db: Database,
  businessId: string,
  options: { cursor?: string; limit: number },
): Promise<CursorPage<MemoryChangeRow> | null> {
  return keysetQueryPage(db, {
    table: memoryChanges,
    cursor: options.cursor,
    limit: options.limit,
    where: [
      eq(memoryChanges.businessId, businessId),
      sql`${memoryChanges.target}->>'kind' = 'personal'`,
    ],
  });
}

export interface MemoryChangeFilterOptions {
  agentId: string;
  kind: 'personal' | 'agent_memory' | 'agent_rule';
  slug?: string;
  name?: string;
  includeIndexChanges?: boolean;
}

export interface ListMemoryChangesOptions extends MemoryChangeFilterOptions {
  limit: number;
}

function changeFilters(options: MemoryChangeFilterOptions): (SQL | undefined)[] {
  return [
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
}

export function listFiltered(
  db: Database,
  options: ListMemoryChangesOptions,
): Promise<MemoryChangeRow[]> {
  return db
    .select()
    .from(memoryChanges)
    .where(whereAll(...changeFilters(options)))
    .orderBy(desc(memoryChanges.createdAt), desc(memoryChanges.id))
    .limit(options.limit);
}

export function listFilteredPage(
  db: Database,
  options: ListMemoryChangesOptions & { cursor?: string | undefined },
): Promise<CursorPage<MemoryChangeRow> | null> {
  return keysetQueryPage(db, {
    table: memoryChanges,
    cursor: options.cursor,
    limit: options.limit,
    where: changeFilters(options),
  });
}

export async function countFiltered(
  db: Database,
  options: MemoryChangeFilterOptions,
): Promise<number> {
  const [row] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(memoryChanges)
    .where(whereAll(...changeFilters(options)));
  return row?.total ?? 0;
}

export async function latestCreatedAtByTarget(
  db: Database,
  agentId: string,
  kind: MemoryChangeFilterOptions['kind'],
): Promise<Map<string, Date>> {
  const rows = await db.execute<{ name: string | null; latest: Date | string }>(sql`
    select entries.name as name, max(entries.created_at) as latest
    from (
      select ${memoryChanges.target}->>'name' as name, ${memoryChanges.createdAt} as created_at
      from ${memoryChanges}
      where ${memoryChanges.agentId} = ${agentId}
        and ${memoryChanges.target}->>'kind' = ${kind}
      union all
      select ${INDEX_FILE_NAME}::text as name, ${memoryChanges.createdAt} as created_at
      from ${memoryChanges}
      where ${memoryChanges.agentId} = ${agentId}
        and ${memoryChanges.target}->>'kind' = ${kind}
        and ${memoryChanges.before}->'index' IS DISTINCT FROM ${memoryChanges.after}->'index'
    ) entries
    group by entries.name
  `);
  const latest = new Map<string, Date>();
  for (const row of rows) {
    if (row.name === null) continue;
    latest.set(row.name, row.latest instanceof Date ? row.latest : new Date(row.latest));
  }
  return latest;
}

export function toMemoryChange(row: MemoryChangeRow): MemoryChange {
  return {
    id: row.id,
    target: row.target,
    before: row.before,
    after: row.after,
    sourceReviewRunId: row.sourceReviewRunId,
    reversesChangeId: row.reversesChangeId,
    state: row.state,
    createdAt: row.createdAt.toISOString(),
  };
}
