import { AppError, fail, KNOWLEDGE_SOURCE_NOT_FOUND_MESSAGE } from '@agentport/core';
import {
  DOCUMENT_JOB_IN_PROGRESS_MESSAGE,
  type KnowledgeJobPayload,
  type KnowledgeSourceProbeResult,
  type ResourceAccessFilter,
} from '@agentport/shared';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../../client.js';
import { newId } from '../../id.js';
import * as s from '../../schema.js';
import { resourceScopeWhere } from '../access.js';
import * as c from '../crud.js';
import { lockKnowledgeSyncSource } from '../locks.js';
import { keysetPage, keysetQueryPage } from '../pagination.js';
import {
  clampDocumentTitle,
  disableDocumentsBySourceTx,
  type KnowledgeDocumentRow,
  type KnowledgeJobRow,
  type KnowledgeSourceRangeRow,
  type KnowledgeSourceRow,
  type KnowledgeSyncItemRow,
  type KnowledgeSyncRunRow,
  listRangeSnapshotsTx,
  markWikiStaleByDocumentsTx,
  type PageOptions,
  pageLimit,
  rangeCoversPathSql,
  type SourceDocumentPatch,
  type SourceReadSnapshot,
  sourceSnapshotMatchesTx,
} from './bases.js';

type RangeInput = Pick<
  KnowledgeSourceRangeRow,
  'kind' | 'externalId' | 'ref' | 'paths' | 'enabled'
>;
type SourcePatch = Partial<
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
>;

export interface FinishJobInput {
  fromStatus?: Extract<KnowledgeJobRow['status'], 'queued' | 'running'>;
  status: Extract<KnowledgeJobRow['status'], 'succeeded' | 'failed' | 'cancelled'>;
  error?: string | null;
  step?: string | null;
  progress?: number;
  result?: { cursorAfter: Record<string, unknown>; stats: KnowledgeSyncRunRow['stats'] };
  probeResult?: KnowledgeSourceProbeResult | null;
}

export const getSourceReadSnapshot = (db: Database, sourceId: string) =>
  db.transaction(async (tx) => {
    const source = await c.lockById(tx, s.knowledgeSources, sourceId, 'share');
    if (!source) return null;
    const { id, baseId, type, config, secretsEncrypted } = source;
    return {
      source,
      snapshot: {
        sourceId: id,
        baseId,
        type,
        config,
        secretsEncrypted,
        ranges: await listRangeSnapshotsTx(tx, sourceId),
      },
    };
  });

const rangeCoversSourcePath = (
  range: Pick<KnowledgeSourceRangeRow, 'paths'>,
  sourcePath: string | null,
) =>
  range.paths.length === 0 ||
  (sourcePath !== null &&
    range.paths.some((p) => sourcePath === p || sourcePath.startsWith(`${p}/`)));

export function createSource(
  db: Database,
  input: Pick<
    KnowledgeSourceRow,
    'baseId' | 'type' | 'name' | 'config' | 'secretsEncrypted' | 'syncCron'
  > & { ranges: RangeInput[] },
) {
  const { ranges, ...fields } = input;
  return db.transaction(async (tx) => {
    const source = await c.insertNew(tx, s.knowledgeSources, 'knowledgeSource', fields);
    return { source, ranges: await replaceRangesTx(tx, source.id, ranges) };
  });
}

export const getSource = (db: Database, id: string) => c.getById(db, s.knowledgeSources, id);
export const listSources = (db: Database, baseId: string, options: PageOptions = {}) =>
  keysetQueryPage(db, {
    table: s.knowledgeSources,
    cursor: options.cursor,
    limit: pageLimit(options),
    where: [eq(s.knowledgeSources.baseId, baseId)],
  });
export const updateSource = (db: Database, id: string, patch: SourcePatch) =>
  c.updateById(db, s.knowledgeSources, id, c.touchPatch({ ...patch }));

export const deleteSource = (db: Database, id: string, documents: 'keep' | 'delete') =>
  db.transaction(async (tx) => {
    const source = await c.lockById(tx, s.knowledgeSources, id);
    if (!source) return null;
    const rows = await tx
      .select({ id: s.knowledgeDocuments.id })
      .from(s.knowledgeDocuments)
      .where(eq(s.knowledgeDocuments.sourceConnectionId, id))
      .orderBy(asc(s.knowledgeDocuments.id))
      .for('update');
    const affectedRows = documents === 'keep' ? await disableDocumentsBySourceTx(tx, id) : rows;
    const documentIds = affectedRows.map((row) => row.id);
    await markWikiStaleByDocumentsTx(tx, documentIds);
    if (documents === 'delete' && documentIds.length > 0)
      await tx.delete(s.knowledgeDocuments).where(inArray(s.knowledgeDocuments.id, documentIds));
    await tx.delete(s.knowledgeSources).where(eq(s.knowledgeSources.id, id));
    return { documents, affected: affectedRows.length };
  });

const rangeKey = (r: { kind: string; externalId: string; ref: string | null }) =>
  `${r.kind}\u0000${r.externalId}\u0000${r.ref ?? ''}`;

async function replaceRangesTx(tx: Transaction, sourceId: string, ranges: RangeInput[]) {
  const existing = await tx
    .select()
    .from(s.knowledgeSourceRanges)
    .where(eq(s.knowledgeSourceRanges.sourceId, sourceId))
    .for('update');
  const byKey = c.indexBy(existing, rangeKey);
  const seen = new Set<string>();
  const keepIds = new Set<string>();
  const rows: KnowledgeSourceRangeRow[] = [];
  for (const range of ranges) {
    const key = rangeKey(range);
    if (seen.has(key)) fail('CONFLICT', '存在重复的来源范围');
    seen.add(key);
    const current = byKey.get(key);
    const row = current
      ? await c.updateById(tx, s.knowledgeSourceRanges, current.id, {
          paths: range.paths,
          enabled: range.enabled,
        })
      : await c.insertNew(tx, s.knowledgeSourceRanges, 'knowledgeSourceRange', {
          sourceId,
          ...range,
        });
    if (!row) throw new Error('knowledge source range update returned no row');
    rows.push(row);
    keepIds.add(row.id);
  }
  const removed = existing.filter((row) => !keepIds.has(row.id)).map((row) => row.id);
  if (removed.length > 0)
    await tx.delete(s.knowledgeSourceRanges).where(inArray(s.knowledgeSourceRanges.id, removed));
  await tx.execute(sql`
    delete from knowledge_document_source_ranges dsr using knowledge_source_ranges r, knowledge_documents d
    where dsr.range_id = r.id and dsr.document_id = d.id and r.source_id = ${sourceId}
      and (d.source_connection_id is distinct from ${sourceId} or not (r.enabled and ${rangeCoversPathSql(sql`d.source_path`)}))
  `);
  return rows;
}

export const listRanges = (db: DbHandle, sourceId: string) =>
  c.listWhere(
    db,
    s.knowledgeSourceRanges,
    eq(s.knowledgeSourceRanges.sourceId, sourceId),
    asc(s.knowledgeSourceRanges.id),
  );

export async function listRangesBySourceIds(db: Database, sourceIds: string[]) {
  return sourceIds.length === 0
    ? new Map<string, KnowledgeSourceRangeRow[]>()
    : c.mapGroupBy(
        await c.listWhere(
          db,
          s.knowledgeSourceRanges,
          inArray(s.knowledgeSourceRanges.sourceId, sourceIds),
          asc(s.knowledgeSourceRanges.sourceId),
          asc(s.knowledgeSourceRanges.id),
        ),
        (row) => row.sourceId,
      );
}

export const replaceSourceScope = (
  db: Database,
  sourceId: string,
  patch: Partial<
    Pick<KnowledgeSourceRow, 'name' | 'config' | 'secretsEncrypted' | 'status' | 'syncCron'>
  > & { ranges?: RangeInput[] | undefined },
) =>
  db.transaction(async (tx) => {
    const current = await c.lockById(tx, s.knowledgeSources, sourceId);
    if (!current) fail('NOT_FOUND', KNOWLEDGE_SOURCE_NOT_FOUND_MESSAGE);
    const { ranges: nextRanges, ...sourcePatch } = patch;
    const source = await c.updateById(
      tx,
      s.knowledgeSources,
      sourceId,
      c.touchPatch({ ...sourcePatch }),
    );
    if (!source) throw new Error('knowledge source update returned no row');
    const ranges =
      nextRanges === undefined
        ? await listRanges(tx, sourceId)
        : await replaceRangesTx(tx, sourceId, nextRanges);
    const documents = await tx
      .select()
      .from(s.knowledgeDocuments)
      .where(eq(s.knowledgeDocuments.sourceConnectionId, sourceId))
      .orderBy(asc(s.knowledgeDocuments.id))
      .for('update');
    const covered = await tx.execute<{ id: string }>(sql`
      select distinct dsr.document_id as id from knowledge_document_source_ranges dsr
      join knowledge_source_ranges r on r.id = dsr.range_id join knowledge_documents d on d.id = dsr.document_id
      where r.source_id = ${sourceId} and d.source_connection_id = ${sourceId} and r.enabled and ${rangeCoversPathSql(sql`d.source_path`)}
    `);
    const coveredIds = new Set(covered.map((r) => r.id));
    const statusAllowsRead = source.status === 'active' || source.status === 'paused';
    const reason: Exclude<KnowledgeDocumentRow['disabledReason'], null> =
      source.status === 'disabled' ? 'source' : source.status === 'auth_error' ? 'remote' : 'range';
    const disabledDocumentIds: string[] = [];
    for (const document of documents) {
      if (statusAllowsRead && coveredIds.has(document.id)) continue;
      await c.updateById(tx, s.knowledgeDocuments, document.id, {
        status: 'disabled',
        disabledReason: document.disabledReason === 'manual' ? 'manual' : reason,
        updatedAt: new Date(),
      });
      disabledDocumentIds.push(document.id);
    }
    await markWikiStaleByDocumentsTx(tx, disabledDocumentIds);
    return { source, ranges, disabledDocumentIds };
  });

export function setDocumentSourceRanges(
  db: Database,
  documentId: string,
  rangeIds: string[],
  snapshot: SourceReadSnapshot,
  patch: SourceDocumentPatch,
) {
  const unique = [...new Set(rangeIds)];
  return db.transaction(async (tx) => {
    if (!(await sourceSnapshotMatchesTx(tx, snapshot))) return null;
    const document = await c.lockById(tx, s.knowledgeDocuments, documentId);
    if (
      !document ||
      document.baseId !== snapshot.baseId ||
      document.sourceConnectionId !== snapshot.sourceId
    )
      return null;
    const selected = unique.map((rangeId) => {
      const range = snapshot.ranges.find((entry) => entry.id === rangeId);
      if (!range?.enabled) fail('INVALID_INPUT', '范围不属于该来源的当前快照');
      return range;
    });
    if (!selected.some((range) => rangeCoversSourcePath(range, patch.sourcePath)))
      fail('INVALID_INPUT', '来源范围未覆盖条目路径');
    const row = await c.updateById(tx, s.knowledgeDocuments, documentId, {
      ...patch,
      title: clampDocumentTitle(patch.title),
      lastSyncedAt: new Date(),
      ...(document.disabledReason === 'manual'
        ? {}
        : {
            status: document.currentVersionId ? ('ready' as const) : ('processing' as const),
            disabledReason: null,
          }),
      updatedAt: new Date(),
    });
    await c.replaceChildren(
      tx,
      s.knowledgeDocumentSourceRanges,
      s.knowledgeDocumentSourceRanges.documentId,
      documentId,
      unique.map((rangeId) => ({ documentId, rangeId })),
    );
    return row;
  });
}

export const createSyncJob = (db: Database, sourceId: string) =>
  db.transaction(async (tx) => {
    await lockKnowledgeSyncSource(tx, sourceId);
    const source = await c.getById(tx, s.knowledgeSources, sourceId);
    if (!source) return { status: 'not_found' } as const;
    if (source.status !== 'active') return { status: 'not_active' } as const;
    if (
      await c.existsWhere(
        tx,
        s.knowledgeJobs,
        and(
          eq(s.knowledgeJobs.sourceId, sourceId),
          inArray(s.knowledgeJobs.status, ['queued', 'running']),
        ),
      )
    )
      return { status: 'in_progress' } as const;
    const runId = newId('knowledgeSyncRun');
    const run = await c.insertRow(
      tx,
      s.knowledgeSyncRuns,
      { id: runId, sourceId, status: 'queued', cursorBefore: source.cursor },
      'knowledge sync run',
    );
    const job = await c.insertNew(tx, s.knowledgeJobs, 'knowledgeJob', {
      type: 'sync',
      baseId: source.baseId,
      documentId: null,
      sourceId,
      status: 'queued',
      payload: { type: 'sync', sourceId, syncRunId: runId },
    });
    return { status: 'created', job, run } as const;
  });

export const listSyncRuns = (db: Database, sourceId: string, options: PageOptions = {}) =>
  keysetQueryPage(db, {
    table: s.knowledgeSyncRuns,
    cursor: options.cursor,
    limit: pageLimit(options),
    where: [eq(s.knowledgeSyncRuns.sourceId, sourceId)],
  });

export const recordSyncItem = (
  db: Database,
  input: Omit<typeof s.knowledgeSyncItems.$inferInsert, 'id' | 'createdAt'>,
) => c.insertNew(db, s.knowledgeSyncItems, 'knowledgeSyncItem', input);

export const listSyncItems = (
  db: Database,
  syncRunId: string,
  filter: PageOptions & { status?: KnowledgeSyncItemRow['status'] } = {},
) =>
  keysetQueryPage(db, {
    table: s.knowledgeSyncItems,
    cursor: filter.cursor,
    limit: pageLimit(filter),
    where: [
      eq(s.knowledgeSyncItems.syncRunId, syncRunId),
      c.eqIf(s.knowledgeSyncItems.status, filter.status),
    ],
  });

export const createJob = (
  db: DbHandle,
  input: {
    type: KnowledgeJobRow['type'];
    baseId: string | null;
    documentId: string | null;
    sourceId: string | null;
    payload: KnowledgeJobPayload;
    result?: KnowledgeSourceProbeResult | null;
  },
) => c.insertNew(db, s.knowledgeJobs, 'knowledgeJob', input);

export const createDocumentRetryJob = (
  db: Database,
  input: {
    baseId: string | null;
    documentId: string;
    sourceId: string | null;
    payload: KnowledgeJobPayload;
    faqDraftBinding?: { versionId: string; jobKey: 'indexingJobId' | 'faqImportJobId' } | null;
  },
) =>
  db.transaction(async (tx) => {
    if (
      input.baseId !== null &&
      !(await c.lockById(tx, s.knowledgeBases, input.baseId, 'key share'))
    )
      return null;
    if (!(await c.lockById(tx, s.knowledgeDocuments, input.documentId))) return null;
    if ((await findActiveReprocessJobId(tx, input.documentId)) !== null)
      throw new AppError('CONFLICT', DOCUMENT_JOB_IN_PROGRESS_MESSAGE);
    const created = await createJob(tx, {
      type: input.payload.type,
      baseId: input.baseId,
      documentId: input.documentId,
      sourceId: input.sourceId,
      payload: input.payload,
    });
    if (input.faqDraftBinding) {
      const { versionId, jobKey } = input.faqDraftBinding;
      const rebind =
        jobKey === 'indexingJobId'
          ? sql`jsonb_build_object('indexingJobId', ${created.id}::text)`
          : sql`jsonb_build_object('faqImportJobId', ${created.id}::text)`;
      const bound = c.firstOrNull(
        await tx
          .update(s.knowledgeDocumentVersions)
          .set({ metadata: sql`${s.knowledgeDocumentVersions.metadata} || ${rebind}` })
          .where(
            and(
              eq(s.knowledgeDocumentVersions.id, versionId),
              sql`${s.knowledgeDocumentVersions.metadata} ->> 'publication' = 'draft'`,
              jobKey === 'indexingJobId'
                ? sql`${s.knowledgeDocumentVersions.metadata} -> 'faqImport' is null`
                : sql`${s.knowledgeDocumentVersions.metadata} -> 'faqImport' is not null`,
            ),
          )
          .returning({ id: s.knowledgeDocumentVersions.id }),
      );
      if (!bound) throw new AppError('CONFLICT', '目标 FAQ 草稿已变化，请刷新后重试');
    }
    return created;
  });

export const getJob = (db: Database, id: string) => c.getById(db, s.knowledgeJobs, id);

async function findActiveDocumentJobId(
  db: DbHandle,
  documentId: string,
  types: KnowledgeJobRow['type'][],
) {
  const row = c.firstOrNull(
    await db
      .select({ id: s.knowledgeJobs.id })
      .from(s.knowledgeJobs)
      .where(
        and(
          eq(s.knowledgeJobs.documentId, documentId),
          inArray(s.knowledgeJobs.type, types),
          inArray(s.knowledgeJobs.status, ['queued', 'running']),
        ),
      )
      .orderBy(desc(s.knowledgeJobs.createdAt), desc(s.knowledgeJobs.id))
      .limit(1),
  );
  return row?.id ?? null;
}

export const findActiveIngestJobId = (db: DbHandle, documentId: string) =>
  findActiveDocumentJobId(db, documentId, ['ingest']);
export const findActiveReprocessJobId = (db: DbHandle, documentId: string) =>
  findActiveDocumentJobId(db, documentId, ['ingest', 'reindex']);

export function listJobs(
  db: Database,
  filter: PageOptions & {
    baseId?: string;
    documentId?: string;
    status?: KnowledgeJobRow['status'];
    ids?: string[];
    access?: ResourceAccessFilter;
  } = {},
) {
  const scope = filter.access
    ? resourceScopeWhere(filter.access, s.knowledgeBases.id, s.knowledgeBases.ownerBusinessId)
    : undefined;
  const kj = s.knowledgeJobs;
  return keysetPage(db, {
    table: kj,
    cursor: filter.cursor,
    limit: pageLimit(filter),
    where: [
      c.eqIf(kj.baseId, filter.baseId),
      c.eqIf(kj.documentId, filter.documentId),
      c.eqIf(kj.status, filter.status),
      c.when(filter.ids && filter.ids.length > 0, () => inArray(kj.id, filter.ids ?? [])),
      c.when(scope, () =>
        inArray(
          kj.baseId,
          db.select({ id: s.knowledgeBases.id }).from(s.knowledgeBases).where(scope),
        ),
      ),
    ],
    load: ({ where, limit }) =>
      db
        .select({
          id: kj.id,
          type: kj.type,
          status: kj.status,
          step: kj.step,
          progress: kj.progress,
          attempts: kj.attempts,
          error: kj.error,
          result: kj.result,
          documentId: kj.documentId,
          sourceId: kj.sourceId,
          createdAt: kj.createdAt,
          startedAt: kj.startedAt,
          endedAt: kj.endedAt,
          documentTitle: s.knowledgeDocuments.title,
          sourceName: s.knowledgeSources.name,
        })
        .from(kj)
        .leftJoin(s.knowledgeDocuments, eq(kj.documentId, s.knowledgeDocuments.id))
        .leftJoin(s.knowledgeSources, eq(kj.sourceId, s.knowledgeSources.id))
        .where(where)
        .orderBy(desc(kj.createdAt), desc(kj.id))
        .limit(limit),
  });
}

function syncRefOf(job: KnowledgeJobRow) {
  const payload = job.payload;
  if (payload.type !== 'sync' || typeof payload.syncRunId !== 'string' || payload.syncRunId === '')
    throw new Error(`knowledge sync job ${job.id} has no syncRunId`);
  if (
    job.sourceId === null ||
    (payload.sourceId !== undefined && payload.sourceId !== job.sourceId)
  )
    throw new Error(`knowledge sync job ${job.id} has an invalid sourceId`);
  return { syncRunId: payload.syncRunId, sourceId: job.sourceId };
}

async function updateActiveSyncRunTx(
  tx: Transaction,
  job: KnowledgeJobRow,
  set: Partial<KnowledgeSyncRunRow> | Record<string, unknown>,
) {
  const { syncRunId, sourceId } = syncRefOf(job);
  const run = c.firstOrNull(
    await tx
      .update(s.knowledgeSyncRuns)
      .set(set)
      .where(
        and(
          eq(s.knowledgeSyncRuns.id, syncRunId),
          eq(s.knowledgeSyncRuns.sourceId, sourceId),
          inArray(s.knowledgeSyncRuns.status, ['queued', 'running']),
        ),
      )
      .returning({ id: s.knowledgeSyncRuns.id }),
  );
  if (!run) throw new Error(`sync run ${syncRunId} is not active for job ${job.id}`);
  return sourceId;
}

export const claimJob = (db: Database, id: string) =>
  db.transaction(async (tx) => {
    const startedAt = new Date();
    const row = await c.updateOne(
      tx,
      s.knowledgeJobs,
      and(eq(s.knowledgeJobs.id, id), eq(s.knowledgeJobs.status, 'queued')),
      { status: 'running', startedAt, attempts: sql`${s.knowledgeJobs.attempts} + 1` },
    );
    if (!row) return null;
    if (row.type === 'sync') {
      await updateActiveSyncRunTx(tx, row, {
        status: 'running',
        startedAt: sql`coalesce(${s.knowledgeSyncRuns.startedAt}, ${startedAt.toISOString()})`,
      });
    }
    return row;
  });

export const requeueKnowledgeJob = (
  db: Database,
  id: string,
  input: { error?: string; keepStartedAt?: boolean } = {},
) =>
  c.updateAny(
    db,
    s.knowledgeJobs,
    and(eq(s.knowledgeJobs.id, id), eq(s.knowledgeJobs.status, 'running')),
    {
      status: 'queued',
      ...(input.keepStartedAt === true ? {} : { startedAt: null }),
      step: null,
      ...c.definedPatch({ error: input.error }),
    },
  );

export function finishJob(db: Database, id: string, input: FinishJobInput) {
  const fromStatus = input.fromStatus ?? 'running';
  const syncResult = input.result;
  return db.transaction(async (tx) => {
    const endedAt = new Date();
    const row = await c.updateOne(
      tx,
      s.knowledgeJobs,
      and(eq(s.knowledgeJobs.id, id), eq(s.knowledgeJobs.status, fromStatus)),
      {
        status: input.status,
        error: input.error ?? null,
        step: input.step ?? null,
        progress: input.progress ?? 100,
        result: input.probeResult ?? null,
        endedAt,
      },
    );
    if (row?.type !== 'sync') return row;
    if (input.status === 'succeeded' && !syncResult)
      throw new Error(`sync job ${row.id} succeeded without cursorAfter`);
    const sourceId = await updateActiveSyncRunTx(tx, row, {
      status: input.status,
      endedAt,
      error: input.error ?? null,
      ...(input.status === 'succeeded' && syncResult
        ? { cursorAfter: syncResult.cursorAfter, stats: syncResult.stats }
        : {}),
    });
    await c.updateById(tx, s.knowledgeSources, sourceId, {
      lastSyncAt: endedAt,
      lastSyncStatus: input.status,
      lastError: input.error ?? null,
      updatedAt: endedAt,
      ...(input.status === 'succeeded' && syncResult ? { cursor: syncResult.cursorAfter } : {}),
    });
    return row;
  });
}
