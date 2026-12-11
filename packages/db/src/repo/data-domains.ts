import { AppError, parseWrenMdl } from '@agentport/core';
import type { ResourceAccessFilter } from '@agentport/shared';
import { and, asc, desc, eq, inArray, lt } from 'drizzle-orm';

import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import { resourceScopeWhere } from './access.js';
import * as C from './crud.js';

const {
  dataDomainEnrichmentProposals: ddep,
  dataDomainIdentities: ddi,
  dataDomainQueryApprovals: ddqa,
  dataDomainQueryLogs: ddql,
  dataDomains: dd,
  dataDomainVersions: ddv,
} = S;

export type DataDomainRow = typeof dd.$inferSelect;
export type DataDomainVersionRow = typeof ddv.$inferSelect;

const throwSlugConflict = (): never => {
  throw new AppError('CONFLICT', '数据域标识已被占用，请换一个');
};

const ddLogTail = (chunk: string, sourceTruncated: boolean) => {
  const { tail, truncated } = C.logTailFields({
    tailColumn: ddv.logTail,
    truncatedColumn: ddv.logTruncated,
    chunk,
    sourceTruncated,
  });
  return { logTail: tail, logTruncated: truncated };
};

export const listDataDomainPage = (
  db: DbHandle,
  o: { access: ResourceAccessFilter; cursor?: string | undefined; limit: number },
) =>
  C.listKeyset(db, dd, {
    cursor: o.cursor,
    limit: o.limit,
    direction: 'asc',
    where: [resourceScopeWhere(o.access, dd.id, dd.ownerBusinessId)],
  });

export const getDataDomain = (db: DbHandle, id: string) => C.getById(db, dd, id);

export const getDataDomainForUpdate = (tx: Transaction, id: string) => C.forUpd(tx, dd, eq(dd.id, id));

export const createDataDomain = (
  db: DbHandle,
  i: Pick<
    typeof dd.$inferInsert,
    | 'name'
    | 'slug'
    | 'description'
    | 'datasource'
    | 'connectionEncrypted'
    | 'queryApprovalMode'
    | 'createdBy'
    | 'ownerBusinessId'
  >,
) => C.rethrowUnique(() => C.insertOne(db, dd, { id: newId('dataDomain'), ...i }), throwSlugConflict);

export const updateDataDomain = (
  db: DbHandle,
  id: string,
  patch: C.PatchOf<
    Pick<
      typeof dd.$inferInsert,
      'name' | 'slug' | 'description' | 'datasource' | 'connectionEncrypted' | 'queryApprovalMode' | 'ownerBusinessId'
    >
  > & { onlineVersionId?: null },
) =>
  C.rethrowUnique(() => C.updateById(db, dd, id, C.patchFields(patch, { updatedAt: new Date() })), throwSlugConflict);

export async function deleteDataDomain(db: Transaction, id: string) {
  if (!(await C.forUpd(db, dd, eq(dd.id, id)))) return false;
  if (await C.existsWhere(db, ddv, eq(ddv.dataDomainId, id), inArray(ddv.status, ['queued', 'building'])))
    throw new AppError('CONFLICT', '数据域仍有排队或构建中的版本，请等待构建结束');
  if (await C.existsWhere(db, ddep, eq(ddep.dataDomainId, id), inArray(ddep.status, ['queued', 'generating'])))
    throw new AppError('CONFLICT', '数据域仍有排队或生成中的 enrich 提案，请等待完成');
  await db.update(dd).set({ onlineVersionId: null }).where(eq(dd.id, id));
  await db.delete(dd).where(eq(dd.id, id));
  return true;
}

export const lockDataDomainShare = async (tx: Transaction, id: string) =>
  (await tx.select({ id: dd.id }).from(dd).where(eq(dd.id, id)).limit(1).for('share')).length > 0;

export const insertDataDomainVersion = (db: DbHandle, dataDomainId: string, projectFiles: Record<string, string>) =>
  C.insertOne(db, ddv, { id: newId('dataDomainVersion'), dataDomainId, projectFiles });

export const insertReadyDataDomainVersion = (
  db: DbHandle,
  dataDomainId: string,
  projectFiles: Record<string, string>,
  mdlManifest: string,
  logTail = '',
  logTruncated = false,
) =>
  db.transaction(async (tx) =>
    (await lockDataDomainShare(tx, dataDomainId))
      ? C.insertOne(tx, ddv, {
          id: newId('dataDomainVersion'),
          dataDomainId,
          status: 'ready',
          projectFiles,
          mdlManifest,
          logTail,
          logTruncated,
        })
      : null,
  );

export const createDataDomainVersion = (db: Database, dataDomainId: string, projectFiles: Record<string, string>) =>
  db.transaction(async (tx) =>
    (await lockDataDomainShare(tx, dataDomainId)) ? insertDataDomainVersion(tx, dataDomainId, projectFiles) : null,
  );

export const getDataDomainVersion = (db: DbHandle, id: string) => C.getById(db, ddv, id);
export const listDataDomainVersions = (db: DbHandle, dataDomainId: string) =>
  C.listRows(db, ddv, {
    where: [eq(ddv.dataDomainId, dataDomainId)],
    orderBy: [desc(ddv.createdAt), desc(ddv.id)],
  });

export const claimDataDomainVersionBuild = (db: DbHandle, id: string) =>
  C.updateById(db, ddv, id, { status: 'building', updatedAt: new Date() }, eq(ddv.status, 'queued'));

export const requeueDataDomainVersionBuild = (db: DbHandle, dataDomainId: string, versionId: string) =>
  C.updateById(
    db,
    ddv,
    versionId,
    { status: 'queued', logTail: '', logTruncated: false, mdlManifest: null, updatedAt: new Date() },
    eq(ddv.dataDomainId, dataDomainId),
    eq(ddv.status, 'failed'),
  );

export const completeDataDomainVersionBuild = (db: DbHandle, id: string, mdlManifest: string) =>
  C.updateById(db, ddv, id, { status: 'ready', mdlManifest, updatedAt: new Date() }, eq(ddv.status, 'building'));

export const failDataDomainVersionBuild = (db: DbHandle, id: string, expectedStatus: 'queued' | 'building') =>
  C.updateById(db, ddv, id, { status: 'failed', updatedAt: new Date() }, eq(ddv.status, expectedStatus));

export const listStaleBuildingDataDomainVersions = (db: DbHandle, olderThan: Date) =>
  C.listRows(db, ddv, { where: [eq(ddv.status, 'building'), lt(ddv.updatedAt, olderThan)] });

export const failStaleDataDomainVersionBuild = (db: DbHandle, id: string, olderThan: Date, text: string) =>
  C.updateById(
    db,
    ddv,
    id,
    { status: 'failed', ...ddLogTail(text, false), updatedAt: new Date() },
    eq(ddv.status, 'building'),
    lt(ddv.updatedAt, olderThan),
  );

export async function appendDataDomainVersionLog(db: DbHandle, id: string, chunk: string, sourceTruncated = false) {
  if (!chunk && !sourceTruncated) return;
  await db
    .update(ddv)
    .set({ ...ddLogTail(chunk, sourceTruncated), updatedAt: new Date() })
    .where(and(eq(ddv.id, id), eq(ddv.status, 'building')));
}

export const publishDataDomainVersion = (db: Database, dataDomainId: string, versionId: string) =>
  db.transaction(async (tx) => {
    const domain = await C.forUpd(tx, dd, eq(dd.id, dataDomainId));
    if (!domain) return null;
    const ver = await C.getOne(tx, ddv, eq(ddv.id, versionId), eq(ddv.dataDomainId, dataDomainId));
    if (!ver) throw new AppError('NOT_FOUND', '该版本不属于当前数据域');
    if (ver.status !== 'ready') throw new AppError('CONFLICT', '只有构建完成的版本才能设为线上版本');
    const mdl = ver.mdlManifest ? parseWrenMdl(ver.mdlManifest) : null;
    if (!mdl || mdl.dataSource.toLowerCase() !== domain.datasource.toLowerCase()) {
      throw new AppError('CONFLICT', '版本的数据源与当前数据域不一致，请重新构建');
    }
    return C.updateById(tx, dd, dataDomainId, {
      onlineVersionId: versionId,
      updatedAt: new Date(),
    });
  });

export const listDataDomainIdentities = (db: DbHandle, dataDomainId: string) =>
  C.listRows(db, ddi, {
    where: [eq(ddi.dataDomainId, dataDomainId)],
    orderBy: [asc(ddi.businessId)],
  });

export const upsertDataDomainIdentity = (
  db: DbHandle,
  dataDomainId: string,
  businessId: string,
  properties: Record<string, string>,
) =>
  C.upsertOne(
    db,
    ddi,
    { id: newId('dataDomainIdentity'), dataDomainId, businessId, properties },
    [ddi.dataDomainId, ddi.businessId],
    { properties, updatedAt: new Date() },
  );

export const deleteDataDomainIdentity = (db: DbHandle, dataDomainId: string, businessId: string) =>
  C.deleteWhere(db, ddi, eq(ddi.dataDomainId, dataDomainId), eq(ddi.businessId, businessId));

export const resolveDataDomainSessionProperties = async (db: DbHandle, dataDomainId: string, businessId: string) =>
  (await C.getOne(db, ddi, eq(ddi.dataDomainId, dataDomainId), eq(ddi.businessId, businessId)))?.properties ?? null;

export const writeDataDomainQueryLog = async (
  db: DbHandle,
  entry: Omit<typeof ddql.$inferInsert, 'id' | 'createdAt'>,
) => {
  await db.insert(ddql).values({ id: newId('dataDomainQueryLog'), ...entry, errorMessage: entry.errorMessage ?? '' });
};

export const listDataDomainQueryLogs = (
  db: DbHandle,
  o: {
    dataDomainId: string;
    limit: number;
    cursor?: string;
    status?: 'ok' | 'error';
    runId?: string;
  },
) =>
  C.listKeyset(db, ddql, {
    cursor: o.cursor,
    limit: o.limit,
    where: [eq(ddql.dataDomainId, o.dataDomainId), C.optEq(ddql.status, o.status), C.optEq(ddql.runId, o.runId)],
  });

export const getLatestDataDomainQueryApproval = async (
  db: DbHandle,
  o: { dataDomainId: string; runId: string; sqlHash: string },
) =>
  C.first(
    await C.listRows(db, ddqa, {
      where: [eq(ddqa.dataDomainId, o.dataDomainId), eq(ddqa.runId, o.runId), eq(ddqa.sqlHash, o.sqlHash)],
      orderBy: [desc(ddqa.requestedAt), desc(ddqa.id)],
      limit: 1,
    }),
  );

export async function requestDataDomainQueryApproval(
  db: DbHandle,
  entry: Pick<
    typeof ddqa.$inferInsert,
    'dataDomainId' | 'serverId' | 'runId' | 'actorBusinessId' | 'sqlText' | 'sqlHash'
  >,
) {
  const row =
    (await C.insertIgnore(db, ddqa, { id: newId('dataDomainQueryApproval'), ...entry })) ??
    (await getLatestDataDomainQueryApproval(db, entry));
  if (!row) throw new Error('data domain query approval insert returned no row');
  return row;
}

export const decideDataDomainQueryApproval = (
  db: DbHandle,
  o: {
    dataDomainId: string;
    approvalId: string;
    status: 'approved' | 'rejected';
    decidedByBusinessId: string;
    note: string;
  },
) =>
  C.updateById(
    db,
    ddqa,
    o.approvalId,
    {
      status: o.status,
      decidedAt: new Date(),
      decidedByBusinessId: o.decidedByBusinessId,
      decisionNote: o.note,
    },
    eq(ddqa.dataDomainId, o.dataDomainId),
    eq(ddqa.status, 'pending'),
  );

export const listDataDomainQueryApprovals = (
  db: DbHandle,
  o: {
    dataDomainId: string;
    limit: number;
    cursor?: string;
    status?: 'pending' | 'approved' | 'rejected';
  },
) =>
  C.listKeyset(db, ddqa, {
    cursor: o.cursor,
    limit: o.limit,
    column: ddqa.requestedAt,
    where: [eq(ddqa.dataDomainId, o.dataDomainId), C.optEq(ddqa.status, o.status)],
  });

export const createDataDomainEnrichmentProposal = (
  db: Database,
  i: {
    dataDomainId: string;
    sourceVersionId: string;
    instruction: string;
    createdBy: string;
    knowledgeBaseIds?: string[];
  },
) =>
  db.transaction(async (tx) =>
    (await lockDataDomainShare(tx, i.dataDomainId))
      ? C.insertOne(tx, ddep, {
          id: newId('dataDomainEnrichmentProposal'),
          ...i,
          knowledgeBaseIds: i.knowledgeBaseIds ?? [],
        })
      : null,
  );

export const getDataDomainEnrichmentProposal = (db: DbHandle, id: string) => C.getById(db, ddep, id);
export const listDataDomainEnrichmentProposals = (db: DbHandle, dataDomainId: string) =>
  C.listRows(db, ddep, {
    where: [eq(ddep.dataDomainId, dataDomainId)],
    orderBy: [desc(ddep.createdAt), desc(ddep.id)],
  });

export const completeDataDomainEnrichmentProposal = (
  db: DbHandle,
  id: string,
  i: { summary: string; projectFiles: Record<string, string> },
) => C.updateById(db, ddep, id, { status: 'ready', ...i, updatedAt: new Date() }, eq(ddep.status, 'generating'));

export const failDataDomainEnrichmentProposal = (
  db: DbHandle,
  id: string,
  error: string,
  expectedStatus: 'queued' | 'generating' = 'generating',
) => C.updateById(db, ddep, id, { status: 'failed', error, updatedAt: new Date() }, eq(ddep.status, expectedStatus));

export const listStaleGeneratingDataDomainEnrichmentProposals = (db: DbHandle, olderThan: Date) =>
  C.listRows(db, ddep, { where: [eq(ddep.status, 'generating'), lt(ddep.updatedAt, olderThan)] });

export const failStaleDataDomainEnrichmentProposal = (db: DbHandle, id: string, olderThan: Date, error: string) =>
  C.updateById(
    db,
    ddep,
    id,
    { status: 'failed', error, updatedAt: new Date() },
    eq(ddep.status, 'generating'),
    lt(ddep.updatedAt, olderThan),
  );

export const claimDataDomainEnrichmentProposal = (db: DbHandle, id: string) =>
  C.updateById(db, ddep, id, { status: 'generating', updatedAt: new Date() }, eq(ddep.status, 'queued'));

export const decideDataDomainEnrichmentProposal = (
  db: DbHandle,
  i: { id: string; dataDomainId: string; status: 'approved' | 'rejected'; decidedBy: string },
) =>
  C.updateById(
    db,
    ddep,
    i.id,
    {
      status: i.status,
      decidedAt: new Date(),
      decidedByBusinessId: i.decidedBy,
      updatedAt: new Date(),
    },
    eq(ddep.dataDomainId, i.dataDomainId),
    eq(ddep.status, 'ready'),
  );
