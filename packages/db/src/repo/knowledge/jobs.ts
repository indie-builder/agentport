import { AppError } from '@agentport/core';
import {
  DOCUMENT_JOB_IN_PROGRESS_MESSAGE,
  type KnowledgeJobPayload,
  type KnowledgeSourceProbeResult,
  type ResourceAccessFilter,
} from '@agentport/shared';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../../client.js';
import { newId } from '../../id.js';
import {
  knowledgeBases,
  knowledgeDocuments,
  knowledgeDocumentVersions,
  knowledgeJobs,
  knowledgeSources,
  knowledgeSyncRuns,
} from '../../schema.js';
import { resourceScopeWhere } from '../access.js';
import { firstOrNull, getById, insertOne } from '../crud.js';
import { keysetPage } from '../pagination.js';
import { definedPatch, eqIf, when } from '../query-helpers.js';
import {
  type KnowledgeJobRow,
  type KnowledgeSyncRunRow,
  lockById,
  type PageOptions,
  pageLimit,
} from './shared.js';

export interface CreateJobInput {
  type: KnowledgeJobRow['type'];
  baseId: string | null;
  documentId: string | null;
  sourceId: string | null;
  payload: KnowledgeJobPayload;
  result?: KnowledgeSourceProbeResult | null;
}

export async function createJob(db: DbHandle, input: CreateJobInput): Promise<KnowledgeJobRow> {
  return insertOne(
    await db
      .insert(knowledgeJobs)
      .values({ id: newId('knowledgeJob'), ...input })
      .returning(),
    'knowledge job',
  );
}

export async function createDocumentRetryJob(
  db: Database,
  input: {
    baseId: string | null;
    documentId: string;
    sourceId: string | null;
    payload: KnowledgeJobPayload;
    faqDraftBinding?: { versionId: string; jobKey: 'indexingJobId' | 'faqImportJobId' } | null;
  },
): Promise<KnowledgeJobRow | null> {
  return db.transaction(async (tx) => {
    if (input.baseId !== null && !(await lockById(tx, knowledgeBases, input.baseId, 'key share'))) {
      return null;
    }
    if (!(await lockById(tx, knowledgeDocuments, input.documentId))) return null;
    if ((await findActiveReprocessJobId(tx, input.documentId)) !== null) {
      throw new AppError('CONFLICT', DOCUMENT_JOB_IN_PROGRESS_MESSAGE);
    }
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
      const bound = firstOrNull(
        await tx
          .update(knowledgeDocumentVersions)
          .set({ metadata: sql`${knowledgeDocumentVersions.metadata} || ${rebind}` })
          .where(
            and(
              eq(knowledgeDocumentVersions.id, versionId),
              sql`${knowledgeDocumentVersions.metadata} ->> 'publication' = 'draft'`,
              jobKey === 'indexingJobId'
                ? sql`${knowledgeDocumentVersions.metadata} -> 'faqImport' is null`
                : sql`${knowledgeDocumentVersions.metadata} -> 'faqImport' is not null`,
            ),
          )
          .returning({ id: knowledgeDocumentVersions.id }),
      );
      if (!bound) throw new AppError('CONFLICT', '目标 FAQ 草稿已变化，请刷新后重试');
    }
    return created;
  });
}

export function getJob(db: Database, id: string): Promise<KnowledgeJobRow | null> {
  return getById(db, knowledgeJobs, id);
}

async function findActiveDocumentJobId(
  db: DbHandle,
  documentId: string,
  types: KnowledgeJobRow['type'][],
): Promise<string | null> {
  const row = firstOrNull(
    await db
      .select({ id: knowledgeJobs.id })
      .from(knowledgeJobs)
      .where(
        and(
          eq(knowledgeJobs.documentId, documentId),
          inArray(knowledgeJobs.type, types),
          inArray(knowledgeJobs.status, ['queued', 'running']),
        ),
      )
      .orderBy(desc(knowledgeJobs.createdAt), desc(knowledgeJobs.id))
      .limit(1),
  );
  return row?.id ?? null;
}

export function findActiveIngestJobId(db: DbHandle, documentId: string): Promise<string | null> {
  return findActiveDocumentJobId(db, documentId, ['ingest']);
}

export function findActiveReprocessJobId(db: DbHandle, documentId: string): Promise<string | null> {
  return findActiveDocumentJobId(db, documentId, ['ingest', 'reindex']);
}

export interface ListJobsFilter extends PageOptions {
  baseId?: string;
  documentId?: string;
  status?: KnowledgeJobRow['status'];
  ids?: string[];
  access?: ResourceAccessFilter;
}

const jobSummaryColumns = {
  id: knowledgeJobs.id,
  type: knowledgeJobs.type,
  status: knowledgeJobs.status,
  step: knowledgeJobs.step,
  progress: knowledgeJobs.progress,
  attempts: knowledgeJobs.attempts,
  error: knowledgeJobs.error,
  result: knowledgeJobs.result,
  documentId: knowledgeJobs.documentId,
  sourceId: knowledgeJobs.sourceId,
  createdAt: knowledgeJobs.createdAt,
  startedAt: knowledgeJobs.startedAt,
  endedAt: knowledgeJobs.endedAt,
};

export async function listJobs(db: Database, filter: ListJobsFilter = {}) {
  const scope = filter.access
    ? resourceScopeWhere(filter.access, knowledgeBases.id, knowledgeBases.ownerBusinessId)
    : undefined;
  return keysetPage(db, {
    table: knowledgeJobs,
    cursor: filter.cursor,
    limit: pageLimit(filter),
    where: [
      eqIf(knowledgeJobs.baseId, filter.baseId),
      eqIf(knowledgeJobs.documentId, filter.documentId),
      eqIf(knowledgeJobs.status, filter.status),
      when(filter.ids && filter.ids.length > 0, () => inArray(knowledgeJobs.id, filter.ids ?? [])),
      when(scope, () =>
        inArray(
          knowledgeJobs.baseId,
          db.select({ id: knowledgeBases.id }).from(knowledgeBases).where(scope),
        ),
      ),
    ],
    load: ({ where, limit }) =>
      db
        .select({
          ...jobSummaryColumns,
          documentTitle: knowledgeDocuments.title,
          sourceName: knowledgeSources.name,
        })
        .from(knowledgeJobs)
        .leftJoin(knowledgeDocuments, eq(knowledgeJobs.documentId, knowledgeDocuments.id))
        .leftJoin(knowledgeSources, eq(knowledgeJobs.sourceId, knowledgeSources.id))
        .where(where)
        .orderBy(desc(knowledgeJobs.createdAt), desc(knowledgeJobs.id))
        .limit(limit),
  });
}

function syncRefOf(job: KnowledgeJobRow): { syncRunId: string; sourceId: string } {
  const payload = job.payload;
  if (
    payload.type !== 'sync' ||
    typeof payload.syncRunId !== 'string' ||
    payload.syncRunId === ''
  ) {
    throw new Error(`knowledge sync job ${job.id} has no syncRunId`);
  }
  if (
    job.sourceId === null ||
    (payload.sourceId !== undefined && payload.sourceId !== job.sourceId)
  ) {
    throw new Error(`knowledge sync job ${job.id} has an invalid sourceId`);
  }
  return { syncRunId: payload.syncRunId, sourceId: job.sourceId };
}

async function updateActiveSyncRunTx(
  tx: Transaction,
  job: KnowledgeJobRow,
  set: Partial<KnowledgeSyncRunRow> | Record<string, unknown>,
): Promise<string> {
  const { syncRunId, sourceId } = syncRefOf(job);
  const run = firstOrNull(
    await tx
      .update(knowledgeSyncRuns)
      .set(set)
      .where(
        and(
          eq(knowledgeSyncRuns.id, syncRunId),
          eq(knowledgeSyncRuns.sourceId, sourceId),
          inArray(knowledgeSyncRuns.status, ['queued', 'running']),
        ),
      )
      .returning({ id: knowledgeSyncRuns.id }),
  );
  if (!run) throw new Error(`sync run ${syncRunId} is not active for job ${job.id}`);
  return sourceId;
}

export async function claimJob(db: Database, id: string): Promise<KnowledgeJobRow | null> {
  return db.transaction(async (tx) => {
    const startedAt = new Date();
    const row = firstOrNull(
      await tx
        .update(knowledgeJobs)
        .set({
          status: 'running',
          startedAt,
          attempts: sql`${knowledgeJobs.attempts} + 1`,
        })
        .where(and(eq(knowledgeJobs.id, id), eq(knowledgeJobs.status, 'queued')))
        .returning(),
    );
    if (!row) return null;
    if (row.type === 'sync') {
      await updateActiveSyncRunTx(tx, row, {
        status: 'running',
        startedAt: sql`coalesce(${knowledgeSyncRuns.startedAt}, ${startedAt.toISOString()})`,
      });
    }
    return row;
  });
}

export async function requeueKnowledgeJob(
  db: Database,
  id: string,
  input: { error?: string; keepStartedAt?: boolean } = {},
): Promise<boolean> {
  const rows = await db
    .update(knowledgeJobs)
    .set({
      status: 'queued',
      ...(input.keepStartedAt === true ? {} : { startedAt: null }),
      step: null,
      ...definedPatch({ error: input.error }),
    })
    .where(and(eq(knowledgeJobs.id, id), eq(knowledgeJobs.status, 'running')))
    .returning({ id: knowledgeJobs.id });
  return rows.length > 0;
}

export interface SyncRunResult {
  cursorAfter: Record<string, unknown>;
  stats: KnowledgeSyncRunRow['stats'];
}

export interface FinishJobInput {
  fromStatus?: Extract<KnowledgeJobRow['status'], 'queued' | 'running'>;
  status: Extract<KnowledgeJobRow['status'], 'succeeded' | 'failed' | 'cancelled'>;
  error?: string | null;
  step?: string | null;
  progress?: number;
  result?: SyncRunResult;
  probeResult?: KnowledgeSourceProbeResult | null;
}

export async function finishJob(
  db: Database,
  id: string,
  input: FinishJobInput,
): Promise<KnowledgeJobRow | null> {
  const fromStatus = input.fromStatus ?? 'running';
  const syncResult = input.result;
  return db.transaction(async (tx) => {
    const endedAt = new Date();
    const row = firstOrNull(
      await tx
        .update(knowledgeJobs)
        .set({
          status: input.status,
          error: input.error ?? null,
          step: input.step ?? null,
          progress: input.progress ?? 100,
          result: input.probeResult ?? null,
          endedAt,
        })
        .where(and(eq(knowledgeJobs.id, id), eq(knowledgeJobs.status, fromStatus)))
        .returning(),
    );
    if (row?.type !== 'sync') return row;
    if (input.status === 'succeeded' && !syncResult) {
      throw new Error(`sync job ${row.id} succeeded without cursorAfter`);
    }
    const sourceId = await updateActiveSyncRunTx(tx, row, {
      status: input.status,
      endedAt,
      error: input.error ?? null,
      ...(input.status === 'succeeded' && syncResult
        ? { cursorAfter: syncResult.cursorAfter, stats: syncResult.stats }
        : {}),
    });
    await tx
      .update(knowledgeSources)
      .set({
        lastSyncAt: endedAt,
        lastSyncStatus: input.status,
        lastError: input.error ?? null,
        updatedAt: endedAt,
        ...(input.status === 'succeeded' && syncResult ? { cursor: syncResult.cursorAfter } : {}),
      })
      .where(eq(knowledgeSources.id, sourceId));
    return row;
  });
}
