import { AppError } from '@agentport/core';
import type { ResourceAccessFilter } from '@agentport/shared';
import { and, asc, desc, eq, inArray, lt } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as s from '../schema.js';
import { resourceScopeWhere } from './access.js';
import * as c from './crud.js';
import { keysetQueryPage } from './pagination.js';

type DataDomainInsert = Pick<
  typeof s.dataDomains.$inferInsert,
  | 'name'
  | 'slug'
  | 'description'
  | 'datasource'
  | 'connectionEncrypted'
  | 'queryApprovalMode'
  | 'createdBy'
  | 'ownerBusinessId'
>;
const rethrowSlug: (err: unknown) => never = (err) =>
  c.rethrowUnique(err, '数据域标识已被占用，请换一个');

export const listDataDomainPage = (
  db: DbHandle,
  options: { access: ResourceAccessFilter; cursor?: string | undefined; limit: number },
) =>
  keysetQueryPage(db, {
    table: s.dataDomains,
    cursor: options.cursor,
    limit: options.limit,
    direction: 'asc',
    where: [resourceScopeWhere(options.access, s.dataDomains.id, s.dataDomains.ownerBusinessId)],
  });

export const getDataDomain = (db: DbHandle, id: string) => c.getById(db, s.dataDomains, id);

export async function createDataDomain(db: DbHandle, input: DataDomainInsert) {
  try {
    return await c.insertNew(db, s.dataDomains, 'dataDomain', input);
  } catch (err) {
    rethrowSlug(err);
  }
}

export async function updateDataDomain(
  db: DbHandle,
  id: string,
  patch: Partial<Omit<DataDomainInsert, 'createdBy'>>,
) {
  try {
    return await c.updateById(db, s.dataDomains, id, c.touchPatch(patch));
  } catch (err) {
    rethrowSlug(err);
  }
}

export async function deleteDataDomain(db: Transaction, id: string) {
  if (!(await c.lockById(db, s.dataDomains, id))) return false;
  if (
    await c.existsWhere(
      db,
      s.dataDomainVersions,
      and(
        eq(s.dataDomainVersions.dataDomainId, id),
        inArray(s.dataDomainVersions.status, ['queued', 'building']),
      ),
    )
  ) {
    throw new AppError('CONFLICT', '数据域仍有排队或构建中的版本，请等待构建结束');
  }
  await c.updateById(db, s.dataDomains, id, { onlineVersionId: null });
  await c.deleteById(db, s.dataDomains, id);
  return true;
}

export const insertDataDomainVersion = (
  db: DbHandle,
  dataDomainId: string,
  projectFiles: Record<string, string>,
) => c.insertNew(db, s.dataDomainVersions, 'dataDomainVersion', { dataDomainId, projectFiles });

export const createDataDomainVersion = (
  db: Database,
  dataDomainId: string,
  projectFiles: Record<string, string>,
) =>
  db.transaction(async (tx) =>
    (await c.lockById(tx, s.dataDomains, dataDomainId, 'share'))
      ? insertDataDomainVersion(tx, dataDomainId, projectFiles)
      : null,
  );

export const getDataDomainVersion = (db: DbHandle, versionId: string) =>
  c.getById(db, s.dataDomainVersions, versionId);

export const listDataDomainVersions = (db: DbHandle, dataDomainId: string) =>
  c.listWhere(
    db,
    s.dataDomainVersions,
    eq(s.dataDomainVersions.dataDomainId, dataDomainId),
    desc(s.dataDomainVersions.createdAt),
    desc(s.dataDomainVersions.id),
  );

export const claimDataDomainVersionBuild = (db: DbHandle, versionId: string) =>
  c.claimQueuedBuild(db, s.dataDomainVersions, versionId, {
    status: 'building',
    updatedAt: new Date(),
  });

export const completeDataDomainVersionBuild = (
  db: DbHandle,
  versionId: string,
  mdlManifest: string,
) =>
  c.transitionBuildStatus(db, s.dataDomainVersions, {
    versionId,
    fromStatus: 'building',
    set: { status: 'ready', mdlManifest, updatedAt: new Date() },
  });

export const failDataDomainVersionBuild = (
  db: DbHandle,
  versionId: string,
  expectedStatus: 'queued' | 'building',
) =>
  c.transitionBuildStatus(db, s.dataDomainVersions, {
    versionId,
    fromStatus: expectedStatus,
    set: { status: 'failed', updatedAt: new Date() },
  });

export const listStaleBuildingDataDomainVersions = (db: DbHandle, olderThan: Date) =>
  c.listWhere(
    db,
    s.dataDomainVersions,
    and(eq(s.dataDomainVersions.status, 'building'), lt(s.dataDomainVersions.updatedAt, olderThan)),
  );

export async function failStaleDataDomainVersionBuild(
  db: DbHandle,
  versionId: string,
  olderThan: Date,
  text: string,
) {
  const { tail, truncated } = c.logTailFields({
    tailColumn: s.dataDomainVersions.logTail,
    truncatedColumn: s.dataDomainVersions.logTruncated,
    chunk: text,
    sourceTruncated: false,
  });
  return c.firstOrNull(
    await c.failStaleBuilds(db, s.dataDomainVersions, {
      timestampColumn: s.dataDomainVersions.updatedAt,
      olderThan,
      versionId,
      set: { status: 'failed', logTail: tail, logTruncated: truncated, updatedAt: new Date() },
    }),
  );
}

export const appendDataDomainVersionLog = (
  db: DbHandle,
  versionId: string,
  chunk: string,
  sourceTruncated = false,
) =>
  c.appendBuildLog(db, {
    table: s.dataDomainVersions,
    versionId,
    tailColumn: s.dataDomainVersions.logTail,
    truncatedColumn: s.dataDomainVersions.logTruncated,
    chunk,
    sourceTruncated,
    set: ({ tail, truncated }) => ({
      logTail: tail,
      logTruncated: truncated,
      updatedAt: new Date(),
    }),
  });

export const publishDataDomainVersion = (db: Database, dataDomainId: string, versionId: string) =>
  c.publishOnlineVersion(db, {
    parentTable: s.dataDomains,
    versionTable: s.dataDomainVersions,
    parentId: dataDomainId,
    versionId,
    versionParentColumn: s.dataDomainVersions.dataDomainId,
    notFoundMessage: '该版本不属于当前数据域',
  });

export const listDataDomainIdentities = (db: DbHandle, dataDomainId: string) =>
  c.listWhere(
    db,
    s.dataDomainIdentities,
    eq(s.dataDomainIdentities.dataDomainId, dataDomainId),
    asc(s.dataDomainIdentities.businessId),
  );

export async function upsertDataDomainIdentity(
  db: DbHandle,
  dataDomainId: string,
  businessId: string,
  properties: Record<string, string>,
) {
  return c.insertOne(
    await db
      .insert(s.dataDomainIdentities)
      .values({ id: newId('dataDomainIdentity'), dataDomainId, businessId, properties })
      .onConflictDoUpdate({
        target: [s.dataDomainIdentities.dataDomainId, s.dataDomainIdentities.businessId],
        set: { properties, updatedAt: new Date() },
      })
      .returning(),
    'data domain identity',
  );
}

export const deleteDataDomainIdentity = (db: DbHandle, dataDomainId: string, businessId: string) =>
  c.deleteWhere(
    db,
    s.dataDomainIdentities,
    and(
      eq(s.dataDomainIdentities.dataDomainId, dataDomainId),
      eq(s.dataDomainIdentities.businessId, businessId),
    ),
  );

export const resolveDataDomainSessionProperties = (
  db: DbHandle,
  dataDomainId: string,
  businessId: string,
) =>
  c.pickVal(
    db,
    s.dataDomainIdentities,
    s.dataDomainIdentities.properties,
    and(
      eq(s.dataDomainIdentities.dataDomainId, dataDomainId),
      eq(s.dataDomainIdentities.businessId, businessId),
    ),
  );

export async function writeDataDomainQueryLog(
  db: DbHandle,
  entry: Omit<typeof s.dataDomainQueryLogs.$inferInsert, 'id' | 'createdAt'>,
) {
  await db.insert(s.dataDomainQueryLogs).values({ id: newId('dataDomainQueryLog'), ...entry });
}

export const listDataDomainQueryLogs = (
  db: DbHandle,
  options: {
    dataDomainId: string;
    limit: number;
    cursor?: string;
    status?: 'ok' | 'error';
    runId?: string;
  },
) =>
  keysetQueryPage(db, {
    table: s.dataDomainQueryLogs,
    cursor: options.cursor,
    limit: options.limit,
    where: [
      eq(s.dataDomainQueryLogs.dataDomainId, options.dataDomainId),
      c.eqIf(s.dataDomainQueryLogs.status, options.status),
      c.eqIf(s.dataDomainQueryLogs.runId, options.runId),
    ],
  });

export const getLatestDataDomainQueryApproval = (
  db: DbHandle,
  options: { dataDomainId: string; runId: string; sqlHash: string },
) =>
  db
    .select()
    .from(s.dataDomainQueryApprovals)
    .where(
      and(
        eq(s.dataDomainQueryApprovals.dataDomainId, options.dataDomainId),
        eq(s.dataDomainQueryApprovals.runId, options.runId),
        eq(s.dataDomainQueryApprovals.sqlHash, options.sqlHash),
      ),
    )
    .orderBy(desc(s.dataDomainQueryApprovals.requestedAt), desc(s.dataDomainQueryApprovals.id))
    .limit(1)
    .then(c.firstOrNull);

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
) {
  const [inserted] = await db
    .insert(s.dataDomainQueryApprovals)
    .values({ id: newId('dataDomainQueryApproval'), ...entry })
    .onConflictDoNothing()
    .returning();
  if (inserted) return inserted;
  const existing = await getLatestDataDomainQueryApproval(db, entry);
  if (existing) return existing;
  throw new Error('data domain query approval insert returned no row');
}

export const decideDataDomainQueryApproval = (
  db: DbHandle,
  options: {
    dataDomainId: string;
    approvalId: string;
    status: 'approved' | 'rejected';
    decidedByBusinessId: string;
    note: string;
  },
) =>
  c.updateOne(
    db,
    s.dataDomainQueryApprovals,
    and(
      eq(s.dataDomainQueryApprovals.id, options.approvalId),
      eq(s.dataDomainQueryApprovals.dataDomainId, options.dataDomainId),
      eq(s.dataDomainQueryApprovals.status, 'pending'),
    ),
    {
      status: options.status,
      decidedAt: new Date(),
      decidedByBusinessId: options.decidedByBusinessId,
      decisionNote: options.note,
    },
  );

export const listDataDomainQueryApprovals = (
  db: DbHandle,
  options: {
    dataDomainId: string;
    limit: number;
    cursor?: string;
    status?: 'pending' | 'approved' | 'rejected';
  },
) =>
  keysetQueryPage(db, {
    table: s.dataDomainQueryApprovals,
    cursor: options.cursor,
    limit: options.limit,
    column: s.dataDomainQueryApprovals.requestedAt,
    where: [
      eq(s.dataDomainQueryApprovals.dataDomainId, options.dataDomainId),
      c.eqIf(s.dataDomainQueryApprovals.status, options.status),
    ],
  });

export const createDataDomainEnrichmentProposal = (
  db: Database,
  input: { dataDomainId: string; sourceVersionId: string; instruction: string; createdBy: string },
) =>
  db.transaction(async (tx) =>
    (await c.lockById(tx, s.dataDomains, input.dataDomainId, 'share'))
      ? c.insertNew(tx, s.dataDomainEnrichmentProposals, 'dataDomainEnrichmentProposal', input)
      : null,
  );

export const getDataDomainEnrichmentProposal = (db: DbHandle, id: string) =>
  c.getById(db, s.dataDomainEnrichmentProposals, id);

export const listDataDomainEnrichmentProposals = (db: DbHandle, dataDomainId: string) =>
  c.listWhere(
    db,
    s.dataDomainEnrichmentProposals,
    eq(s.dataDomainEnrichmentProposals.dataDomainId, dataDomainId),
    desc(s.dataDomainEnrichmentProposals.createdAt),
    desc(s.dataDomainEnrichmentProposals.id),
  );

export const completeDataDomainEnrichmentProposal = (
  db: DbHandle,
  id: string,
  input: { summary: string; projectFiles: Record<string, string> },
) =>
  c.transitionBuildStatus(db, s.dataDomainEnrichmentProposals, {
    versionId: id,
    fromStatus: 'generating',
    set: {
      status: 'ready',
      summary: input.summary,
      projectFiles: input.projectFiles,
      updatedAt: new Date(),
    },
  });

export const failDataDomainEnrichmentProposal = (db: DbHandle, id: string, error: string) =>
  c.transitionBuildStatus(db, s.dataDomainEnrichmentProposals, {
    versionId: id,
    fromStatus: 'generating',
    set: { status: 'failed', error, updatedAt: new Date() },
  });

export const listStaleGeneratingDataDomainEnrichmentProposals = (db: DbHandle, olderThan: Date) =>
  c.listWhere(
    db,
    s.dataDomainEnrichmentProposals,
    and(
      eq(s.dataDomainEnrichmentProposals.status, 'generating'),
      lt(s.dataDomainEnrichmentProposals.updatedAt, olderThan),
    ),
  );

export const failStaleDataDomainEnrichmentProposal = (
  db: DbHandle,
  id: string,
  olderThan: Date,
  error: string,
) =>
  c.transitionBuildStatus(db, s.dataDomainEnrichmentProposals, {
    versionId: id,
    fromStatus: 'generating',
    extraWhere: lt(s.dataDomainEnrichmentProposals.updatedAt, olderThan),
    set: { status: 'failed', error, updatedAt: new Date() },
  });

export const claimDataDomainEnrichmentProposal = (db: DbHandle, id: string) =>
  c.transitionBuildStatus(db, s.dataDomainEnrichmentProposals, {
    versionId: id,
    fromStatus: 'generating',
    set: { updatedAt: new Date() },
  });

export const decideDataDomainEnrichmentProposal = (
  db: DbHandle,
  input: { id: string; dataDomainId: string; status: 'approved' | 'rejected'; decidedBy: string },
) =>
  c.transitionBuildStatus(db, s.dataDomainEnrichmentProposals, {
    versionId: input.id,
    fromStatus: 'ready',
    extraWhere: eq(s.dataDomainEnrichmentProposals.dataDomainId, input.dataDomainId),
    set: {
      status: input.status,
      decidedAt: new Date(),
      decidedByBusinessId: input.decidedBy,
      updatedAt: new Date(),
    },
  });
