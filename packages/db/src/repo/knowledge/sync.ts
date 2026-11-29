import { and, eq, inArray } from 'drizzle-orm';
import type { Database } from '../../client.js';
import { newId } from '../../id.js';
import {
  knowledgeJobs,
  knowledgeSources,
  knowledgeSyncItems,
  knowledgeSyncRuns,
} from '../../schema.js';
import { existsWhere, getById, insertOne } from '../crud.js';
import { lockKnowledgeSyncSource } from '../locks.js';
import { keysetQueryPage } from '../pagination.js';
import { eqIf } from '../query-helpers.js';
import {
  type KnowledgeJobRow,
  type KnowledgeSyncItemRow,
  type KnowledgeSyncRunRow,
  type Page,
  type PageOptions,
  pageLimit,
} from './shared.js';

export type CreateSyncJobResult =
  | { status: 'created'; job: KnowledgeJobRow; run: KnowledgeSyncRunRow }
  | { status: 'not_found' }
  | { status: 'not_active' }
  | { status: 'in_progress' };

export async function createSyncJob(db: Database, sourceId: string): Promise<CreateSyncJobResult> {
  return db.transaction(async (tx) => {
    await lockKnowledgeSyncSource(tx, sourceId);
    const source = await getById(tx, knowledgeSources, sourceId);
    if (!source) return { status: 'not_found' } as const;
    if (source.status !== 'active') return { status: 'not_active' } as const;
    const active = await existsWhere(
      tx,
      knowledgeJobs,
      and(
        eq(knowledgeJobs.sourceId, sourceId),
        inArray(knowledgeJobs.status, ['queued', 'running']),
      ),
    );
    if (active) return { status: 'in_progress' } as const;

    const runId = newId('knowledgeSyncRun');
    const run = insertOne(
      await tx
        .insert(knowledgeSyncRuns)
        .values({ id: runId, sourceId, status: 'queued', cursorBefore: source.cursor })
        .returning(),
      'knowledge sync run',
    );
    const job = insertOne(
      await tx
        .insert(knowledgeJobs)
        .values({
          id: newId('knowledgeJob'),
          type: 'sync',
          baseId: source.baseId,
          documentId: null,
          sourceId,
          status: 'queued',
          payload: { type: 'sync', sourceId, syncRunId: runId },
        })
        .returning(),
      'knowledge sync job',
    );
    return { status: 'created', job, run } as const;
  });
}

export function listSyncRuns(
  db: Database,
  sourceId: string,
  options: PageOptions = {},
): Promise<Page<KnowledgeSyncRunRow> | null> {
  return keysetQueryPage(db, {
    table: knowledgeSyncRuns,
    cursor: options.cursor,
    limit: pageLimit(options),
    where: [eq(knowledgeSyncRuns.sourceId, sourceId)],
  });
}

export interface RecordSyncItemInput {
  syncRunId: string;
  sourceId: string;
  rangeId: string | null;
  externalId: string;
  documentId: string | null;
  status: KnowledgeSyncItemRow['status'];
  code: string;
  message: string;
  retryable: boolean;
}

export async function recordSyncItem(
  db: Database,
  input: RecordSyncItemInput,
): Promise<KnowledgeSyncItemRow> {
  return insertOne(
    await db
      .insert(knowledgeSyncItems)
      .values({ id: newId('knowledgeSyncItem'), ...input })
      .returning(),
    'knowledge sync item',
  );
}

export interface ListSyncItemsFilter extends PageOptions {
  status?: KnowledgeSyncItemRow['status'];
}

export function listSyncItems(
  db: Database,
  syncRunId: string,
  filter: ListSyncItemsFilter = {},
): Promise<Page<KnowledgeSyncItemRow> | null> {
  return keysetQueryPage(db, {
    table: knowledgeSyncItems,
    cursor: filter.cursor,
    limit: pageLimit(filter),
    where: [
      eq(knowledgeSyncItems.syncRunId, syncRunId),
      eqIf(knowledgeSyncItems.status, filter.status),
    ],
  });
}
