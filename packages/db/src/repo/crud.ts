import { AppError, CONFIG_STALE_MESSAGE } from '@agentport/core';
import type { AgentLifecycleStatus } from '@agentport/shared';
import {
  type AnyColumn,
  and,
  type Column,
  count,
  eq,
  type GetColumnData,
  inArray,
  lt,
  type SQL,
  type SQLWrapper,
  sql,
} from 'drizzle-orm';
import type {
  PgColumn,
  PgInsertValue,
  PgTable,
  PgUpdateSetSource,
  SelectedFields,
} from 'drizzle-orm/pg-core';
import type { SelectResultFields } from 'drizzle-orm/query-builders/select.types';
import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import { agents } from '../schema.js';
import { isPgCode } from './pg-errors.js';

export type DefinedFields<T extends Record<string, unknown>> = {
  [K in keyof T]?: Exclude<T[K], undefined>;
};

export const whereAll = (...conditions: (SQL | false | null | undefined)[]): SQL | undefined => {
  const active = conditions.filter((c): c is SQL => Boolean(c));
  return active.length === 0 ? undefined : and(...active);
};

export const eqIf = <TColumn extends Column>(
  column: TColumn,
  value: GetColumnData<TColumn, 'raw'> | SQLWrapper | undefined,
): SQL | undefined => (value === undefined ? undefined : eq(column, value));

export const when = <T>(condition: unknown, build: () => T): T | undefined =>
  condition ? build() : undefined;

export const defined = <V, R>(value: V | undefined, build: (value: V) => R): R | undefined =>
  value === undefined ? undefined : build(value);

export function definedPatch<T extends Record<string, unknown>>(patch: T): DefinedFields<T> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) result[key] = value;
  }
  return result as DefinedFields<T>;
}

export const touchUpdatedAt = (column: AnyColumn) =>
  sql`greatest(now(), date_trunc('milliseconds', ${column}) + interval '1 millisecond')`;

/** 乐观锁：Postgres now() 带微秒而 JS Date 只有毫秒，截断到毫秒再比较。 */
const notStale = (column: AnyColumn, expected: Date) =>
  sql`date_trunc('milliseconds', ${column}) = date_trunc('milliseconds', ${expected}::timestamptz)`;

export const touchPatch = <T extends Record<string, unknown>>(patch: T) => ({
  ...definedPatch(patch),
  updatedAt: new Date(),
});

export function rethrowUnique(err: unknown, message: string): never {
  if (isPgCode(err, '23505')) throw new AppError('CONFLICT', message);
  throw err;
}

export const firstOrNull = <T>(rows: readonly T[]): T | null => rows[0] ?? null;

export function firstOrThrow<T>(rows: readonly T[], label: string): T {
  const row = rows[0];
  if (row === undefined) throw new Error(`${label} returned no row`);
  return row;
}

export const insertOne = <T>(rows: readonly T[], label: string): T =>
  firstOrThrow(rows, `${label} insert`);

export async function insertRow<TTable extends PgTable>(
  db: DbHandle,
  table: TTable,
  values: PgInsertValue<TTable>,
  label: string,
): Promise<TTable['$inferSelect']> {
  const rows = await db.insert(table).values(values).returning();
  return insertOne(rows as TTable['$inferSelect'][], label);
}

export const insertNew = <TTable extends PgTable>(
  db: DbHandle,
  table: TTable,
  entity: Parameters<typeof newId>[0],
  values: Omit<PgInsertValue<TTable>, 'id'>,
) => insertRow(db, table, { id: newId(entity), ...values } as PgInsertValue<TTable>, entity);

export async function pickOne<TSelection extends SelectedFields>(
  db: DbHandle,
  table: PgTable,
  columns: TSelection,
  where: SQL | undefined,
): Promise<SelectResultFields<TSelection> | null> {
  const rows = (await db
    .select(columns)
    .from(table)
    .where(where)
    .limit(1)) as SelectResultFields<TSelection>[];
  return firstOrNull(rows);
}

export async function pickVal<TColumn extends PgColumn>(
  db: DbHandle,
  table: PgTable,
  column: TColumn,
  where: SQL | undefined,
): Promise<GetColumnData<TColumn, 'query'> | null> {
  const [row] = await db.select({ v: column }).from(table).where(where).limit(1);
  return (row?.v ?? null) as GetColumnData<TColumn, 'query'> | null;
}

export async function getOneWhere<TTable extends PgTable>(
  db: DbHandle,
  table: TTable,
  where: SQL | undefined,
): Promise<TTable['$inferSelect'] | null> {
  const pgTable: PgTable = table;
  const rows = await db.select().from(pgTable).where(where).limit(1);
  return firstOrNull(rows as TTable['$inferSelect'][]);
}

export const getById = <TTable extends PgTable & { id: PgColumn }>(
  db: DbHandle,
  table: TTable,
  id: string,
): Promise<TTable['$inferSelect'] | null> => getOneWhere(db, table, eq(table.id, id));

export const listWhere = <TTable extends PgTable>(
  db: DbHandle,
  table: TTable,
  where: SQL | undefined,
  ...order: (PgColumn | SQL)[]
): Promise<TTable['$inferSelect'][]> => {
  const q = db
    .select()
    .from(table as PgTable)
    .where(where);
  return (order.length === 0 ? q : q.orderBy(...order)) as Promise<TTable['$inferSelect'][]>;
};

export async function updateOne<TTable extends PgTable>(
  db: DbHandle,
  table: TTable,
  where: SQL | undefined,
  set: PgUpdateSetSource<TTable>,
): Promise<TTable['$inferSelect'] | null> {
  const rows = await db.update(table).set(set).where(where).returning();
  return firstOrNull(rows as TTable['$inferSelect'][]);
}

export const updateById = <TTable extends PgTable & { id: PgColumn }>(
  db: DbHandle,
  table: TTable,
  id: string,
  set: PgUpdateSetSource<TTable>,
) => updateOne(db, table, eq(table.id, id), set);

export async function updateAny<TTable extends PgTable>(
  db: DbHandle,
  table: TTable,
  where: SQL | undefined,
  set: PgUpdateSetSource<TTable>,
): Promise<boolean> {
  const rows = await db.update(table).set(set).where(where).returning({ one: sql<number>`1` });
  return rows.length > 0;
}

export async function deleteWhere(db: DbHandle, table: PgTable, where: SQL | undefined) {
  const rows = await db.delete(table).where(where).returning({ one: sql<number>`1` });
  return rows.length > 0;
}

export const deleteById = <TTable extends PgTable & { id: PgColumn }>(
  db: DbHandle,
  table: TTable,
  id: string,
) => deleteWhere(db, table, eq(table.id, id));

export async function existsWhere(db: DbHandle, table: PgTable, where: SQL | undefined) {
  const [row] = await db.select({ one: sql<number>`1` }).from(table).where(where).limit(1);
  return row !== undefined;
}

export async function countWhere(db: DbHandle, table: PgTable, where?: SQL | undefined) {
  const [row] = await db.select({ total: count() }).from(table).where(where);
  return row?.total ?? 0;
}

export async function lockWhere<TTable extends PgTable>(
  tx: Transaction,
  table: TTable,
  where: SQL | undefined,
  strength: 'update' | 'share' | 'key share' = 'update',
): Promise<TTable['$inferSelect'] | null> {
  const pgTable: PgTable = table;
  return firstOrNull(
    (await tx
      .select()
      .from(pgTable)
      .where(where)
      .limit(1)
      .for(strength)) as TTable['$inferSelect'][],
  );
}

export const lockById = <TTable extends PgTable & { id: PgColumn }>(
  tx: Transaction,
  table: TTable,
  id: string,
  strength: 'update' | 'share' | 'key share' = 'update',
) => lockWhere(tx, table, eq(table.id, id), strength);

export interface StaleUpdateOptions<TTable extends PgTable & { updatedAt: PgColumn }> {
  where: SQL | undefined;
  set: PgUpdateSetSource<TTable>;
  expectedUpdatedAt?: Date | undefined;
  staleMessage?: string | undefined;
}

export async function updateWithStaleCheck<TTable extends PgTable & { updatedAt: PgColumn }>(
  db: DbHandle,
  table: TTable,
  options: StaleUpdateOptions<TTable>,
): Promise<TTable['$inferSelect'] | null> {
  const { where, set, expectedUpdatedAt, staleMessage = CONFIG_STALE_MESSAGE } = options;
  const condition =
    expectedUpdatedAt === undefined
      ? where
      : and(where, notStale(table.updatedAt, expectedUpdatedAt));
  const row = await updateOne(db, table, condition, {
    ...set,
    updatedAt: touchUpdatedAt(table.updatedAt),
  } as PgUpdateSetSource<TTable>);
  if (row !== null) return row;
  if (expectedUpdatedAt !== undefined && (await existsWhere(db, table, where))) {
    throw new AppError('CONFLICT_STALE', staleMessage);
  }
  return null;
}

export const mapGroupBy = <T, K>(items: Iterable<T>, keyOf: (item: T) => K): Map<K, T[]> =>
  Map.groupBy(items, keyOf);

export function indexBy<T, K>(items: Iterable<T>, keyOf: (item: T) => K): Map<K, T> {
  const map = new Map<K, T>();
  for (const item of items) map.set(keyOf(item), item);
  return map;
}

export async function replaceChildren<TTable extends PgTable>(
  db: DbHandle,
  table: TTable,
  fkColumn: PgColumn,
  parentId: string,
  rows: readonly PgInsertValue<TTable>[],
): Promise<void> {
  await db.delete(table).where(eq(fkColumn, parentId));
  if (rows.length > 0) await db.insert(table).values([...rows]);
}

export const replaceAgentChildren = <TTable extends PgTable & { agentId: PgColumn }>(
  db: DbHandle,
  table: TTable,
  agentId: string,
  rows: readonly PgInsertValue<TTable>[],
): Promise<void> => replaceChildren(db, table, table.agentId, agentId, rows);

export const activeAgentWhere = sql`${agents.archivedAt} is null and ${agents.deletedAt} is null`;

export function agentLifecycleWhere(status: AgentLifecycleStatus): SQL {
  if (status === 'deleted') return sql`${agents.deletedAt} is not null`;
  if (status === 'archived')
    return sql`${agents.archivedAt} is not null and ${agents.deletedAt} is null`;
  return activeAgentWhere;
}

export const isAgentInactive = (row: { archivedAt: Date | null; deletedAt: Date | null }) =>
  row.archivedAt !== null || row.deletedAt !== null;

export const agentLifecycle = { activeAgentWhere, agentLifecycleWhere, isAgentInactive };

const DEFAULT_LOG_TAIL_LIMIT = 64 * 1024;

export function logTailFields(options: {
  tailColumn: Column;
  truncatedColumn: Column;
  chunk: string;
  sourceTruncated?: boolean | undefined;
  limitBytes?: number | undefined;
}): { tail: SQL; truncated: SQL } {
  const limit = options.limitBytes ?? DEFAULT_LOG_TAIL_LIMIT;
  const sourceTruncated = options.sourceTruncated ?? false;
  const joined = sql`${options.tailColumn} || ${options.chunk}`;
  const slice = sql`substring(convert_to(${joined}, 'UTF8') from greatest(1, octet_length(convert_to(${joined}, 'UTF8')) - ${limit} + 1))`;
  return {
    tail: sql`(select convert_from(substring(tail.bytes from case
      when octet_length(tail.bytes) = 0 then 1
      when get_byte(tail.bytes, 0) < 128 or get_byte(tail.bytes, 0) >= 192 then 1
      when octet_length(tail.bytes) <= 1 then 2
      when get_byte(tail.bytes, 1) < 128 or get_byte(tail.bytes, 1) >= 192 then 2
      when octet_length(tail.bytes) <= 2 then 3
      when get_byte(tail.bytes, 2) < 128 or get_byte(tail.bytes, 2) >= 192 then 3
      else 4
    end), 'UTF8') from (select ${slice} as bytes) tail)`,
    truncated: sql`${options.truncatedColumn} or ${sourceTruncated} or octet_length(${joined}) > ${limit}`,
  };
}

export type BuildVersionTable = PgTable & { id: PgColumn; status: PgColumn };
export type BuildParentTable = PgTable & {
  id: PgColumn;
  onlineVersionId: PgColumn;
  updatedAt: PgColumn;
};

interface PublishTarget<TParent extends BuildParentTable, TVersion extends BuildVersionTable> {
  parentTable: TParent;
  versionTable: TVersion;
  parentId: string;
  versionId: string;
  versionParentColumn: PgColumn;
}

export function transitionBuildStatus<TTable extends BuildVersionTable>(
  db: DbHandle,
  table: TTable,
  options: {
    versionId: string;
    fromStatus: string | readonly string[];
    set: PgUpdateSetSource<TTable>;
    extraWhere?: SQL | undefined;
  },
): Promise<TTable['$inferSelect'] | null> {
  const statusCond =
    typeof options.fromStatus === 'string'
      ? eq(table.status, options.fromStatus)
      : inArray(table.status, [...options.fromStatus]);
  return updateOne(
    db,
    table,
    and(eq(table.id, options.versionId), statusCond, options.extraWhere),
    options.set,
  );
}

export const claimQueuedBuild = <TTable extends BuildVersionTable>(
  db: DbHandle,
  table: TTable,
  versionId: string,
  set: PgUpdateSetSource<TTable>,
) => transitionBuildStatus(db, table, { versionId, fromStatus: 'queued', set });

export async function appendBuildLog<TTable extends BuildVersionTable>(
  db: DbHandle,
  options: {
    table: TTable;
    versionId: string;
    tailColumn: PgColumn;
    truncatedColumn: PgColumn;
    chunk: string;
    sourceTruncated?: boolean | undefined;
    limitBytes?: number | undefined;
    set: (fields: { tail: SQL; truncated: SQL }) => PgUpdateSetSource<TTable>;
  },
): Promise<void> {
  if (options.chunk === '' && !options.sourceTruncated) return;
  await db
    .update(options.table)
    .set(options.set(logTailFields(options)))
    .where(and(eq(options.table.id, options.versionId), eq(options.table.status, 'building')));
}

export async function failStaleBuilds<TTable extends BuildVersionTable>(
  db: DbHandle,
  table: TTable,
  options: {
    timestampColumn: PgColumn;
    olderThan: Date;
    set: PgUpdateSetSource<TTable>;
    versionId?: string | undefined;
  },
): Promise<TTable['$inferSelect'][]> {
  return (await db
    .update(table)
    .set(options.set)
    .where(
      and(
        eqIf(table.id, options.versionId),
        eq(table.status, 'building'),
        lt(options.timestampColumn, options.olderThan),
      ),
    )
    .returning()) as TTable['$inferSelect'][];
}

async function lockParentAndVersion<
  TParent extends BuildParentTable,
  TVersion extends BuildVersionTable,
>(tx: Transaction, target: PublishTarget<TParent, TVersion>) {
  const parent: BuildParentTable = target.parentTable;
  const versionTable: BuildVersionTable = target.versionTable;
  const [locked] = await tx
    .select({ onlineVersionId: parent.onlineVersionId })
    .from(parent)
    .where(eq(parent.id, target.parentId))
    .limit(1)
    .for('update');
  if (!locked) return null;
  const [version] = await tx
    .select({ status: versionTable.status })
    .from(versionTable)
    .where(
      and(eq(versionTable.id, target.versionId), eq(target.versionParentColumn, target.parentId)),
    )
    .limit(1);
  return { locked, version: version ?? null };
}

export async function publishOnlineVersion<
  TParent extends BuildParentTable,
  TVersion extends BuildVersionTable,
>(
  db: Database,
  options: PublishTarget<TParent, TVersion> & {
    notFoundMessage: string;
    notReadyMessage?: string | undefined;
  },
): Promise<TParent['$inferSelect'] | null> {
  const notReady = options.notReadyMessage ?? '只有构建完成的版本才能设为线上版本';
  return db.transaction(async (tx) => {
    const state = await lockParentAndVersion(tx, options);
    if (!state) return null;
    if (!state.version) throw new AppError('NOT_FOUND', options.notFoundMessage);
    if (state.version.status !== 'ready') throw new AppError('CONFLICT', notReady);
    return updateOne(tx, options.parentTable, eq(options.parentTable.id, options.parentId), {
      onlineVersionId: options.versionId,
      updatedAt: new Date(),
    } as PgUpdateSetSource<TParent>);
  });
}

export async function publishOnlineVersionIfMatches<
  TParent extends BuildParentTable,
  TVersion extends BuildVersionTable,
>(
  db: Database,
  options: PublishTarget<TParent, TVersion> & { expectedOnlineVersionId: string },
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const state = await lockParentAndVersion(tx, options);
    if (!state || state.locked.onlineVersionId !== options.expectedOnlineVersionId) return false;
    if (state.version?.status !== 'ready') return false;
    return updateAny(tx, options.parentTable, eq(options.parentTable.id, options.parentId), {
      onlineVersionId: options.versionId,
      updatedAt: new Date(),
    } as PgUpdateSetSource<TParent>);
  });
}
