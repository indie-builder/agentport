import { AppError, KNOWLEDGE_SOURCE_NOT_FOUND_MESSAGE } from '@agentport/core';
import {
  DOCUMENT_JOB_IN_PROGRESS_MESSAGE,
  type KnowledgeJobPayload,
  type KnowledgeSourceProbeResult,
  type ResourceAccessFilter,
} from '@agentport/shared';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';

import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import * as C from './crud.js';
import { assertKnowledgeDocumentQuota } from './governance.js';
import {
  auditInTx,
  clampDocumentTitle,
  disableDocumentsBySourceTx,
  INSERT_CHUNK,
  type KnowledgeAuditEntry,
  type KnowledgeBaseRow,
  type KnowledgeChunkRow,
  type KnowledgeDocumentRow,
  type KnowledgeJobRow,
  type KnowledgeModelProfileRow,
  type KnowledgeSourceRangeRow,
  type KnowledgeSourceRow,
  type KnowledgeSyncItemRow,
  type KnowledgeSyncRunRow,
  type KnowledgeVersionRow,
  type KnowledgeWikiPageRow,
  type KnowledgeWikiVersionRow,
  markWikiStaleByDocumentsTx,
  pageLimit,
  type PageOptions,
  rangeCoversPathSql,
  runWithAudit,
  type SourceDocumentPatch,
  type SourceReadSnapshot,
  sourceSnapshotMatchesTx,
} from './knowledge-bases.js';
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

type RangeInput = Pick<KnowledgeSourceRangeRow, 'kind' | 'externalId' | 'ref' | 'paths' | 'enabled'>;

// ── Sources & Ranges ──

export const getSourceReadSnapshot = (db: Database, sourceId: string) =>
  db.transaction(async (tx) => {
    const source = await C.forShare(tx, ks, eq(ks.id, sourceId));
    if (!source) return null;
    const ranges = await tx
      .select(C.pickCols(ksr, 'id', 'kind', 'externalId', 'ref', 'paths', 'enabled'))
      .from(ksr)
      .where(eq(ksr.sourceId, sourceId))
      .orderBy(asc(ksr.id));
    return {
      source,
      snapshot: {
        sourceId: source.id,
        ...C.pickCols(source, 'baseId', 'type', 'config', 'secretsEncrypted'),
        ranges,
      } satisfies SourceReadSnapshot,
    };
  });

const rangeCovers = (r: Pick<KnowledgeSourceRangeRow, 'paths'>, p: string | null) =>
  !r.paths.length || (p !== null && r.paths.some((x) => p === x || p.startsWith(`${x}/`)));
const rangeKey = (r: { kind: string; externalId: string; ref: string | null }) =>
  `${r.kind}\u0000${r.externalId}\u0000${r.ref ?? ''}`;

async function replaceRangesTx(tx: Transaction, sourceId: string, ranges: RangeInput[]) {
  const existing = await tx.select().from(ksr).where(eq(ksr.sourceId, sourceId)).for('update');
  const byKey = new Map(existing.map((r) => [rangeKey(r), r]));
  const seen = new Set<string>();
  const keepIds = new Set<string>();
  const rows: KnowledgeSourceRangeRow[] = [];
  for (const r of ranges) {
    const k = rangeKey(r);
    if (seen.has(k)) throw new AppError('CONFLICT', '存在重复的来源范围');
    seen.add(k);
    const cur = byKey.get(k);
    const saved = cur
      ? await C.updateById(tx, ksr, cur.id, { paths: r.paths, enabled: r.enabled })
      : await C.insertOne(tx, ksr, { id: newId('knowledgeSourceRange'), sourceId, ...r });
    if (!saved) throw new Error('knowledge source range write returned no row');
    rows.push(saved);
    keepIds.add(saved.id);
  }
  const removed = existing.filter((r) => !keepIds.has(r.id)).map((r) => r.id);
  if (removed.length) await tx.delete(ksr).where(inArray(ksr.id, removed));
  await tx.execute(sql`
    delete from knowledge_document_source_ranges dsr using knowledge_source_ranges r, knowledge_documents d
    where dsr.range_id = r.id and dsr.document_id = d.id and r.source_id = ${sourceId}
      and (d.source_connection_id is distinct from ${sourceId} or not (r.enabled and ${rangeCoversPathSql(sql`d.source_path`)}))
  `);
  return rows;
}

export const createSource = (
  db: Database,
  {
    ranges,
    ...fields
  }: Omit<
    typeof ks.$inferInsert,
    'id' | 'status' | 'cursor' | 'lastSyncAt' | 'lastSyncStatus' | 'lastError' | 'createdAt' | 'updatedAt'
  > & { ranges: RangeInput[] },
  audit?: KnowledgeAuditEntry,
) =>
  db.transaction(async (tx) => {
    const source = await C.insertOne(tx, ks, { id: newId('knowledgeSource'), ...fields });
    const savedRanges = await replaceRangesTx(tx, source.id, ranges);
    await auditInTx(tx, audit && { target: source.id, ...audit });
    return { source, ranges: savedRanges };
  });

export const getSource = (db: Database, id: string) => C.getById(db, ks, id);
export const listSources = (db: Database, baseId: string, o: PageOptions = {}) =>
  C.listKeyset(db, ks, { where: [eq(ks.baseId, baseId)], cursor: o.cursor, limit: pageLimit(o) });
export const updateSource = (
  db: Database,
  id: string,
  patch: C.PatchOf<
    Pick<
      KnowledgeSourceRow,
      | 'name'
      | 'config'
      | 'secretsEncrypted'
      | 'status'
      | 'syncCron'
      | 'cursor'
      | 'lastSyncAt'
      | 'lastSyncStatus'
      | 'lastError'
    >
  >,
  audit?: KnowledgeAuditEntry,
) =>
  runWithAudit(
    db,
    audit,
    (h) => C.updateById(h, ks, id, C.patchFields(patch, { updatedAt: new Date() })),
    (row) => (row && audit ? { target: row.id, ...audit } : undefined),
  );

export const deleteSource = (db: Database, id: string, documents: 'keep' | 'delete', audit?: KnowledgeAuditEntry) =>
  db.transaction(async (tx) => {
    if (!(await C.forUpd(tx, ks, eq(ks.id, id)))) return null;
    const rows = await tx
      .select({ id: kd.id })
      .from(kd)
      .where(eq(kd.sourceConnectionId, id))
      .orderBy(asc(kd.id))
      .for('update');
    const affected = documents === 'keep' ? await disableDocumentsBySourceTx(tx, id) : rows;
    const docIds = affected.map((r) => r.id);
    await markWikiStaleByDocumentsTx(tx, docIds);
    if (documents === 'delete' && docIds.length) await tx.delete(kd).where(inArray(kd.id, docIds));
    await tx.delete(ks).where(eq(ks.id, id));
    await auditInTx(tx, audit && { target: id, ...audit });
    return { documents, affected: affected.length };
  });

export const listRanges = (db: Database, sourceId: string) =>
  C.listRows(db, ksr, { where: [eq(ksr.sourceId, sourceId)], orderBy: [asc(ksr.id)] });
export const listRangesBySourceIds = (db: Database, ids: string[]) =>
  C.groupByCol(db, ksr, ksr.sourceId, ids, 'sourceId', [asc(ksr.sourceId), asc(ksr.id)]);

export const replaceSourceScope = (
  db: Database,
  sourceId: string,
  {
    ranges: nextRanges,
    ...fields
  }: C.PatchOf<
    Pick<KnowledgeSourceRow, 'name' | 'config' | 'secretsEncrypted' | 'status' | 'syncCron'> & {
      ranges: RangeInput[];
    }
  >,
  audit?: KnowledgeAuditEntry,
) =>
  db.transaction(async (tx) => {
    if (!(await C.forUpd(tx, ks, eq(ks.id, sourceId))))
      throw new AppError('NOT_FOUND', KNOWLEDGE_SOURCE_NOT_FOUND_MESSAGE);
    const source = await C.updateById(tx, ks, sourceId, C.patchFields(fields, { updatedAt: new Date() }));
    if (!source) throw new Error('knowledge source update returned no row');
    const ranges =
      nextRanges === undefined
        ? await C.listRows(tx, ksr, { where: [eq(ksr.sourceId, sourceId)], orderBy: [asc(ksr.id)] })
        : await replaceRangesTx(tx, sourceId, nextRanges);
    const docs = await tx
      .select()
      .from(kd)
      .where(eq(kd.sourceConnectionId, sourceId))
      .orderBy(asc(kd.id))
      .for('update');
    const coveredIds = new Set(
      (
        await tx.execute<{ id: string }>(sql`
          select distinct dsr.document_id as id from knowledge_document_source_ranges dsr
          join knowledge_source_ranges r on r.id = dsr.range_id join knowledge_documents d on d.id = dsr.document_id
          where r.source_id = ${sourceId} and d.source_connection_id = ${sourceId} and r.enabled and ${rangeCoversPathSql(sql`d.source_path`)}
        `)
      ).map((r) => r.id),
    );
    const okStatus = source.status === 'active' || source.status === 'paused';
    const reason: Exclude<KnowledgeDocumentRow['disabledReason'], null> =
      source.status === 'disabled' ? 'source' : source.status === 'auth_error' ? 'remote' : 'range';
    const disabledDocumentIds: string[] = [];
    for (const d of docs) {
      if (okStatus && coveredIds.has(d.id)) continue;
      await tx
        .update(kd)
        .set({
          status: 'disabled',
          disabledReason: d.disabledReason === 'manual' ? 'manual' : reason,
          updatedAt: new Date(),
        })
        .where(eq(kd.id, d.id));
      disabledDocumentIds.push(d.id);
    }
    await markWikiStaleByDocumentsTx(tx, disabledDocumentIds);
    await auditInTx(tx, audit && { target: source.id, ...audit });
    return { source, ranges, disabledDocumentIds };
  });

export const setDocumentSourceRanges = (
  db: Database,
  docId: string,
  rangeIds: string[],
  snap: SourceReadSnapshot,
  patch: SourceDocumentPatch,
) => {
  const unique = [...new Set(rangeIds)];
  return db.transaction(async (tx) => {
    if (!(await sourceSnapshotMatchesTx(tx, snap))) return null;
    const doc = await C.forUpd(tx, kd, eq(kd.id, docId));
    if (!doc || doc.baseId !== snap.baseId || doc.sourceConnectionId !== snap.sourceId) return null;
    const selected = unique.map((id) => {
      const r = snap.ranges.find((e) => e.id === id);
      if (!r?.enabled) throw new AppError('INVALID_INPUT', '范围不属于该来源的当前快照');
      return r;
    });
    if (!selected.some((r) => rangeCovers(r, patch.sourcePath))) {
      throw new AppError('INVALID_INPUT', '来源范围未覆盖条目路径');
    }
    const now = new Date();
    const row = await C.updateById(tx, kd, docId, {
      ...patch,
      title: clampDocumentTitle(patch.title),
      lastSyncedAt: now,
      updatedAt: now,
      ...(doc.disabledReason === 'manual'
        ? {}
        : {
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

// ── Sync Runs & Items ──

export const createSyncJob = (db: Database, sourceId: string, audit?: KnowledgeAuditEntry) =>
  db.transaction(async (tx) => {
    await C.lockKnowledgeSyncSource(tx, sourceId);
    const src = await C.getById(tx, ks, sourceId);
    if (!src) return { status: 'not_found' } as const;
    if (src.status !== 'active') return { status: 'not_active' } as const;
    if (await C.existsWhere(tx, kj, eq(kj.sourceId, sourceId), inArray(kj.status, ['queued', 'running']))) {
      return { status: 'in_progress' } as const;
    }
    const runId = newId('knowledgeSyncRun');
    const run = await C.insertOne(tx, ksrn, {
      id: runId,
      sourceId,
      status: 'queued',
      cursorBefore: src.cursor,
    });
    const job = await C.insertOne(tx, kj, {
      id: newId('knowledgeJob'),
      type: 'sync',
      baseId: src.baseId,
      documentId: null,
      sourceId,
      status: 'queued',
      payload: { type: 'sync', sourceId, syncRunId: runId },
    });
    await auditInTx(tx, audit && { target: sourceId, ...audit });
    return { status: 'created', job, run } as const;
  });

export const listSyncRuns = (db: Database, sourceId: string, o: PageOptions = {}) =>
  C.listKeyset(db, ksrn, {
    where: [eq(ksrn.sourceId, sourceId)],
    cursor: o.cursor,
    limit: pageLimit(o),
  });
export const recordSyncItem = (db: Database, i: Omit<typeof ksi.$inferInsert, 'id' | 'createdAt'>) =>
  C.insertOne(db, ksi, { id: newId('knowledgeSyncItem'), ...i });
export const listSyncItems = (
  db: Database,
  syncRunId: string,
  f: PageOptions & { status?: KnowledgeSyncItemRow['status'] } = {},
) =>
  C.listKeyset(db, ksi, {
    where: [eq(ksi.syncRunId, syncRunId), C.optEq(ksi.status, f.status)],
    cursor: f.cursor,
    limit: pageLimit(f),
  });

// ── Jobs ──

export const createJob = (
  db: DbHandle,
  i: {
    type: KnowledgeJobRow['type'];
    baseId: string | null;
    documentId: string | null;
    sourceId: string | null;
    payload: KnowledgeJobPayload;
    result?: KnowledgeSourceProbeResult | null;
  },
) => C.insertOne(db, kj, { id: newId('knowledgeJob'), ...i });

export const createDocumentRetryJob = (
  db: Database,
  i: {
    baseId: string | null;
    documentId: string;
    sourceId: string | null;
    payload: KnowledgeJobPayload;
    faqDraftBinding?: { versionId: string; jobKey: 'indexingJobId' | 'faqImportJobId' } | null;
  },
  audit?: KnowledgeAuditEntry,
) =>
  db.transaction(async (tx) => {
    if (i.baseId !== null) {
      const [b] = await tx.select({ id: kb.id }).from(kb).where(eq(kb.id, i.baseId)).limit(1).for('key share');
      if (!b) return null;
    }
    if (!(await C.forUpd(tx, kd, eq(kd.id, i.documentId)))) return null;
    if ((await findActiveReprocessJobId(tx, i.documentId)) !== null) {
      throw new AppError('CONFLICT', DOCUMENT_JOB_IN_PROGRESS_MESSAGE);
    }
    const created = await createJob(tx, {
      type: i.payload.type,
      baseId: i.baseId,
      documentId: i.documentId,
      sourceId: i.sourceId,
      payload: i.payload,
    });
    if (i.faqDraftBinding) {
      const { versionId, jobKey } = i.faqDraftBinding;
      const rebind =
        jobKey === 'indexingJobId'
          ? sql`jsonb_build_object('indexingJobId', ${created.id}::text)`
          : sql`jsonb_build_object('faqImportJobId', ${created.id}::text)`;
      const bound = await C.updateExists(
        tx,
        kdv,
        { metadata: sql`${kdv.metadata} || ${rebind}` },
        eq(kdv.id, versionId),
        sql`${kdv.metadata} ->> 'publication' = 'draft'`,
        jobKey === 'indexingJobId'
          ? sql`${kdv.metadata} -> 'faqImport' is null`
          : sql`${kdv.metadata} -> 'faqImport' is not null`,
      );
      if (!bound) throw new AppError('CONFLICT', '目标 FAQ 草稿已变化，请刷新后重试');
    }
    await auditInTx(tx, audit && { target: i.documentId, ...audit });
    return created;
  });

export const getJob = (db: Database, id: string) => C.getById(db, kj, id);

const findActiveDocJob = async (db: DbHandle, docId: string, types: KnowledgeJobRow['type'][]) =>
  (
    await db
      .select({ id: kj.id })
      .from(kj)
      .where(and(eq(kj.documentId, docId), inArray(kj.type, types), inArray(kj.status, ['queued', 'running'])))
      .orderBy(desc(kj.createdAt), desc(kj.id))
      .limit(1)
  )[0]?.id ?? null;

export const findActiveIngestJobId = (db: DbHandle, docId: string) => findActiveDocJob(db, docId, ['ingest']);
export const findActiveReprocessJobId = (db: DbHandle, docId: string) =>
  findActiveDocJob(db, docId, ['ingest', 'reindex']);

export function listJobs(
  db: Database,
  f: PageOptions & {
    baseId?: string;
    documentId?: string;
    status?: KnowledgeJobRow['status'];
    ids?: string[];
    access?: ResourceAccessFilter;
  } = {},
) {
  const scope = f.access ? C.resourceScopeWhere(f.access, kb.id, kb.ownerBusinessId) : undefined;
  return C.keysetPage(db, {
    table: kj,
    cursor: f.cursor,
    limit: pageLimit(f),
    where: [
      C.optEq(kj.baseId, f.baseId),
      C.optEq(kj.documentId, f.documentId),
      C.optEq(kj.status, f.status),
      f.ids?.length ? inArray(kj.id, f.ids) : undefined,
      scope ? inArray(kj.baseId, db.select({ id: kb.id }).from(kb).where(scope)) : undefined,
    ],
    load: ({ where, limit }) =>
      db
        .select({
          ...C.pickCols(
            kj,
            'id',
            'type',
            'status',
            'step',
            'progress',
            'attempts',
            'error',
            'result',
            'documentId',
            'sourceId',
            'createdAt',
            'startedAt',
            'endedAt',
          ),
          documentTitle: kd.title,
          sourceName: ks.name,
        })
        .from(kj)
        .leftJoin(kd, eq(kj.documentId, kd.id))
        .leftJoin(ks, eq(kj.sourceId, ks.id))
        .where(where)
        .orderBy(desc(kj.createdAt), desc(kj.id))
        .limit(limit),
  });
}

function syncRefOf(job: KnowledgeJobRow) {
  const p = job.payload;
  if (p.type !== 'sync' || typeof p.syncRunId !== 'string' || !p.syncRunId) {
    throw new Error(`knowledge sync job ${job.id} has no syncRunId`);
  }
  if (job.sourceId === null || (p.sourceId !== undefined && p.sourceId !== job.sourceId)) {
    throw new Error(`knowledge sync job ${job.id} has an invalid sourceId`);
  }
  return { syncRunId: p.syncRunId, sourceId: job.sourceId };
}

export const claimJob = (db: Database, id: string) =>
  db.transaction(async (tx) => {
    const startedAt = new Date();
    const row = await C.updateById(
      tx,
      kj,
      id,
      { status: 'running', startedAt, attempts: sql`${kj.attempts} + 1` },
      eq(kj.status, 'queued'),
    );
    if (!row) return null;
    if (row.type === 'sync') {
      const { syncRunId, sourceId } = syncRefOf(row);
      const ok = await C.updateExists(
        tx,
        ksrn,
        {
          status: 'running',
          startedAt: sql`coalesce(${ksrn.startedAt}, ${startedAt.toISOString()})`,
        },
        eq(ksrn.id, syncRunId),
        eq(ksrn.sourceId, sourceId),
        inArray(ksrn.status, ['queued', 'running']),
      );
      if (!ok) throw new Error(`sync run ${syncRunId} is not active for job ${row.id}`);
    }
    return row;
  });

export const requeueKnowledgeJob = (db: Database, id: string, i: { error?: string; keepStartedAt?: boolean } = {}) =>
  C.updateExists(
    db,
    kj,
    {
      status: 'queued',
      ...(i.keepStartedAt ? {} : { startedAt: null }),
      step: null,
      ...(i.error === undefined ? {} : { error: i.error }),
    },
    eq(kj.id, id),
    eq(kj.status, 'running'),
  );

export type FinishJobInput = {
  fromStatus?: Extract<KnowledgeJobRow['status'], 'queued' | 'running'>;
  status: Extract<KnowledgeJobRow['status'], 'succeeded' | 'failed' | 'cancelled'>;
  error?: string | null;
  step?: string | null;
  progress?: number;
  result?: { cursorAfter: Record<string, unknown>; stats: KnowledgeSyncRunRow['stats'] };
  probeResult?: KnowledgeSourceProbeResult | null;
};

export const finishJob = (db: Database, id: string, i: FinishJobInput) =>
  db.transaction(async (tx) => {
    const endedAt = new Date();
    const row = await C.updateById(
      tx,
      kj,
      id,
      {
        status: i.status,
        error: i.error ?? null,
        step: i.step ?? null,
        progress: i.progress ?? 100,
        result: i.probeResult ?? null,
        endedAt,
      },
      eq(kj.status, i.fromStatus ?? 'running'),
    );
    if (row?.type !== 'sync') return row;
    const { syncRunId, sourceId } = syncRefOf(row);
    if (i.status === 'succeeded' && !i.result) throw new Error(`sync job ${row.id} succeeded without cursorAfter`);
    const ok = await C.updateExists(
      tx,
      ksrn,
      {
        status: i.status,
        endedAt,
        error: i.error ?? null,
        ...(i.status === 'succeeded' && i.result ? { cursorAfter: i.result.cursorAfter, stats: i.result.stats } : {}),
      },
      eq(ksrn.id, syncRunId),
      eq(ksrn.sourceId, sourceId),
      inArray(ksrn.status, ['queued', 'running']),
    );
    if (!ok) throw new Error(`sync run ${syncRunId} is not active for job ${row.id}`);
    await tx
      .update(ks)
      .set({
        lastSyncAt: endedAt,
        lastSyncStatus: i.status,
        lastError: i.error ?? null,
        updatedAt: endedAt,
        ...(i.status === 'succeeded' && i.result ? { cursor: i.result.cursorAfter } : {}),
      })
      .where(eq(ks.id, sourceId));
    return row;
  });

// ── Model Profiles & Package Import ──

export const createModelProfile = (
  db: DbHandle,
  i: Omit<typeof kmp.$inferInsert, 'id' | 'createdAt' | 'updatedAt'>,
  audit?: KnowledgeAuditEntry,
) =>
  runWithAudit(
    db,
    audit,
    (h) => C.insertOne(h, kmp, { id: newId('knowledgeModelProfile'), ...i }),
    (row) => audit && { target: row.id, ...audit },
  );

export const listModelProfiles = (db: Database) =>
  db
    .select({
      ...C.pickCols(
        kmp,
        'id',
        'kind',
        'name',
        'endpointUrl',
        'model',
        'dimensions',
        'embeddingProtocol',
        'imageInputEnabled',
        'enabled',
        'createdAt',
        'updatedAt',
      ),
      hasSecret: sql<boolean>`${kmp.secretsEncrypted} is not null`,
    })
    .from(kmp)
    .orderBy(asc(kmp.kind), asc(kmp.name));

export const getModelProfileWithSecret = (db: Database, id: string) => C.getById(db, kmp, id);
export const findModelProfileByName = (db: DbHandle, kind: KnowledgeModelProfileRow['kind'], name: string) =>
  C.getOne(db, kmp, eq(kmp.kind, kind), eq(kmp.name, name));
export const deleteModelProfile = (db: Database, id: string, audit?: KnowledgeAuditEntry) =>
  runWithAudit(
    db,
    audit,
    (h) => C.deleteById(h, kmp, id),
    (ok) => (ok && audit ? { target: id, ...audit } : undefined),
  );
export const updateModelProfile = (
  db: Database,
  id: string,
  patch: C.PatchOf<
    Pick<
      KnowledgeModelProfileRow,
      | 'name'
      | 'endpointUrl'
      | 'model'
      | 'dimensions'
      | 'embeddingProtocol'
      | 'imageInputEnabled'
      | 'secretsEncrypted'
      | 'enabled'
    >
  >,
  audit?: KnowledgeAuditEntry,
) =>
  runWithAudit(
    db,
    audit,
    (h) => C.updateById(h, kmp, id, C.patchFields(patch, { updatedAt: new Date() })),
    (row) => (row && audit ? { target: row.id, ...audit } : undefined),
  );

type ImpDoc = Omit<
  KnowledgeDocumentRow,
  | 'baseId'
  | 'sourceConnectionId'
  | 'createdAt'
  | 'updatedAt'
  | 'summary'
  | 'summaryStatus'
  | 'summaryVersionId'
  | 'summaryGeneratedAt'
  | 'summaryError'
> & {
  tagIds: string[];
  versions: Array<
    Omit<KnowledgeVersionRow, 'documentId' | 'embeddingProfileId' | 'createdAt'> & {
      chunks: Array<
        Omit<
          KnowledgeChunkRow,
          'baseId' | 'documentId' | 'versionId' | 'folderId' | 'embedding' | 'searchVector' | 'createdAt' | 'updatedAt'
        >
      >;
    }
  >;
};

type ImpWiki = Omit<KnowledgeWikiPageRow, 'baseId' | 'createdAt' | 'updatedAt'> & {
  versions: Array<Omit<KnowledgeWikiVersionRow, 'pageId' | 'createdAt'>>;
  sources: Array<{
    documentId: string | null;
    versionId: string | null;
    chunkId: string | null;
    stale: boolean;
  }>;
};

export async function importKnowledgePackage(
  db: Database,
  i: {
    baseId: string;
    serverId: string;
    ownerBusinessId: string | null;
    base: Omit<KnowledgeBaseRow, 'id' | 'serverId' | 'ownerBusinessId' | 'createdAt' | 'updatedAt'>;
    folders: Array<{ id: string; parentId: string | null; name: string; path: string }>;
    tags: Array<{ id: string; name: string }>;
    documents: ImpDoc[];
    wikiPages: ImpWiki[];
    audit?: KnowledgeAuditEntry;
  },
) {
  await db.transaction(async (tx) => {
    await upsertManagedServer(tx, {
      kind: 'knowledge',
      resourceId: i.baseId,
      slug: i.base.slug,
      ownerBusinessId: i.ownerBusinessId,
      serverId: i.serverId,
    });
    await tx.insert(kb).values({
      ...i.base,
      id: i.baseId,
      serverId: i.serverId,
      ownerBusinessId: i.ownerBusinessId,
    });
    await assertKnowledgeDocumentQuota(tx, i.baseId, i.documents.length);
    for (const f of [...i.folders].sort((a, b) => a.path.length - b.path.length)) {
      await tx.insert(kf).values({ ...f, baseId: i.baseId });
    }
    if (i.tags.length) await tx.insert(kt).values(i.tags.map((t) => ({ ...t, baseId: i.baseId })));
    for (const doc of i.documents) {
      const { tagIds, versions, currentVersionId, ...cols } = doc;
      await tx.insert(kd).values({ ...cols, baseId: i.baseId, sourceConnectionId: null, currentVersionId: null });
      for (const ver of versions) {
        const { chunks, parentVersionId: _, ...vCols } = ver;
        await tx.insert(kdv).values({
          ...vCols,
          documentId: doc.id,
          parentVersionId: null,
          embeddingProfileId: i.base.embeddingProfileId,
        });
        await C.insertBatched(
          tx,
          kc,
          chunks.map((c) => ({
            ...c,
            baseId: i.baseId,
            documentId: doc.id,
            versionId: ver.id,
            folderId: doc.folderId,
            embedding: null,
          })),
          INSERT_CHUNK,
        );
      }
      for (const ver of versions) {
        if (ver.parentVersionId !== null) {
          await tx.update(kdv).set({ parentVersionId: ver.parentVersionId }).where(eq(kdv.id, ver.id));
        }
      }
      if (currentVersionId !== null) await tx.update(kd).set({ currentVersionId }).where(eq(kd.id, doc.id));
      if (tagIds.length) await tx.insert(kdt).values(tagIds.map((tagId) => ({ documentId: doc.id, tagId })));
    }
    for (const page of i.wikiPages) {
      const { versions, sources, parentId: _, currentVersionId, ...pCols } = page;
      await tx.insert(kwp).values({ ...pCols, baseId: i.baseId, parentId: null, currentVersionId: null });
      for (const v of versions) await tx.insert(kwv).values({ ...v, pageId: page.id });
      if (currentVersionId !== null) await tx.update(kwp).set({ currentVersionId }).where(eq(kwp.id, page.id));
      if (sources.length) await tx.insert(kws).values(sources.map((s) => ({ ...s, pageId: page.id })));
    }
    for (const page of i.wikiPages) {
      if (page.parentId !== null) await tx.update(kwp).set({ parentId: page.parentId }).where(eq(kwp.id, page.id));
    }
    await auditInTx(tx, i.audit && { target: i.baseId, ...i.audit });
  });
}
