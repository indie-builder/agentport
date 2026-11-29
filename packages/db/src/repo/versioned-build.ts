import { AppError } from '@agentport/core';
import { and, eq, inArray, lt, type SQL } from 'drizzle-orm';
import type { PgColumn, PgTable, PgUpdateSetSource } from 'drizzle-orm/pg-core';
import type { Database, DbHandle, Transaction } from '../client.js';
import { firstOrNull } from './crud.js';
import { logTailFields } from './log-tail.js';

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

export async function transitionBuildStatus<TTable extends BuildVersionTable>(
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
  const rows = await db
    .update(table)
    .set(options.set)
    .where(and(eq(table.id, options.versionId), statusCond, options.extraWhere))
    .returning();
  return firstOrNull(rows as TTable['$inferSelect'][]);
}

export function claimQueuedBuild<TTable extends BuildVersionTable>(
  db: DbHandle,
  table: TTable,
  versionId: string,
  set: PgUpdateSetSource<TTable>,
) {
  return transitionBuildStatus(db, table, { versionId, fromStatus: 'queued', set });
}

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
  const rows = await db
    .update(table)
    .set(options.set)
    .where(
      and(
        options.versionId === undefined ? undefined : eq(table.id, options.versionId),
        eq(table.status, 'building'),
        lt(options.timestampColumn, options.olderThan),
      ),
    )
    .returning();
  return rows as TTable['$inferSelect'][];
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
    const rows = await tx
      .update(options.parentTable)
      .set({
        onlineVersionId: options.versionId,
        updatedAt: new Date(),
      } as PgUpdateSetSource<TParent>)
      .where(eq(options.parentTable.id, options.parentId))
      .returning();
    return firstOrNull(rows as TParent['$inferSelect'][]);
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
    const updated = await tx
      .update(options.parentTable)
      .set({
        onlineVersionId: options.versionId,
        updatedAt: new Date(),
      } as PgUpdateSetSource<TParent>)
      .where(eq(options.parentTable.id, options.parentId))
      .returning({ id: options.parentTable.id });
    return updated.length > 0;
  });
}
