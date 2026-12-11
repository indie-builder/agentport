import { AppError } from '@agentport/core';
import { isRecord } from '@agentport/core/record';
import type { CursorPage, ResourceAccessFilter } from '@agentport/shared';
import {
  and,
  type AnyColumn,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  lt,
  or,
  type SQL,
  sql,
  type SQLWrapper,
} from 'drizzle-orm';
import type { AnyPgColumn, AnyPgTable, IndexColumn, PgInsertValue, PgUpdateSetSource } from 'drizzle-orm/pg-core';

import type { DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';

export type { CursorPage };
export type KeysetTable = AnyPgTable & { id: AnyPgColumn };
export type LoadArgs = { where: SQL | undefined; limit: number };
export type CursorKind = 'timestamp' | 'text';
export type PatchOf<T> = { [K in keyof T]?: T[K] | undefined };

type RowOf<T extends AnyPgTable> = T['$inferSelect'];
type IdTable = KeysetTable & { $inferSelect: { id: string } };

// ── Pagination & Cursors ──

export function cursorValueSql(column: SQLWrapper): SQL<string>;
export function cursorValueSql<T extends string | null>(column: SQLWrapper): SQL<T>;
export function cursorValueSql(column: SQLWrapper): SQL<string | null> {
  return sql<string | null>`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

const TS_CURSOR = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z$/;

export function isCanonicalTimestamp(value: string): boolean {
  const m = TS_CURSOR.exec(value);
  if (m === null) return false;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  if (y === 0) return false;
  const dt = new Date(0);
  dt.setUTCFullYear(y, mo - 1, d);
  dt.setUTCHours(h, mi, s, 0);
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === mo - 1 &&
    dt.getUTCDate() === d &&
    dt.getUTCHours() === h &&
    dt.getUTCMinutes() === mi &&
    dt.getUTCSeconds() === s
  );
}

export const encodeJsonCursor = (payload: Record<string, string>) =>
  Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');

export function decodeJsonCursor(raw: string): Record<string, unknown> | null {
  const text = Buffer.from(raw, 'base64url').toString('utf8');
  if (Buffer.from(text, 'utf8').toString('base64url') !== raw) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function decodeValueCursor(raw: string, kind: CursorKind): { v: string; id: string } | null {
  const p = decodeJsonCursor(raw);
  if (!p) return null;
  const { v, id } = p;
  if (
    typeof v !== 'string' ||
    typeof id !== 'string' ||
    !id ||
    v.includes('\u0000') ||
    id.includes('\u0000') ||
    (kind === 'timestamp' && !isCanonicalTimestamp(v))
  ) {
    return null;
  }
  return { v, id };
}

export function keysetBound(table: KeysetTable, cursorId: string, column: AnyPgColumn, direction: 'asc' | 'desc'): SQL;
export function keysetBound(
  table: AnyPgTable,
  cursorId: string,
  column: AnyPgColumn,
  direction: 'asc' | 'desc',
  id: AnyPgColumn,
): SQL;
export function keysetBound(
  table: AnyPgTable,
  cursorId: string,
  column: AnyPgColumn,
  direction: 'asc' | 'desc',
  id = (table as KeysetTable).id,
): SQL {
  if (column === id) return direction === 'asc' ? gt(id, cursorId) : lt(id, cursorId);
  const op = direction === 'asc' ? sql.raw('>') : sql.raw('<');
  return sql`(${column}, ${id}) ${op} (select cursor.${sql.identifier(column.name)}, cursor.${sql.identifier(id.name)} from ${table} cursor where cursor.${sql.identifier(id.name)} = ${cursorId})`;
}

export function paginate<T extends { id: string }>(
  rows: T[],
  limit: number,
  cursorOf?: (row: T) => string,
): CursorPage<T> {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor: rows.length > limit && last !== undefined ? (cursorOf?.(last) ?? last.id) : null,
  };
}

export async function keysetPage<T extends { id: string }>(
  db: DbHandle,
  options: {
    limit: number;
    cursor?: string | null | undefined;
    column?: AnyPgColumn;
    direction?: 'asc' | 'desc';
    where: (SQL | undefined)[];
    load: (args: LoadArgs) => Promise<T[]>;
    valueCursor?: (row: NoInfer<T>) => string;
    cursorKind?: CursorKind;
  } & ({ table: KeysetTable; id?: never } | { table: AnyPgTable; id: AnyPgColumn }),
): Promise<CursorPage<T> | null> {
  const { table, cursor, limit, load, direction = 'desc', valueCursor } = options;
  const filters = options.where.filter((c): c is SQL => c !== undefined);
  const id = options.id ?? (table as KeysetTable).id;
  if (cursor != null) {
    const col = options.column ?? (table as AnyPgTable & { createdAt: AnyPgColumn }).createdAt;
    if (valueCursor === undefined) {
      if (cursor.includes('\u0000')) return null;
      const [anchor] = await db
        .select({ id })
        .from(table)
        .where(and(...filters, eq(id, cursor)))
        .limit(1);
      if (!anchor) return null;
      filters.push(keysetBound(table, cursor, col, direction, id));
    } else {
      const kind = options.cursorKind ?? 'text';
      const decoded = decodeValueCursor(cursor, kind);
      if (!decoded) return null;
      const [anchor] = await db
        .select({ id })
        .from(table)
        .where(and(...filters, eq(id, decoded.id)))
        .limit(1);
      if (!anchor) return null;
      const op = direction === 'asc' ? sql.raw('>') : sql.raw('<');
      const val = kind === 'timestamp' ? sql`${decoded.v}::timestamptz` : sql`${decoded.v}`;
      filters.push(sql`(${col}, ${id}) ${op} (${val}, ${decoded.id})`);
    }
  }
  const cursorOf = valueCursor ? (r: T) => encodeJsonCursor({ v: valueCursor(r), id: r.id }) : undefined;
  return paginate(await load({ where: and(...filters), limit: limit + 1 }), limit, cursorOf);
}

// ── Generic CRUD Helpers ──

export const first = <T>(rows: T[]): T | null => rows[0] ?? null;

export function mustFirst<T>(rows: T[], label = 'row'): T {
  const row = rows[0];
  if (!row) throw new Error(`${label} returned no row`);
  return row;
}

export function whereAnd(...conds: (SQL | undefined)[]): SQL | undefined {
  const active = conds.filter((c): c is SQL => c !== undefined);
  return active.length > 0 ? and(...active) : undefined;
}

export const optEq = <T>(col: AnyPgColumn, val: T | undefined) => (val !== undefined ? eq(col, val) : undefined);

export const nullOrEq = <T>(col: AnyPgColumn, val: T | null) =>
  val === null ? isNull(col) : or(isNull(col), eq(col, val));

export function pickCols<T extends object, K extends keyof T>(t: T, ...keys: K[]): Pick<T, K> {
  const out = {} as Pick<T, K>;
  for (const k of keys) out[k] = t[k];
  return out;
}

export function patchFields<T extends object, E extends object = Record<string, never>>(
  patch: T,
  extra?: E,
): Partial<T> & E {
  const out: Record<string, unknown> = { ...extra };
  for (const [k, v] of Object.entries(patch)) if (v !== undefined) out[k] = v;
  return out as Partial<T> & E;
}

export async function getOne<T extends AnyPgTable>(
  db: DbHandle,
  table: T,
  ...where: (SQL | undefined)[]
): Promise<RowOf<T> | null> {
  return (
    ((
      await db
        .select()
        .from(table as AnyPgTable)
        .where(whereAnd(...where))
        .limit(1)
    )[0] as RowOf<T> | undefined) ?? null
  );
}

export async function forUpd<T extends AnyPgTable>(
  db: DbHandle,
  table: T,
  ...where: (SQL | undefined)[]
): Promise<RowOf<T> | null> {
  return (
    ((
      await db
        .select()
        .from(table as AnyPgTable)
        .where(whereAnd(...where))
        .limit(1)
        .for('update')
    )[0] as RowOf<T> | undefined) ?? null
  );
}

export async function forShare<T extends AnyPgTable>(
  db: DbHandle,
  table: T,
  ...where: (SQL | undefined)[]
): Promise<RowOf<T> | null> {
  return (
    ((
      await db
        .select()
        .from(table as AnyPgTable)
        .where(whereAnd(...where))
        .limit(1)
        .for('share')
    )[0] as RowOf<T> | undefined) ?? null
  );
}

export const getById = <T extends KeysetTable>(db: DbHandle, table: T, id: string, ...where: (SQL | undefined)[]) =>
  getOne(db, table, eq(table.id, id), ...where);

export async function val<C extends AnyPgColumn>(
  db: DbHandle,
  table: AnyPgTable,
  col: C,
  ...where: (SQL | undefined)[]
): Promise<C['_']['data'] | null> {
  const [row] = await db
    .select({ v: col })
    .from(table)
    .where(whereAnd(...where))
    .limit(1);
  return (row?.v as C['_']['data'] | undefined) ?? null;
}

export async function pluck<C extends AnyPgColumn>(
  db: DbHandle,
  table: AnyPgTable,
  col: C,
  opts?: { where?: (SQL | undefined)[]; orderBy?: (SQL | AnyPgColumn)[]; limit?: number },
): Promise<C['_']['data'][]> {
  const base = db
    .select({ v: col })
    .from(table)
    .where(whereAnd(...(opts?.where ?? [])));
  const ordered = opts?.orderBy?.length ? base.orderBy(...opts.orderBy) : base;
  const rows = opts?.limit !== undefined ? await ordered.limit(opts.limit) : await ordered;
  return rows.map((r) => r.v as C['_']['data']);
}

export async function byIdMap<T extends IdTable>(
  db: DbHandle,
  table: T,
  ids: string[],
): Promise<Map<string, RowOf<T>>> {
  if (ids.length === 0) return new Map();
  const rows = await listRows(db, table, { where: [inArray(table.id, ids)] });
  return new Map(rows.map((r) => [r.id, r]));
}

export async function listRows<T extends AnyPgTable>(
  db: DbHandle,
  table: T,
  opts?: { where?: (SQL | undefined)[]; orderBy?: (SQL | AnyPgColumn)[]; limit?: number },
): Promise<RowOf<T>[]> {
  const base = db
    .select()
    .from(table as AnyPgTable)
    .where(whereAnd(...(opts?.where ?? [])));
  const ordered = opts?.orderBy?.length ? base.orderBy(...opts.orderBy) : base;
  return (opts?.limit !== undefined ? await ordered.limit(opts.limit) : await ordered) as RowOf<T>[];
}

export function listKeyset<T extends IdTable>(
  db: DbHandle,
  table: T,
  opts: {
    where?: (SQL | undefined)[];
    column?: AnyPgColumn;
    direction?: 'asc' | 'desc';
    cursor?: string | null | undefined;
    limit: number;
    valueCursor?: (row: RowOf<T>) => string;
    cursorKind?: CursorKind;
  },
): Promise<CursorPage<RowOf<T>> | null> {
  const dir = opts.direction ?? 'desc';
  const col = opts.column ?? ('createdAt' in table ? (table.createdAt as AnyPgColumn) : undefined);
  if (!col) throw new Error('listKeyset requires opts.column or table.createdAt');
  const order = dir === 'asc' ? [asc(col), asc(table.id)] : [desc(col), desc(table.id)];
  return keysetPage<RowOf<T>>(db, {
    table,
    column: col,
    direction: dir,
    cursor: opts.cursor,
    limit: opts.limit,
    where: opts.where ?? [],
    ...(opts.valueCursor ? { valueCursor: opts.valueCursor } : {}),
    ...(opts.cursorKind ? { cursorKind: opts.cursorKind } : {}),
    load: ({ where, limit }) => listRows(db, table, { where: [where], orderBy: order, limit }),
  });
}

export async function insertOne<T extends AnyPgTable>(
  db: DbHandle,
  table: T,
  values: PgInsertValue<T>,
): Promise<RowOf<T>> {
  return mustFirst((await db.insert(table).values(values).returning()) as RowOf<T>[]);
}

export async function insertBatched<T extends AnyPgTable>(
  db: DbHandle,
  table: T,
  rows: PgInsertValue<T>[],
  size = 500,
): Promise<void> {
  for (let i = 0; i < rows.length; i += size) {
    await db.insert(table).values(rows.slice(i, i + size));
  }
}

export async function insertIgnore<T extends AnyPgTable>(
  db: DbHandle,
  table: T,
  values: PgInsertValue<T>,
  target?: IndexColumn | IndexColumn[],
): Promise<RowOf<T> | null> {
  const q = db.insert(table).values(values);
  const rows = await (target ? q.onConflictDoNothing({ target }) : q.onConflictDoNothing()).returning();
  return (rows[0] as RowOf<T> | undefined) ?? null;
}

export async function upsertOne<T extends AnyPgTable>(
  db: DbHandle,
  table: T,
  values: PgInsertValue<T>,
  target: IndexColumn | IndexColumn[],
  set: PgUpdateSetSource<T>,
): Promise<RowOf<T>> {
  return mustFirst(
    (await db.insert(table).values(values).onConflictDoUpdate({ target, set }).returning()) as RowOf<T>[],
  );
}

export async function replaceChild<T extends AnyPgTable>(
  db: DbHandle,
  table: T,
  fkCol: AnyPgColumn,
  parentId: string,
  rows: PgInsertValue<T>[],
): Promise<void> {
  await db.delete(table).where(eq(fkCol, parentId));
  if (rows.length > 0) await db.insert(table).values(rows);
}

export async function updateOne<T extends AnyPgTable>(
  db: DbHandle,
  table: T,
  set: PgUpdateSetSource<T>,
  ...where: (SQL | undefined)[]
): Promise<RowOf<T> | null> {
  return (
    ((
      await db
        .update(table)
        .set(set)
        .where(whereAnd(...where))
        .returning()
    )[0] as RowOf<T> | undefined) ?? null
  );
}

export async function updateFresh<T extends IdTable & { updatedAt: AnyPgColumn }>(
  db: DbHandle,
  table: T,
  id: string,
  patch: PgUpdateSetSource<T>,
  expectedUpdatedAt: Date | undefined,
  staleMessage: string,
): Promise<RowOf<T> | null> {
  const row = await updateById(
    db,
    table,
    id,
    { ...patch, updatedAt: touchUpdatedAt(table.updatedAt) } as PgUpdateSetSource<T>,
    expectedUpdatedAt !== undefined ? notStale(table.updatedAt, expectedUpdatedAt) : undefined,
  );
  if (!row && expectedUpdatedAt !== undefined && (await getById(db, table, id))) {
    throw new AppError('CONFLICT_STALE', staleMessage);
  }
  return row;
}

export const updateById = <T extends KeysetTable>(
  db: DbHandle,
  table: T,
  id: string,
  set: PgUpdateSetSource<T>,
  ...where: (SQL | undefined)[]
) => updateOne(db, table, set, eq(table.id, id), ...where);

export async function updateCount<T extends AnyPgTable>(
  db: DbHandle,
  table: T,
  set: PgUpdateSetSource<T>,
  ...where: (SQL | undefined)[]
): Promise<number> {
  return (
    await db
      .update(table)
      .set(set)
      .where(whereAnd(...where))
      .returning()
  ).length;
}

export const updateExists = async <T extends AnyPgTable>(
  db: DbHandle,
  table: T,
  set: PgUpdateSetSource<T>,
  ...where: (SQL | undefined)[]
) => (await updateCount(db, table, set, ...where)) > 0;

export async function deleteOne<T extends AnyPgTable>(
  db: DbHandle,
  table: T,
  ...where: (SQL | undefined)[]
): Promise<RowOf<T> | null> {
  return (
    ((
      await db
        .delete(table)
        .where(whereAnd(...where))
        .returning()
    )[0] as RowOf<T> | undefined) ?? null
  );
}

export async function deleteWhere<T extends AnyPgTable>(
  db: DbHandle,
  table: T,
  ...where: (SQL | undefined)[]
): Promise<boolean> {
  return (
    (
      await db
        .delete(table)
        .where(whereAnd(...where))
        .returning()
    ).length > 0
  );
}

export const deleteById = <T extends KeysetTable>(db: DbHandle, table: T, id: string, ...where: (SQL | undefined)[]) =>
  deleteWhere(db, table, eq(table.id, id), ...where);

export async function countWhere(db: DbHandle, table: AnyPgTable, ...where: (SQL | undefined)[]): Promise<number> {
  const [row] = await db
    .select({ total: count() })
    .from(table)
    .where(whereAnd(...where));
  return Number(row?.total ?? 0);
}

export async function existsWhere(db: DbHandle, table: AnyPgTable, ...where: (SQL | undefined)[]): Promise<boolean> {
  return (
    (
      await db
        .select({ one: sql<number>`1` })
        .from(table)
        .where(whereAnd(...where))
        .limit(1)
    ).length > 0
  );
}

export async function groupByCol<T extends AnyPgTable, K extends keyof RowOf<T>>(
  db: DbHandle,
  table: T,
  col: AnyPgColumn,
  ids: string[],
  key: K,
  orderBy?: (SQL | AnyPgColumn)[],
): Promise<Map<string, RowOf<T>[]>> {
  if (ids.length === 0) return new Map();
  const rows = await listRows(db, table, {
    where: [inArray(col, ids)],
    ...(orderBy ? { orderBy } : {}),
  });
  return Map.groupBy(rows, (row) => String(row[key]));
}

export async function rethrowUnique<T>(fn: () => Promise<T>, onUnique: (err: unknown) => never): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (isPgCode(err, '23505')) onUnique(err);
    throw err;
  }
}

function hasPgCause(err: unknown, match: (cause: object) => boolean): boolean {
  let cause: unknown = err;
  for (let depth = 0; depth < 5 && typeof cause === 'object' && cause !== null; depth += 1) {
    if (match(cause)) return true;
    cause = 'cause' in cause ? cause.cause : undefined;
  }
  return false;
}

export const isPgCode = (err: unknown, code: string) => hasPgCause(err, (c) => 'errno' in c && c.errno === code);

export const isPgConstraint = (err: unknown, codes: string[], constraint: string) =>
  hasPgCause(
    err,
    (c) => 'errno' in c && 'constraint' in c && codes.some((k) => c.errno === k) && c.constraint === constraint,
  );

export const touchUpdatedAt = (column: AnyColumn) =>
  sql`greatest(now(), date_trunc('milliseconds', ${column}) + interval '1 millisecond')`;

export const notStale = (column: AnyColumn, expected: Date) =>
  sql`date_trunc('milliseconds', ${column}) = date_trunc('milliseconds', ${expected}::timestamptz)`;

export function logTailFields(options: {
  tailColumn: AnyColumn;
  truncatedColumn: AnyColumn;
  chunk: string;
  sourceTruncated?: boolean | undefined;
  limitBytes?: number | undefined;
}): { tail: SQL; truncated: SQL } {
  const limit = options.limitBytes ?? 64 * 1024;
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
    truncated: sql`${options.truncatedColumn} or ${options.sourceTruncated ?? false} or octet_length(${joined}) > ${limit}`,
  };
}

// ── Shared Locks & Cross-Domain Primitives ──

export const AGENT_BINDINGS_LOCK_KEY = 'agentport.subagent-bindings';

const lockXact = async (tx: Transaction, key: string) => {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`);
};

const lockXactShared = async (tx: Transaction, key: string) => {
  await tx.execute(sql`select pg_advisory_xact_lock_shared(hashtext(${key}))`);
};

export const lockAgentBindings = (tx: Transaction) => lockXact(tx, AGENT_BINDINGS_LOCK_KEY);
export const lockConcurrentRuns = (tx: Transaction, ownerBusinessId: string) =>
  lockXact(tx, `concurrent_runs:${ownerBusinessId}`);
export const lockAuditChain = (tx: Transaction) => lockXact(tx, 'agentport.audit-chain');
export const lockBootstrap = (tx: Transaction) => lockXact(tx, 'agentport:bootstrap');
export const lockDefaultRuntimeEnvironment = (tx: Transaction) => lockXact(tx, 'agentport.runtime-environment-default');
export const lockKnowledgeSyncSource = (tx: Transaction, sourceId: string) =>
  lockXact(tx, `agentport.knowledge-sync:${sourceId}`);
export const lockPolicyApproval = (tx: Transaction, requestedBy: string, payloadHash: string, destination: string) =>
  lockXact(tx, `agentport.policy-approval:${JSON.stringify([requestedBy, payloadHash, destination])}`);

export async function lockRunResources(tx: Transaction, agentId: string, subAgentIds?: string[]) {
  await lockXactShared(tx, AGENT_BINDINGS_LOCK_KEY);
  const children = await pluck(tx, S.agents, S.agents.id, {
    where: [
      subAgentIds === undefined ? eq(S.agents.parentId, agentId) : inArray(S.agents.id, subAgentIds),
      eq(S.agents.enabled, true),
    ],
    orderBy: [asc(S.agents.id)],
  });
  for (const id of [...new Set([agentId, ...children])].sort()) {
    await lockXactShared(tx, `agent:${id}`);
  }
}

export const resourceTables = {
  knowledge_base: S.knowledgeBases,
  data_domain: S.dataDomains,
  skill: S.skills,
  server: S.servers,
  plugin: S.plugins,
  runtime_environment: S.runtimeEnvironments,
};

export const getRunChannelAccess = async (
  db: DbHandle,
  i: { channelId: string; agentId: string; conversationId: string; businessId: string },
) =>
  first(
    await db
      .select({
        role: S.channelMembers.role,
        archivedAt: S.channels.archivedAt,
        bindingStatus: S.channelAgentBindings.status,
        conversationChannelId: S.conversations.channelId,
        conversationAgentId: S.conversations.agentId,
      })
      .from(S.channelAgentBindings)
      .innerJoin(S.conversations, eq(S.conversations.id, i.conversationId))
      .innerJoin(S.channels, eq(S.channels.id, i.channelId))
      .leftJoin(
        S.channelMembers,
        and(eq(S.channelMembers.channelId, i.channelId), eq(S.channelMembers.businessId, i.businessId)),
      )
      .where(
        and(
          eq(S.channelAgentBindings.channelId, i.channelId),
          eq(S.channelAgentBindings.agentId, i.agentId),
          eq(S.channelAgentBindings.conversationId, i.conversationId),
        ),
      )
      .limit(1),
  );

export const markChannelWakeEnqueued = (db: DbHandle, i: { id: string; claimedAt: Date }) =>
  updateExists(
    db,
    S.channelWakes,
    { status: 'enqueued', updatedAt: new Date() },
    eq(S.channelWakes.id, i.id),
    eq(S.channelWakes.status, 'dispatching'),
    eq(S.channelWakes.claimedAt, i.claimedAt),
  );

export function resourceScopeWhere(access: ResourceAccessFilter, idCol: SQLWrapper, ownerCol: SQLWrapper) {
  if (access.platform) return undefined;
  const v: SQL[] = [];
  if (access.own) v.push(sql`${ownerCol} = ${access.businessId}`);
  if (access.grantedIds.length > 0) v.push(inArray(idCol, [...access.grantedIds]));
  return v.length === 0 ? sql`false` : sql`(${sql.join(v, sql` or `)})`;
}

export async function createNotification(
  db: DbHandle,
  input: Omit<typeof S.notifications.$inferInsert, 'id' | 'readAt' | 'createdAt'>,
) {
  await db
    .insert(S.notifications)
    .values({ id: newId('notification'), ...input })
    .onConflictDoNothing();
}

export const PRUNE_BATCH = 1000;

export const execCount = (res: unknown) => Number((res as { count?: number } | null | undefined)?.count ?? 0);

export async function pruneInBatches(step: (limit: number) => Promise<number>, limit = PRUNE_BATCH): Promise<number> {
  let total = 0;
  while (true) {
    const n = await step(limit);
    total += n;
    if (n < limit) return total;
  }
}

export async function listAlertRecipientBusinessIds(db: DbHandle) {
  return (
    await db
      .selectDistinct({ businessId: S.authUsers.businessId })
      .from(S.authUsers)
      .innerJoin(S.userRoles, eq(S.userRoles.businessId, S.authUsers.businessId))
      .innerJoin(S.roles, eq(S.roles.id, S.userRoles.roleId))
      .where(and(eq(S.roles.systemKey, 'admin'), eq(S.authUsers.disabled, false)))
  ).map((r) => r.businessId);
}
