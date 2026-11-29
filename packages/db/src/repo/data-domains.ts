import { AppError } from '@agentport/core';
import type { ResourceAccessFilter } from '@agentport/shared';
import { and, asc, desc, eq, inArray, lt } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import {
  dataDomainEnrichmentProposals,
  dataDomainIdentities,
  dataDomainQueryApprovals,
  dataDomainQueryLogs,
  dataDomains,
  dataDomainVersions,
} from '../schema.js';
import { resourceScopeWhere } from './access.js';
import { deleteWhere, existsWhere, firstOrNull, getById, insertOne } from './crud.js';
import { logTailFields } from './log-tail.js';
import { type CursorPage, keysetQueryPage } from './pagination.js';
import { isPgCode } from './pg-errors.js';
import { definedPatch, eqIf } from './query-helpers.js';
import {
  appendBuildLog,
  claimQueuedBuild,
  failStaleBuilds,
  publishOnlineVersion,
  transitionBuildStatus,
} from './versioned-build.js';

export type DataDomainRow = typeof dataDomains.$inferSelect;
export type DataDomainVersionRow = typeof dataDomainVersions.$inferSelect;
export type DataDomainIdentityRow = typeof dataDomainIdentities.$inferSelect;
export type DataDomainQueryLogRow = typeof dataDomainQueryLogs.$inferSelect;
export type DataDomainQueryApprovalRow = typeof dataDomainQueryApprovals.$inferSelect;
export type DataDomainEnrichmentProposalRow = typeof dataDomainEnrichmentProposals.$inferSelect;

export type DataDomainInput = Pick<
  typeof dataDomains.$inferInsert,
  | 'name'
  | 'slug'
  | 'description'
  | 'datasource'
  | 'connectionEncrypted'
  | 'queryApprovalMode'
  | 'createdBy'
  | 'ownerBusinessId'
>;

export type DataDomainPatch = Partial<
  Pick<
    DataDomainInput,
    | 'name'
    | 'slug'
    | 'description'
    | 'datasource'
    | 'connectionEncrypted'
    | 'queryApprovalMode'
    | 'ownerBusinessId'
  >
>;

function rethrowSlugConflict(err: unknown): never {
  if (isPgCode(err, '23505')) {
    throw new AppError('CONFLICT', '数据域标识已被占用，请换一个');
  }
  throw err;
}

export function listDataDomainPage(
  db: DbHandle,
  options: { access: ResourceAccessFilter; cursor?: string | undefined; limit: number },
): Promise<CursorPage<DataDomainRow> | null> {
  return keysetQueryPage(db, {
    table: dataDomains,
    cursor: options.cursor,
    limit: options.limit,
    direction: 'asc',
    where: [resourceScopeWhere(options.access, dataDomains.id, dataDomains.ownerBusinessId)],
  });
}

export function getDataDomain(db: DbHandle, id: string): Promise<DataDomainRow | null> {
  return getById(db, dataDomains, id);
}

export async function createDataDomain(
  db: DbHandle,
  input: DataDomainInput,
): Promise<DataDomainRow> {
  try {
    const rows = await db
      .insert(dataDomains)
      .values({ id: newId('dataDomain'), ...input })
      .returning();
    return insertOne(rows, 'data domain');
  } catch (err) {
    rethrowSlugConflict(err);
  }
}

export async function updateDataDomain(
  db: DbHandle,
  id: string,
  patch: DataDomainPatch,
): Promise<DataDomainRow | null> {
  try {
    const rows = await db
      .update(dataDomains)
      .set({ ...definedPatch(patch), updatedAt: new Date() })
      .where(eq(dataDomains.id, id))
      .returning();
    return firstOrNull(rows);
  } catch (err) {
    rethrowSlugConflict(err);
  }
}

export async function deleteDataDomain(db: Transaction, id: string): Promise<boolean> {
  const [row] = await db
    .select({ id: dataDomains.id })
    .from(dataDomains)
    .where(eq(dataDomains.id, id))
    .limit(1)
    .for('update');
  if (!row) return false;
  if (
    await existsWhere(
      db,
      dataDomainVersions,
      and(
        eq(dataDomainVersions.dataDomainId, id),
        inArray(dataDomainVersions.status, ['queued', 'building']),
      ),
    )
  ) {
    throw new AppError('CONFLICT', '数据域仍有排队或构建中的版本，请等待构建结束');
  }
  await db.update(dataDomains).set({ onlineVersionId: null }).where(eq(dataDomains.id, id));
  await db.delete(dataDomains).where(eq(dataDomains.id, id));
  return true;
}

export async function insertDataDomainVersion(
  db: DbHandle,
  dataDomainId: string,
  projectFiles: Record<string, string>,
): Promise<DataDomainVersionRow> {
  const rows = await db
    .insert(dataDomainVersions)
    .values({ id: newId('dataDomainVersion'), dataDomainId, projectFiles })
    .returning();
  return insertOne(rows, 'data domain version');
}

export async function createDataDomainVersion(
  db: Database,
  dataDomainId: string,
  projectFiles: Record<string, string>,
): Promise<DataDomainVersionRow | null> {
  return db.transaction(async (tx) => {
    const [domain] = await tx
      .select({ id: dataDomains.id })
      .from(dataDomains)
      .where(eq(dataDomains.id, dataDomainId))
      .limit(1)
      .for('share');
    if (!domain) return null;
    return insertDataDomainVersion(tx, dataDomainId, projectFiles);
  });
}

export function getDataDomainVersion(
  db: DbHandle,
  versionId: string,
): Promise<DataDomainVersionRow | null> {
  return getById(db, dataDomainVersions, versionId);
}

export function listDataDomainVersions(
  db: DbHandle,
  dataDomainId: string,
): Promise<DataDomainVersionRow[]> {
  return db
    .select()
    .from(dataDomainVersions)
    .where(eq(dataDomainVersions.dataDomainId, dataDomainId))
    .orderBy(desc(dataDomainVersions.createdAt), desc(dataDomainVersions.id));
}

export function claimDataDomainVersionBuild(
  db: DbHandle,
  versionId: string,
): Promise<DataDomainVersionRow | null> {
  return claimQueuedBuild(db, dataDomainVersions, versionId, {
    status: 'building',
    updatedAt: new Date(),
  });
}

export function completeDataDomainVersionBuild(
  db: DbHandle,
  versionId: string,
  mdlManifest: string,
): Promise<DataDomainVersionRow | null> {
  return transitionBuildStatus(db, dataDomainVersions, {
    versionId,
    fromStatus: 'building',
    set: { status: 'ready', mdlManifest, updatedAt: new Date() },
  });
}

export function failDataDomainVersionBuild(
  db: DbHandle,
  versionId: string,
  expectedStatus: 'queued' | 'building',
): Promise<DataDomainVersionRow | null> {
  return transitionBuildStatus(db, dataDomainVersions, {
    versionId,
    fromStatus: expectedStatus,
    set: { status: 'failed', updatedAt: new Date() },
  });
}

export function listStaleBuildingDataDomainVersions(
  db: DbHandle,
  olderThan: Date,
): Promise<DataDomainVersionRow[]> {
  return db
    .select()
    .from(dataDomainVersions)
    .where(
      and(eq(dataDomainVersions.status, 'building'), lt(dataDomainVersions.updatedAt, olderThan)),
    );
}

export async function failStaleDataDomainVersionBuild(
  db: DbHandle,
  versionId: string,
  olderThan: Date,
  text: string,
): Promise<DataDomainVersionRow | null> {
  const { tail, truncated } = logTailFields({
    tailColumn: dataDomainVersions.logTail,
    truncatedColumn: dataDomainVersions.logTruncated,
    chunk: text,
    sourceTruncated: false,
  });
  const rows = await failStaleBuilds(db, dataDomainVersions, {
    timestampColumn: dataDomainVersions.updatedAt,
    olderThan,
    versionId,
    set: { status: 'failed', logTail: tail, logTruncated: truncated, updatedAt: new Date() },
  });
  return firstOrNull(rows);
}

export function appendDataDomainVersionLog(
  db: DbHandle,
  versionId: string,
  chunk: string,
  sourceTruncated = false,
): Promise<void> {
  return appendBuildLog(db, {
    table: dataDomainVersions,
    versionId,
    tailColumn: dataDomainVersions.logTail,
    truncatedColumn: dataDomainVersions.logTruncated,
    chunk,
    sourceTruncated,
    set: ({ tail, truncated }) => ({
      logTail: tail,
      logTruncated: truncated,
      updatedAt: new Date(),
    }),
  });
}

export function publishDataDomainVersion(
  db: Database,
  dataDomainId: string,
  versionId: string,
): Promise<DataDomainRow | null> {
  return publishOnlineVersion(db, {
    parentTable: dataDomains,
    versionTable: dataDomainVersions,
    parentId: dataDomainId,
    versionId,
    versionParentColumn: dataDomainVersions.dataDomainId,
    notFoundMessage: '该版本不属于当前数据域',
  });
}

export function listDataDomainIdentities(
  db: DbHandle,
  dataDomainId: string,
): Promise<DataDomainIdentityRow[]> {
  return db
    .select()
    .from(dataDomainIdentities)
    .where(eq(dataDomainIdentities.dataDomainId, dataDomainId))
    .orderBy(asc(dataDomainIdentities.businessId));
}

export async function upsertDataDomainIdentity(
  db: DbHandle,
  dataDomainId: string,
  businessId: string,
  properties: Record<string, string>,
): Promise<DataDomainIdentityRow> {
  const rows = await db
    .insert(dataDomainIdentities)
    .values({ id: newId('dataDomainIdentity'), dataDomainId, businessId, properties })
    .onConflictDoUpdate({
      target: [dataDomainIdentities.dataDomainId, dataDomainIdentities.businessId],
      set: { properties, updatedAt: new Date() },
    })
    .returning();
  return insertOne(rows, 'data domain identity');
}

export function deleteDataDomainIdentity(
  db: DbHandle,
  dataDomainId: string,
  businessId: string,
): Promise<boolean> {
  return deleteWhere(
    db,
    dataDomainIdentities,
    and(
      eq(dataDomainIdentities.dataDomainId, dataDomainId),
      eq(dataDomainIdentities.businessId, businessId),
    ),
  );
}

export async function resolveDataDomainSessionProperties(
  db: DbHandle,
  dataDomainId: string,
  businessId: string,
): Promise<Record<string, string> | null> {
  const [row] = await db
    .select({ properties: dataDomainIdentities.properties })
    .from(dataDomainIdentities)
    .where(
      and(
        eq(dataDomainIdentities.dataDomainId, dataDomainId),
        eq(dataDomainIdentities.businessId, businessId),
      ),
    )
    .limit(1);
  return row?.properties ?? null;
}

export async function writeDataDomainQueryLog(
  db: DbHandle,
  entry: {
    dataDomainId: string;
    versionId: string | null;
    serverId: string;
    runId: string;
    actorBusinessId: string | null;
    sqlSummary: string;
    rowCount: number | null;
    status: 'ok' | 'error';
    durationMs: number;
  },
): Promise<void> {
  await db.insert(dataDomainQueryLogs).values({ id: newId('dataDomainQueryLog'), ...entry });
}

export function listDataDomainQueryLogs(
  db: DbHandle,
  options: {
    dataDomainId: string;
    limit: number;
    cursor?: string;
    status?: 'ok' | 'error';
    runId?: string;
  },
): Promise<CursorPage<DataDomainQueryLogRow> | null> {
  return keysetQueryPage(db, {
    table: dataDomainQueryLogs,
    cursor: options.cursor,
    limit: options.limit,
    where: [
      eq(dataDomainQueryLogs.dataDomainId, options.dataDomainId),
      eqIf(dataDomainQueryLogs.status, options.status),
      eqIf(dataDomainQueryLogs.runId, options.runId),
    ],
  });
}

export async function getLatestDataDomainQueryApproval(
  db: DbHandle,
  options: { dataDomainId: string; runId: string; sqlHash: string },
): Promise<DataDomainQueryApprovalRow | null> {
  const rows = await db
    .select()
    .from(dataDomainQueryApprovals)
    .where(
      and(
        eq(dataDomainQueryApprovals.dataDomainId, options.dataDomainId),
        eq(dataDomainQueryApprovals.runId, options.runId),
        eq(dataDomainQueryApprovals.sqlHash, options.sqlHash),
      ),
    )
    .orderBy(desc(dataDomainQueryApprovals.requestedAt), desc(dataDomainQueryApprovals.id))
    .limit(1);
  return firstOrNull(rows);
}

export async function requestDataDomainQueryApproval(
  db: DbHandle,
  entry: {
    dataDomainId: string;
    serverId: string;
    runId: string;
    actorBusinessId: string | null;
    sqlText: string;
    sqlHash: string;
  },
): Promise<DataDomainQueryApprovalRow> {
  const [inserted] = await db
    .insert(dataDomainQueryApprovals)
    .values({ id: newId('dataDomainQueryApproval'), ...entry })
    .onConflictDoNothing()
    .returning();
  if (inserted) return inserted;
  const existing = await getLatestDataDomainQueryApproval(db, {
    dataDomainId: entry.dataDomainId,
    runId: entry.runId,
    sqlHash: entry.sqlHash,
  });
  if (existing) return existing;
  throw new Error('data domain query approval insert returned no row');
}

export async function decideDataDomainQueryApproval(
  db: DbHandle,
  options: {
    dataDomainId: string;
    approvalId: string;
    status: 'approved' | 'rejected';
    decidedByBusinessId: string;
    note: string;
  },
): Promise<DataDomainQueryApprovalRow | null> {
  const rows = await db
    .update(dataDomainQueryApprovals)
    .set({
      status: options.status,
      decidedAt: new Date(),
      decidedByBusinessId: options.decidedByBusinessId,
      decisionNote: options.note,
    })
    .where(
      and(
        eq(dataDomainQueryApprovals.id, options.approvalId),
        eq(dataDomainQueryApprovals.dataDomainId, options.dataDomainId),
        eq(dataDomainQueryApprovals.status, 'pending'),
      ),
    )
    .returning();
  return firstOrNull(rows);
}

export function listDataDomainQueryApprovals(
  db: DbHandle,
  options: {
    dataDomainId: string;
    limit: number;
    cursor?: string;
    status?: 'pending' | 'approved' | 'rejected';
  },
): Promise<CursorPage<DataDomainQueryApprovalRow> | null> {
  return keysetQueryPage(db, {
    table: dataDomainQueryApprovals,
    cursor: options.cursor,
    limit: options.limit,
    column: dataDomainQueryApprovals.requestedAt,
    where: [
      eq(dataDomainQueryApprovals.dataDomainId, options.dataDomainId),
      eqIf(dataDomainQueryApprovals.status, options.status),
    ],
  });
}

export async function createDataDomainEnrichmentProposal(
  db: Database,
  input: {
    dataDomainId: string;
    sourceVersionId: string;
    instruction: string;
    createdBy: string;
  },
): Promise<DataDomainEnrichmentProposalRow | null> {
  return db.transaction(async (tx) => {
    const [domain] = await tx
      .select({ id: dataDomains.id })
      .from(dataDomains)
      .where(eq(dataDomains.id, input.dataDomainId))
      .limit(1)
      .for('share');
    if (!domain) return null;
    const rows = await tx
      .insert(dataDomainEnrichmentProposals)
      .values({ id: newId('dataDomainEnrichmentProposal'), ...input })
      .returning();
    return insertOne(rows, 'data domain enrichment proposal');
  });
}

export function getDataDomainEnrichmentProposal(
  db: DbHandle,
  id: string,
): Promise<DataDomainEnrichmentProposalRow | null> {
  return getById(db, dataDomainEnrichmentProposals, id);
}

export function listDataDomainEnrichmentProposals(
  db: DbHandle,
  dataDomainId: string,
): Promise<DataDomainEnrichmentProposalRow[]> {
  return db
    .select()
    .from(dataDomainEnrichmentProposals)
    .where(eq(dataDomainEnrichmentProposals.dataDomainId, dataDomainId))
    .orderBy(desc(dataDomainEnrichmentProposals.createdAt), desc(dataDomainEnrichmentProposals.id));
}

export function completeDataDomainEnrichmentProposal(
  db: DbHandle,
  id: string,
  input: { summary: string; projectFiles: Record<string, string> },
): Promise<DataDomainEnrichmentProposalRow | null> {
  return transitionBuildStatus(db, dataDomainEnrichmentProposals, {
    versionId: id,
    fromStatus: 'generating',
    set: {
      status: 'ready',
      summary: input.summary,
      projectFiles: input.projectFiles,
      updatedAt: new Date(),
    },
  });
}

export function failDataDomainEnrichmentProposal(
  db: DbHandle,
  id: string,
  error: string,
): Promise<DataDomainEnrichmentProposalRow | null> {
  return transitionBuildStatus(db, dataDomainEnrichmentProposals, {
    versionId: id,
    fromStatus: 'generating',
    set: { status: 'failed', error, updatedAt: new Date() },
  });
}

export function listStaleGeneratingDataDomainEnrichmentProposals(
  db: DbHandle,
  olderThan: Date,
): Promise<DataDomainEnrichmentProposalRow[]> {
  return db
    .select()
    .from(dataDomainEnrichmentProposals)
    .where(
      and(
        eq(dataDomainEnrichmentProposals.status, 'generating'),
        lt(dataDomainEnrichmentProposals.updatedAt, olderThan),
      ),
    );
}

export function failStaleDataDomainEnrichmentProposal(
  db: DbHandle,
  id: string,
  olderThan: Date,
  error: string,
): Promise<DataDomainEnrichmentProposalRow | null> {
  return transitionBuildStatus(db, dataDomainEnrichmentProposals, {
    versionId: id,
    fromStatus: 'generating',
    extraWhere: lt(dataDomainEnrichmentProposals.updatedAt, olderThan),
    set: { status: 'failed', error, updatedAt: new Date() },
  });
}

export function claimDataDomainEnrichmentProposal(
  db: DbHandle,
  id: string,
): Promise<DataDomainEnrichmentProposalRow | null> {
  return transitionBuildStatus(db, dataDomainEnrichmentProposals, {
    versionId: id,
    fromStatus: 'generating',
    set: { updatedAt: new Date() },
  });
}

export function decideDataDomainEnrichmentProposal(
  db: DbHandle,
  input: {
    id: string;
    dataDomainId: string;
    status: 'approved' | 'rejected';
    decidedBy: string;
  },
): Promise<DataDomainEnrichmentProposalRow | null> {
  return transitionBuildStatus(db, dataDomainEnrichmentProposals, {
    versionId: input.id,
    fromStatus: 'ready',
    extraWhere: eq(dataDomainEnrichmentProposals.dataDomainId, input.dataDomainId),
    set: {
      status: input.status,
      decidedAt: new Date(),
      decidedByBusinessId: input.decidedBy,
      updatedAt: new Date(),
    },
  });
}
