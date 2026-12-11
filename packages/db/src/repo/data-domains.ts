import { fail, parseWrenMdl } from '@agentport/core';
import type { ResourceAccessFilter } from '@agentport/shared';
import { and, asc, eq, inArray, lt, type SQL } from 'drizzle-orm';

import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import { resourceScopeWhere } from './access.js';
import * as C from './crud.js';

const { dataDomainEnrichmentProposals: ddep, dataDomainIdentities: ddi, dataDomainQueryApprovals: ddqa } = S;
const { dataDomainQueryLogs: ddql, dataDomains: dd, dataDomainVersions: ddv } = S;
const [ddC, ddqaC] = [C.entityCrud(dd), C.childCrud(ddqa, ddqa.dataDomainId)];
const ddvC = C.childCrud(ddv, ddv.dataDomainId, C.orderPair(ddv.createdAt, ddv.id));
const ddiC = C.childCrud(ddi, ddi.dataDomainId, [asc(ddi.businessId)]);
const ddepC = C.childCrud(ddep, ddep.dataDomainId, C.orderPair(ddep.createdAt, ddep.id));

export type DataDomainRow = typeof dd.$inferSelect;
type DomainFields = Pick<
  typeof dd.$inferInsert,
  'name' | 'slug' | 'description' | 'datasource' | 'connectionEncrypted' | 'queryApprovalMode' | 'ownerBusinessId'
>;

const throwSlug = (): never => fail('CONFLICT', '数据域标识已被占用，请换一个');
const ddLogTail = (chunk: string, sourceTruncated: boolean) => {
  const { tail, truncated } = C.logTailFields({
    tailColumn: ddv.logTail,
    truncatedColumn: ddv.logTruncated,
    chunk,
    sourceTruncated,
  });
  return { logTail: tail, logTruncated: truncated };
};
const withShare = <T>(db: DbHandle, id: string, fn: (tx: Transaction) => Promise<T>) =>
  db.transaction(async (tx) => ((await lockDataDomainShare(tx, id)) ? fn(tx) : null));
const updV = (db: DbHandle, id: string, set: Parameters<typeof ddvC.update>[2], ...w: SQL[]) =>
  ddvC.update(db, id, { ...set, updatedAt: new Date() }, ...w);
const updP = (db: DbHandle, id: string, set: Parameters<typeof ddepC.update>[2], ...w: SQL[]) =>
  ddepC.update(db, id, { ...set, updatedAt: new Date() }, ...w);
const ddvStale = (olderThan: Date) => [eq(ddv.status, 'building'), lt(ddv.updatedAt, olderThan)] as const;
const ddepStale = (olderThan: Date) => [eq(ddep.status, 'generating'), lt(ddep.updatedAt, olderThan)] as const;

export const listDataDomainPage = (
  db: DbHandle,
  o: { access: ResourceAccessFilter; cursor?: string | undefined; limit: number },
) =>
  ddC.page(db, {
    cursor: o.cursor,
    limit: o.limit,
    direction: 'asc',
    where: [resourceScopeWhere(o.access, dd.id, dd.ownerBusinessId)],
  });
export const getDataDomain = ddC.get;
export const getDataDomainForUpdate = ddC.lock;
export const lockDataDomainShare = async (tx: Transaction, id: string) => (await ddC.share(tx, id)) !== null;
export const createDataDomain = (db: DbHandle, i: DomainFields & Pick<typeof dd.$inferInsert, 'createdBy'>) =>
  C.rethrowUnique(() => ddC.insert(db, { id: newId('dataDomain'), ...i }), throwSlug);
export const updateDataDomain = (
  db: DbHandle,
  id: string,
  patch: C.PatchOf<DomainFields> & { onlineVersionId?: null },
) => C.rethrowUnique(() => ddC.update(db, id, C.patchFields(patch, { updatedAt: new Date() })), throwSlug);

export async function deleteDataDomain(db: Transaction, id: string) {
  if (!(await ddC.lock(db, id))) return false;
  if (await C.existsWhere(db, ddv, eq(ddv.dataDomainId, id), inArray(ddv.status, ['queued', 'building'])))
    fail('CONFLICT', '数据域仍有排队或构建中的版本，请等待构建结束');
  if (await C.existsWhere(db, ddep, eq(ddep.dataDomainId, id), inArray(ddep.status, ['queued', 'generating'])))
    fail('CONFLICT', '数据域仍有排队或生成中的 enrich 提案，请等待完成');
  await ddC.update(db, id, { onlineVersionId: null });
  await ddC.del(db, id);
  return true;
}

export const getDataDomainVersion = ddvC.get;
export const listDataDomainVersions = ddvC.listByParent;
export const insertDataDomainVersion = (db: DbHandle, dataDomainId: string, projectFiles: Record<string, string>) =>
  ddvC.insert(db, { id: newId('dataDomainVersion'), dataDomainId, projectFiles });
export const createDataDomainVersion = (db: Database, domainId: string, projectFiles: Record<string, string>) =>
  withShare(db, domainId, (tx) => insertDataDomainVersion(tx, domainId, projectFiles));
export const insertReadyDataDomainVersion = (
  db: DbHandle,
  dataDomainId: string,
  projectFiles: Record<string, string>,
  mdlManifest: string,
  logTail = '',
  logTruncated = false,
) => {
  const row = {
    id: newId('dataDomainVersion'),
    dataDomainId,
    status: 'ready' as const,
    projectFiles,
    mdlManifest,
    logTail,
    logTruncated,
  };
  return withShare(db, dataDomainId, (tx) => ddvC.insert(tx, row));
};
export const claimDataDomainVersionBuild = (db: DbHandle, id: string) =>
  updV(db, id, { status: 'building' }, eq(ddv.status, 'queued'));
export const completeDataDomainVersionBuild = (db: DbHandle, id: string, mdlManifest: string) =>
  updV(db, id, { status: 'ready', mdlManifest }, eq(ddv.status, 'building'));
export const failDataDomainVersionBuild = (db: DbHandle, id: string, expected: 'queued' | 'building') =>
  updV(db, id, { status: 'failed' }, eq(ddv.status, expected));
export const requeueDataDomainVersionBuild = (db: DbHandle, domainId: string, verId: string) =>
  updV(
    db,
    verId,
    { status: 'queued', logTail: '', logTruncated: false, mdlManifest: null },
    eq(ddv.dataDomainId, domainId),
    eq(ddv.status, 'failed'),
  );
export const listStaleBuildingDataDomainVersions = (db: DbHandle, olderThan: Date) =>
  ddvC.list(db, { where: [...ddvStale(olderThan)] });
export const failStaleDataDomainVersionBuild = (db: DbHandle, id: string, olderThan: Date, text: string) =>
  updV(db, id, { status: 'failed', ...ddLogTail(text, false) }, ...ddvStale(olderThan));

export async function appendDataDomainVersionLog(db: DbHandle, id: string, chunk: string, sourceTruncated = false) {
  if (!chunk && !sourceTruncated) return;
  await db
    .update(ddv)
    .set({ ...ddLogTail(chunk, sourceTruncated), updatedAt: new Date() })
    .where(and(eq(ddv.id, id), eq(ddv.status, 'building')));
}

export const publishDataDomainVersion = (db: Database, domainId: string, verId: string) =>
  db.transaction(async (tx) => {
    const domain = await ddC.lock(tx, domainId);
    if (!domain) return null;
    const ver = await ddvC.getByParent(tx, domainId, verId);
    if (!ver) fail('NOT_FOUND', '该版本不属于当前数据域');
    if (ver.status !== 'ready') fail('CONFLICT', '只有构建完成的版本才能设为线上版本');
    const mdl = ver.mdlManifest ? parseWrenMdl(ver.mdlManifest) : null;
    if (!mdl || mdl.dataSource.toLowerCase() !== domain.datasource.toLowerCase())
      fail('CONFLICT', '版本的数据源与当前数据域不一致，请重新构建');
    return ddC.update(tx, domainId, { onlineVersionId: verId, updatedAt: new Date() });
  });

export const listDataDomainIdentities = ddiC.listByParent;
export const upsertDataDomainIdentity = (
  db: DbHandle,
  dataDomainId: string,
  businessId: string,
  properties: Record<string, string>,
) => {
  const row = { id: newId('dataDomainIdentity'), dataDomainId, businessId, properties };
  return C.upsertOne(db, ddi, row, [ddi.dataDomainId, ddi.businessId], { properties, updatedAt: new Date() });
};
export const deleteDataDomainIdentity = (db: DbHandle, domainId: string, biz: string) =>
  C.deleteWhere(db, ddi, eq(ddi.dataDomainId, domainId), eq(ddi.businessId, biz));
export const resolveDataDomainSessionProperties = (db: DbHandle, domainId: string, biz: string) =>
  C.val(db, ddi, ddi.properties, eq(ddi.dataDomainId, domainId), eq(ddi.businessId, biz));

export const writeDataDomainQueryLog = async (
  db: DbHandle,
  entry: Omit<typeof ddql.$inferInsert, 'id' | 'createdAt'>,
) => {
  await db.insert(ddql).values({ id: newId('dataDomainQueryLog'), ...entry, errorMessage: entry.errorMessage ?? '' });
};
export const listDataDomainQueryLogs = (
  db: DbHandle,
  o: { dataDomainId: string; limit: number; cursor?: string; status?: 'ok' | 'error'; runId?: string },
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
    await ddqaC.list(db, {
      where: [eq(ddqa.dataDomainId, o.dataDomainId), eq(ddqa.runId, o.runId), eq(ddqa.sqlHash, o.sqlHash)],
      orderBy: C.orderPair(ddqa.requestedAt, ddqa.id),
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
) => {
  const set = {
    status: o.status,
    decidedAt: new Date(),
    decidedByBusinessId: o.decidedByBusinessId,
    decisionNote: o.note,
  };
  return ddqaC.update(db, o.approvalId, set, eq(ddqa.dataDomainId, o.dataDomainId), eq(ddqa.status, 'pending'));
};

export const listDataDomainQueryApprovals = (
  db: DbHandle,
  o: { dataDomainId: string; limit: number; cursor?: string; status?: 'pending' | 'approved' | 'rejected' },
) =>
  ddqaC.page(db, {
    cursor: o.cursor,
    limit: o.limit,
    column: ddqa.requestedAt,
    where: [eq(ddqa.dataDomainId, o.dataDomainId), C.optEq(ddqa.status, o.status)],
  });

export const getDataDomainEnrichmentProposal = ddepC.get;
export const listDataDomainEnrichmentProposals = ddepC.listByParent;
export const createDataDomainEnrichmentProposal = (
  db: Database,
  i: Pick<
    typeof ddep.$inferInsert,
    'dataDomainId' | 'sourceVersionId' | 'instruction' | 'createdBy' | 'knowledgeBaseIds'
  >,
) =>
  withShare(db, i.dataDomainId, (tx) =>
    ddepC.insert(tx, { id: newId('dataDomainEnrichmentProposal'), ...i, knowledgeBaseIds: i.knowledgeBaseIds ?? [] }),
  );
export const claimDataDomainEnrichmentProposal = (db: DbHandle, id: string) =>
  updP(db, id, { status: 'generating' }, eq(ddep.status, 'queued'));
export const completeDataDomainEnrichmentProposal = (
  db: DbHandle,
  id: string,
  i: { summary: string; projectFiles: Record<string, string> },
) => updP(db, id, { status: 'ready', ...i }, eq(ddep.status, 'generating'));
export const failDataDomainEnrichmentProposal = (
  db: DbHandle,
  id: string,
  error: string,
  expected: 'queued' | 'generating' = 'generating',
) => updP(db, id, { status: 'failed', error }, eq(ddep.status, expected));
export const listStaleGeneratingDataDomainEnrichmentProposals = (db: DbHandle, olderThan: Date) =>
  ddepC.list(db, { where: [...ddepStale(olderThan)] });
export const failStaleDataDomainEnrichmentProposal = (db: DbHandle, id: string, olderThan: Date, error: string) =>
  updP(db, id, { status: 'failed', error }, ...ddepStale(olderThan));
export const decideDataDomainEnrichmentProposal = (
  db: DbHandle,
  i: { id: string; dataDomainId: string; status: 'approved' | 'rejected'; decidedBy: string },
) =>
  updP(
    db,
    i.id,
    { status: i.status, decidedAt: new Date(), decidedByBusinessId: i.decidedBy },
    eq(ddep.dataDomainId, i.dataDomainId),
    eq(ddep.status, 'ready'),
  );
