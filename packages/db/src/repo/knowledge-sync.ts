import { fail, KNOWLEDGE_SOURCE_NOT_FOUND_MESSAGE } from '@agentport/core';
import {
  DOCUMENT_JOB_IN_PROGRESS_MESSAGE,
  type KnowledgeJobPayload,
  type KnowledgeJobSpan,
  type KnowledgeSourceProbeResult,
  type ResourceAccessFilter,
} from '@agentport/shared';
import { asc, eq, getTableColumns, inArray, sql } from 'drizzle-orm';

import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import * as C from './crud.js';
import { assertKnowledgeDocumentQuota } from './governance.js';
import * as KB from './knowledge-bases.js';
import { upsertManagedServer } from './servers.js';

const {
  knowledgeBases: kb,
  knowledgeChunks: kc,
  knowledgeDocuments: kd,
  knowledgeDocumentSourceRanges: kdsr,
  knowledgeDocumentTags: kdt,
  knowledgeDocumentVersions: kdv,
  knowledgeFolders: kf,
  knowledgeJobs: kj,
  knowledgeModelProfiles: kmp,
  knowledgeSourceRanges: ksr,
  knowledgeSources: ks,
  knowledgeSyncItems: ksi,
  knowledgeSyncRuns: ksrn,
  knowledgeTags: kt,
  knowledgeWikiPages: kwp,
  knowledgeWikiSources: kws,
  knowledgeWikiVersions: kwv,
} = S;

const sources = C.childCrud(ks, ks.baseId);
const ranges = C.childCrud(ksr, ksr.sourceId, [asc(ksr.sourceId), asc(ksr.id)]);
const syncRuns = C.childCrud(ksrn, ksrn.sourceId);
const syncItems = C.childCrud(ksi, ksi.syncRunId);
const jobs = C.entityCrud(kj);
const profiles = C.entityCrud(kmp);

type AuditEntry = KB.KnowledgeAuditEntry;
type JobRow = typeof kj.$inferSelect;
type ProfileRow = typeof kmp.$inferSelect;
type RangeRow = typeof ksr.$inferSelect;
type SourceRow = typeof ks.$inferSelect;
type RangeInput = Pick<RangeRow, 'kind' | 'externalId' | 'ref' | 'paths' | 'enabled'>;

// ── Sources & Ranges ──

export const getSourceReadSnapshot = (db: Database, sourceId: string) =>
  db.transaction(async (tx) => {
    const source = await sources.share(tx, sourceId);
    if (!source) return null;
    return {
      source,
      snapshot: {
        sourceId: source.id,
        ...C.pickCols(source, 'baseId', 'type', 'config', 'secretsEncrypted'),
        ranges: await KB.loadSourceRanges(tx, sourceId),
      } satisfies KB.SourceReadSnapshot,
    };
  });

const rangeCovers = (r: Pick<RangeRow, 'paths'>, p: string | null) =>
  !r.paths.length || (p !== null && r.paths.some((x) => p === x || p.startsWith(`${x}/`)));
const rangeKey = (r: { kind: string; externalId: string; ref: string | null }) =>
  `${r.kind}\u0000${r.externalId}\u0000${r.ref ?? ''}`;

const lockSourceDocIdsTx = async (tx: Transaction, sourceId: string) =>
  (
    await tx.select({ id: kd.id }).from(kd).where(eq(kd.sourceConnectionId, sourceId)).orderBy(asc(kd.id)).for('update')
  ).map((r) => r.id);

async function replaceRangesTx(tx: Transaction, sourceId: string, nextRanges: RangeInput[]) {
  const existing = await tx.select().from(ksr).where(eq(ksr.sourceId, sourceId)).for('update');
  const byKey = new Map(existing.map((r) => [rangeKey(r), r]));
  const [seen, keepIds, rows] = [new Set<string>(), new Set<string>(), [] as RangeRow[]];
  for (const r of nextRanges) {
    const k = rangeKey(r);
    if (seen.has(k)) fail('CONFLICT', '存在重复的来源范围');
    seen.add(k);
    const cur = byKey.get(k);
    const saved = cur
      ? await ranges.update(tx, cur.id, { paths: r.paths, enabled: r.enabled })
      : await ranges.insert(tx, { id: newId('knowledgeSourceRange'), sourceId, ...r });
    if (!saved) throw new Error('knowledge source range write returned no row');
    rows.push(saved);
    keepIds.add(saved.id);
  }
  const removed = existing.filter((r) => !keepIds.has(r.id)).map((r) => r.id);
  if (removed.length) await tx.delete(ksr).where(inArray(ksr.id, removed));
  await tx.execute(sql`
    delete from knowledge_document_source_ranges dsr using knowledge_source_ranges r, knowledge_documents d
    where dsr.range_id = r.id and dsr.document_id = d.id and r.source_id = ${sourceId}
      and (d.source_connection_id is distinct from ${sourceId} or not (r.enabled and ${KB.rangeCoversPathSql(sql`d.source_path`)}))
  `);
  return rows;
}

type CreateSourceInput = Omit<
  typeof ks.$inferInsert,
  'id' | 'status' | 'cursor' | 'lastSyncAt' | 'lastSyncStatus' | 'lastError' | 'createdAt' | 'updatedAt'
> & { ranges: RangeInput[] };

export const createSource = (db: Database, { ranges: init, ...fields }: CreateSourceInput, audit?: AuditEntry) =>
  db.transaction(async (tx) => {
    const source = await sources.insert(tx, { id: newId('knowledgeSource'), ...fields });
    const savedRanges = await replaceRangesTx(tx, source.id, init);
    await KB.auditInTx(tx, audit, source.id);
    return { source, ranges: savedRanges };
  });

export const getSource = sources.get;
export const listSources = (db: Database, baseId: string, o?: KB.PageOptions) =>
  sources.page(db, { where: [eq(ks.baseId, baseId)], ...KB.pageOpts(o) });

type SourcePatch = C.PatchOf<Omit<SourceRow, 'id' | 'baseId' | 'type' | 'createdAt' | 'updatedAt'>>;

export const updateSource = (db: Database, id: string, patch: SourcePatch, audit?: AuditEntry) =>
  KB.auditedRow(db, audit, (h) => sources.update(h, id, C.patchFields(patch, { updatedAt: new Date() })));

export const deleteSource = (db: Database, id: string, documents: 'keep' | 'delete', audit?: AuditEntry) =>
  db.transaction(async (tx) => {
    if (!(await sources.lock(tx, id))) return null;
    const lockedIds = await lockSourceDocIdsTx(tx, id);
    const docIds = documents === 'keep' ? (await KB.disableDocumentsBySourceTx(tx, id)).map((r) => r.id) : lockedIds;
    await KB.markWikiStaleByDocumentsTx(tx, docIds);
    if (documents === 'delete' && docIds.length) await tx.delete(kd).where(inArray(kd.id, docIds));
    await tx.delete(ks).where(eq(ks.id, id));
    await KB.auditInTx(tx, audit, id);
    return { documents, affected: docIds.length };
  });

export const listRanges = ranges.listByParent;
export const listRangesBySourceIds = (db: Database, ids: string[]) => ranges.group(db, ids, 'sourceId');

type ReplaceScopeInput = C.PatchOf<
  Pick<SourceRow, 'name' | 'config' | 'secretsEncrypted' | 'status' | 'syncCron'> & { ranges: RangeInput[] }
>;

export const replaceSourceScope = (
  db: Database,
  sourceId: string,
  { ranges: nextRanges, ...fields }: ReplaceScopeInput,
  audit?: AuditEntry,
) =>
  db.transaction(async (tx) => {
    if (!(await sources.lock(tx, sourceId))) fail('NOT_FOUND', KNOWLEDGE_SOURCE_NOT_FOUND_MESSAGE);
    const source = await sources.update(tx, sourceId, C.patchFields(fields, { updatedAt: new Date() }));
    if (!source) throw new Error('knowledge source update returned no row');
    const savedRanges =
      nextRanges === undefined
        ? await ranges.listByParent(tx, sourceId)
        : await replaceRangesTx(tx, sourceId, nextRanges);
    const docIds = await lockSourceDocIdsTx(tx, sourceId);
    const coveredIds = new Set(
      (
        await tx.execute<{ id: string }>(sql`
          select distinct dsr.document_id as id from knowledge_document_source_ranges dsr
          join knowledge_source_ranges r on r.id = dsr.range_id join knowledge_documents d on d.id = dsr.document_id
          where r.source_id = ${sourceId} and d.source_connection_id = ${sourceId} and r.enabled and ${KB.rangeCoversPathSql(sql`d.source_path`)}
        `)
      ).map((r) => r.id),
    );
    const okStatus = source.status === 'active' || source.status === 'paused';
    const reason = source.status === 'disabled' ? 'source' : source.status === 'auth_error' ? 'remote' : 'range';
    const disabledDocumentIds = docIds.filter((id) => !(okStatus && coveredIds.has(id)));
    if (disabledDocumentIds.length) {
      await tx
        .update(kd)
        .set({
          status: 'disabled',
          disabledReason: sql`case when ${kd.disabledReason} = 'manual' then 'manual' else ${reason} end`,
          updatedAt: new Date(),
        })
        .where(inArray(kd.id, disabledDocumentIds));
    }
    await KB.markWikiStaleByDocumentsTx(tx, disabledDocumentIds);
    await KB.auditInTx(tx, audit, source.id);
    return { source, ranges: savedRanges, disabledDocumentIds };
  });

export const setDocumentSourceRanges = (
  db: Database,
  docId: string,
  rangeIds: string[],
  snap: KB.SourceReadSnapshot,
  patch: KB.SourceDocumentPatch,
) => {
  const unique = [...new Set(rangeIds)];
  return db.transaction(async (tx) => {
    if (!(await KB.sourceSnapshotMatchesTx(tx, snap))) return null;
    const doc = await C.forUpd(tx, kd, eq(kd.id, docId));
    if (!doc || doc.baseId !== snap.baseId || doc.sourceConnectionId !== snap.sourceId) return null;
    const selected = unique.map((id) => {
      const r = snap.ranges.find((e) => e.id === id);
      if (!r?.enabled) fail('INVALID_INPUT', '范围不属于该来源的当前快照');
      return r;
    });
    if (!selected.some((r) => rangeCovers(r, patch.sourcePath))) fail('INVALID_INPUT', '来源范围未覆盖条目路径');
    const now = new Date();
    const row = await C.updateById(tx, kd, docId, {
      ...patch,
      title: KB.clampDocumentTitle(patch.title),
      lastSyncedAt: now,
      updatedAt: now,
      ...(doc.disabledReason !== 'manual' && {
        status: doc.currentVersionId ? ('ready' as const) : ('processing' as const),
        disabledReason: null,
      }),
    });
    await C.replaceChild(
      tx,
      kdsr,
      kdsr.documentId,
      docId,
      unique.map((rangeId) => ({ documentId: docId, rangeId })),
    );
    return row;
  });
};

// ── Sync Runs & Jobs ──

export const createSyncJob = (db: Database, sourceId: string, audit?: AuditEntry) =>
  db.transaction(async (tx) => {
    await C.lockKnowledgeSyncSource(tx, sourceId);
    const src = await sources.get(tx, sourceId);
    if (!src) return { status: 'not_found' } as const;
    if (src.status !== 'active') return { status: 'not_active' } as const;
    if (await C.existsWhere(tx, kj, eq(kj.sourceId, sourceId), inArray(kj.status, ['queued', 'running'])))
      return { status: 'in_progress' } as const;
    const run = await syncRuns.insert(tx, {
      id: newId('knowledgeSyncRun'),
      sourceId,
      status: 'queued',
      cursorBefore: src.cursor,
    });
    const job = await createJob(tx, {
      type: 'sync',
      baseId: src.baseId,
      documentId: null,
      sourceId,
      payload: { type: 'sync', sourceId, syncRunId: run.id },
    });
    await KB.auditInTx(tx, audit, sourceId);
    return { status: 'created', job, run } as const;
  });

export const listSyncRuns = (db: Database, sourceId: string, o?: KB.PageOptions) =>
  syncRuns.page(db, { where: [eq(ksrn.sourceId, sourceId)], ...KB.pageOpts(o) });
export const recordSyncItem = (db: Database, i: Omit<typeof ksi.$inferInsert, 'id' | 'createdAt'>) =>
  syncItems.insert(db, { id: newId('knowledgeSyncItem'), ...i });
export const listSyncItems = (
  db: Database,
  syncRunId: string,
  f: KB.PageOptions & { status?: (typeof ksi.$inferSelect)['status'] } = {},
) => syncItems.page(db, { where: [eq(ksi.syncRunId, syncRunId), C.optEq(ksi.status, f.status)], ...KB.pageOpts(f) });

export const createJob = (
  db: DbHandle,
  i: {
    type: JobRow['type'];
    baseId: string | null;
    documentId: string | null;
    sourceId: string | null;
    payload: KnowledgeJobPayload;
    result?: KnowledgeSourceProbeResult | null;
  },
) => jobs.insert(db, { id: newId('knowledgeJob'), ...i });

type RetryJobInput = {
  baseId: string | null;
  documentId: string;
  sourceId: string | null;
  payload: KnowledgeJobPayload;
  faqDraftBinding?: { versionId: string; jobKey: 'indexingJobId' | 'faqImportJobId' } | null;
};

export const createDocumentRetryJob = (
  db: Database,
  { faqDraftBinding, ...fields }: RetryJobInput,
  audit?: AuditEntry,
) =>
  db.transaction(async (tx) => {
    if (fields.baseId !== null) {
      const [b] = await tx.select({ id: kb.id }).from(kb).where(eq(kb.id, fields.baseId)).limit(1).for('key share');
      if (!b) return null;
    }
    if (!(await C.forUpd(tx, kd, eq(kd.id, fields.documentId)))) return null;
    if ((await findActiveReprocessJobId(tx, fields.documentId)) !== null)
      fail('CONFLICT', DOCUMENT_JOB_IN_PROGRESS_MESSAGE);
    const created = await createJob(tx, { type: fields.payload.type, ...fields });
    if (faqDraftBinding) {
      const { versionId, jobKey } = faqDraftBinding;
      const bound = await C.updateExists(
        tx,
        kdv,
        { metadata: sql`${kdv.metadata} || ${JSON.stringify({ [jobKey]: created.id })}::text::jsonb` },
        eq(kdv.id, versionId),
        sql`${kdv.metadata} ->> 'publication' = 'draft'`,
        jobKey === 'indexingJobId'
          ? sql`${kdv.metadata} -> 'faqImport' is null`
          : sql`${kdv.metadata} -> 'faqImport' is not null`,
      );
      if (!bound) fail('CONFLICT', '目标 FAQ 草稿已变化，请刷新后重试');
    }
    await KB.auditInTx(tx, audit, fields.documentId);
    return created;
  });

export const getJob = jobs.get;

export const updateJobSpans = (db: DbHandle, jobId: string, spans: KnowledgeJobSpan[]) =>
  jobs.update(db, jobId, { spans });

const findActiveDocJob = async (db: DbHandle, docId: string, types: JobRow['type'][]) =>
  (
    await C.pluck(db, kj, kj.id, {
      where: [eq(kj.documentId, docId), inArray(kj.type, types), inArray(kj.status, ['queued', 'running'])],
      orderBy: C.orderPair(kj.createdAt, kj.id),
      limit: 1,
    })
  )[0] ?? null;

export const findActiveIngestJobId = (db: DbHandle, docId: string) => findActiveDocJob(db, docId, ['ingest']);
export const findActiveReprocessJobId = (db: DbHandle, docId: string) =>
  findActiveDocJob(db, docId, ['ingest', 'reindex']);

const { payload: _jp, ...JOB_LIST_COLS } = getTableColumns(kj);

type ListJobsFilter = KB.PageOptions & {
  baseId?: string;
  documentId?: string;
  status?: JobRow['status'];
  kind?: JobRow['type'];
  ids?: string[];
  access?: ResourceAccessFilter;
};

export function listJobs(db: Database, f: ListJobsFilter = {}) {
  const scope = f.access ? C.resourceScopeWhere(f.access, kb.id, kb.ownerBusinessId) : undefined;
  return C.keysetPage(db, {
    table: kj,
    ...KB.pageOpts(f),
    where: [
      C.optEq(kj.baseId, f.baseId),
      C.optEq(kj.documentId, f.documentId),
      C.optEq(kj.status, f.status),
      C.optEq(kj.type, f.kind),
      f.ids?.length ? inArray(kj.id, f.ids) : undefined,
      scope ? inArray(kj.baseId, db.select({ id: kb.id }).from(kb).where(scope)) : undefined,
    ],
    load: ({ where, limit }) =>
      db
        .select({ ...JOB_LIST_COLS, baseName: kb.name, documentTitle: kd.title, sourceName: ks.name })
        .from(kj)
        .leftJoin(kb, eq(kj.baseId, kb.id))
        .leftJoin(kd, eq(kj.documentId, kd.id))
        .leftJoin(ks, eq(kj.sourceId, ks.id))
        .where(where)
        .orderBy(...C.orderPair(kj.createdAt, kj.id))
        .limit(limit),
  });
}

async function updateActiveSyncRunTx(tx: Transaction, job: JobRow, set: Parameters<typeof syncRuns.update>[2]) {
  const p = job.payload;
  if (p.type !== 'sync' || typeof p.syncRunId !== 'string' || !p.syncRunId)
    throw new Error(`knowledge sync job ${job.id} has no syncRunId`);
  if (job.sourceId === null || (p.sourceId !== undefined && p.sourceId !== job.sourceId))
    throw new Error(`knowledge sync job ${job.id} has an invalid sourceId`);
  const ok = await C.updateExists(
    tx,
    ksrn,
    set,
    eq(ksrn.id, p.syncRunId),
    eq(ksrn.sourceId, job.sourceId),
    inArray(ksrn.status, ['queued', 'running']),
  );
  if (!ok) throw new Error(`sync run ${p.syncRunId} is not active for job ${job.id}`);
  return job.sourceId;
}

export const claimJob = (db: Database, id: string) =>
  db.transaction(async (tx) => {
    const startedAt = new Date();
    const row = await jobs.update(
      tx,
      id,
      { status: 'running', startedAt, attempts: sql`${kj.attempts} + 1` },
      eq(kj.status, 'queued'),
    );
    if (row?.type === 'sync') {
      await updateActiveSyncRunTx(tx, row, {
        status: 'running',
        startedAt: sql`coalesce(${ksrn.startedAt}, ${startedAt.toISOString()})`,
      });
    }
    return row;
  });

export const requeueKnowledgeJob = (db: Database, id: string, i: { error?: string; keepStartedAt?: boolean } = {}) =>
  C.updateExists(
    db,
    kj,
    {
      status: 'queued',
      step: null,
      ...(!i.keepStartedAt && { startedAt: null }),
      ...(i.error !== undefined && { error: i.error }),
    },
    eq(kj.id, id),
    eq(kj.status, 'running'),
  );

export type FinishJobInput = {
  fromStatus?: Extract<JobRow['status'], 'queued' | 'running'>;
  status: Extract<JobRow['status'], 'succeeded' | 'failed' | 'cancelled'>;
  error?: string | null;
  step?: string | null;
  progress?: number;
  result?: { cursorAfter: Record<string, unknown>; stats: (typeof ksrn.$inferSelect)['stats'] };
  probeResult?: KnowledgeSourceProbeResult | null;
};

export const finishJob = (db: DbHandle, id: string, i: FinishJobInput) =>
  db.transaction(async (tx) => {
    const [endedAt, err] = [new Date(), i.error ?? null];
    const row = await jobs.update(
      tx,
      id,
      {
        status: i.status,
        error: err,
        step: i.step ?? null,
        progress: i.progress ?? 100,
        result: i.probeResult ?? null,
        endedAt,
      },
      eq(kj.status, i.fromStatus ?? 'running'),
    );
    if (row?.type !== 'sync') return row;
    if (i.status === 'succeeded' && !i.result) throw new Error(`sync job ${row.id} succeeded without cursorAfter`);
    const okRes = i.status === 'succeeded' && i.result ? i.result : null;
    const sourceId = await updateActiveSyncRunTx(tx, row, {
      status: i.status,
      endedAt,
      error: err,
      ...(okRes && { cursorAfter: okRes.cursorAfter, stats: okRes.stats }),
    });
    await sources.update(tx, sourceId, {
      lastSyncAt: endedAt,
      lastSyncStatus: i.status,
      lastError: err,
      updatedAt: endedAt,
      ...(okRes && { cursor: okRes.cursorAfter }),
    });
    return row;
  });

// ── Model Profiles & Package Import ──

export const createModelProfile = (
  db: DbHandle,
  i: Omit<typeof kmp.$inferInsert, 'id' | 'createdAt' | 'updatedAt'>,
  audit?: AuditEntry,
) => KB.auditedRow(db, audit, (h) => profiles.insert(h, { id: newId('knowledgeModelProfile'), ...i }));

const { secretsEncrypted: _se, ...PROFILE_PUBLIC_COLS } = getTableColumns(kmp);

export const listModelProfiles = (db: Database) =>
  db
    .select({ ...PROFILE_PUBLIC_COLS, hasSecret: sql<boolean>`${kmp.secretsEncrypted} is not null` })
    .from(kmp)
    .orderBy(asc(kmp.kind), asc(kmp.name));

export const getModelProfileWithSecret = profiles.get;
export const findModelProfileByName = (db: DbHandle, kind: ProfileRow['kind'], name: string) =>
  C.getOne(db, kmp, eq(kmp.kind, kind), eq(kmp.name, name));
export const deleteModelProfile = (db: Database, id: string, audit?: AuditEntry) =>
  KB.auditedDel(db, audit, id, (h) => profiles.del(h, id));

type ProfilePatch = C.PatchOf<Omit<ProfileRow, 'id' | 'kind' | 'createdAt' | 'updatedAt'>>;

export const updateModelProfile = (db: Database, id: string, patch: ProfilePatch, audit?: AuditEntry) =>
  KB.auditedRow(db, audit, (h) => profiles.update(h, id, C.patchFields(patch, { updatedAt: new Date() })));

type ImpChunk = Omit<
  typeof kc.$inferSelect,
  | 'baseId'
  | 'documentId'
  | 'versionId'
  | 'folderId'
  | 'embedding'
  | 'searchVector'
  | 'isCurrentVersion'
  | 'createdAt'
  | 'updatedAt'
>;
type ImpVer = Omit<typeof kdv.$inferSelect, 'documentId' | 'embeddingProfileId' | 'createdAt'> & { chunks: ImpChunk[] };
type ImpDoc = Omit<
  typeof kd.$inferSelect,
  | 'baseId'
  | 'sourceConnectionId'
  | 'createdAt'
  | 'updatedAt'
  | 'summary'
  | 'summaryStatus'
  | 'summaryVersionId'
  | 'summaryGeneratedAt'
  | 'summaryError'
  | 'customMetadata'
> & { customMetadata?: Record<string, string>; tagIds: string[]; versions: ImpVer[] };
type ImpWiki = Omit<typeof kwp.$inferSelect, 'baseId' | 'createdAt' | 'updatedAt'> & {
  versions: Array<Omit<typeof kwv.$inferSelect, 'pageId' | 'createdAt'>>;
  sources: Array<{ documentId: string | null; versionId: string | null; chunkId: string | null; stale: boolean }>;
};

export const importKnowledgePackage = (
  db: Database,
  i: {
    baseId: string;
    serverId: string;
    ownerBusinessId: string | null;
    base: Omit<typeof kb.$inferSelect, 'id' | 'serverId' | 'ownerBusinessId' | 'createdAt' | 'updatedAt'>;
    folders: Array<{ id: string; parentId: string | null; name: string; path: string }>;
    tags: Array<{ id: string; name: string }>;
    documents: ImpDoc[];
    wikiPages: ImpWiki[];
    audit?: AuditEntry;
  },
) =>
  db.transaction(async (tx) => {
    await upsertManagedServer(tx, {
      kind: 'knowledge',
      resourceId: i.baseId,
      slug: i.base.slug,
      ownerBusinessId: i.ownerBusinessId,
      serverId: i.serverId,
    });
    await tx.insert(kb).values({ ...i.base, id: i.baseId, serverId: i.serverId, ownerBusinessId: i.ownerBusinessId });
    await assertKnowledgeDocumentQuota(tx, i.baseId, i.documents.length);
    for (const f of [...i.folders].sort((a, b) => a.path.length - b.path.length))
      await tx.insert(kf).values({ ...f, baseId: i.baseId });
    if (i.tags.length) await tx.insert(kt).values(i.tags.map((t) => ({ ...t, baseId: i.baseId })));
    for (const { tagIds, versions, currentVersionId, ...cols } of i.documents) {
      await tx.insert(kd).values({ ...cols, baseId: i.baseId, sourceConnectionId: null, currentVersionId: null });
      if (versions.length) {
        await tx.insert(kdv).values(
          versions.map(({ chunks: _, parentVersionId: _p, ...v }) => ({
            ...v,
            documentId: cols.id,
            parentVersionId: null,
            embeddingProfileId: i.base.embeddingProfileId,
          })),
        );
        await C.insertBatched(
          tx,
          kc,
          versions.flatMap((v) =>
            v.chunks.map((c) => ({
              ...c,
              baseId: i.baseId,
              documentId: cols.id,
              versionId: v.id,
              folderId: cols.folderId,
              embedding: null,
              isCurrentVersion: v.id === currentVersionId,
            })),
          ),
        );
      }
      for (const v of versions) {
        if (v.parentVersionId !== null)
          await tx.update(kdv).set({ parentVersionId: v.parentVersionId }).where(eq(kdv.id, v.id));
      }
      if (currentVersionId !== null) await tx.update(kd).set({ currentVersionId }).where(eq(kd.id, cols.id));
      if (tagIds.length) await tx.insert(kdt).values(tagIds.map((tagId) => ({ documentId: cols.id, tagId })));
    }
    for (const { versions, sources: wSources, parentId: _, currentVersionId, ...pCols } of i.wikiPages) {
      await tx.insert(kwp).values({ ...pCols, baseId: i.baseId, parentId: null, currentVersionId: null });
      if (versions.length) await tx.insert(kwv).values(versions.map((v) => ({ ...v, pageId: pCols.id })));
      if (currentVersionId !== null) await tx.update(kwp).set({ currentVersionId }).where(eq(kwp.id, pCols.id));
      if (wSources.length) await tx.insert(kws).values(wSources.map((s) => ({ ...s, pageId: pCols.id })));
    }
    for (const page of i.wikiPages) {
      if (page.parentId !== null) await tx.update(kwp).set({ parentId: page.parentId }).where(eq(kwp.id, page.id));
    }
    await KB.auditInTx(tx, i.audit, i.baseId);
  });
