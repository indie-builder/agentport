import { type AsrProfile, segmentForSearch } from '@agentport/core';
import type { createServiceLogger } from '@agentport/core/logger';
import { type Database, repo, schema } from '@agentport/db';
import type { KnowledgeLocator } from '@agentport/shared';
import { knowledgeJobPayloadSchema } from '@agentport/shared';
import { and, eq, isNull, ne } from 'drizzle-orm';
import pLimit from 'p-limit';
import type { Config } from '../../config.js';
import type { ImageQueryFn } from '../image-processing.js';
import type { ParsedDocument } from '../parsing.js';
import type { SdkQueryFn } from '../sdk-helpers.js';
import { checkAborted, KnowledgeCancelled } from './errors.js';

type Logger = ReturnType<typeof createServiceLogger>;

export type KnowledgeDocumentRow = typeof schema.knowledgeDocuments.$inferSelect;
export type KnowledgeJobRow = typeof schema.knowledgeJobs.$inferSelect;
export type KnowledgeSourceRow = typeof schema.knowledgeSources.$inferSelect;
export type KnowledgeBaseRow = typeof schema.knowledgeBases.$inferSelect;

export const LIST_PAGE_SIZE = 200;
const MODEL_CONCURRENCY = 2;

interface WikiUpdateInput {
  baseId: string;
  jobIds: string[];
}

export type IngestionDocument = Omit<ParsedDocument, 'blocks'> &
  Partial<Pick<ParsedDocument, 'blocks'>>;

export interface ChunkDraft {
  kind: 'text' | 'table' | 'image';
  heading: string | null;
  content: string;
  pageFrom: number | null;
  pageTo: number | null;
  parentOrdinal?: number | null;
  indexRole?: 'leaf' | 'parent';
  locator?: KnowledgeLocator | null;
  metadata?: Record<string, unknown>;
  searchText?: string;
  embedding?: number[] | null;
}

export interface SourceItem {
  sourceId: string;
  sourceUrl: string | null;
  sourcePath: string | null;
  title: string;
  mimeType: string;
  revision: string;
  content: Buffer | { markdown: string };
  deleted?: boolean;
  completeness?: 'full' | 'summary';
  rangeId?: string;
  failure?: { code: string; message: string; retryable: boolean };
}

export interface SourceCheckpoint {
  complete: boolean;
}

export interface ConnectorNetwork {
  trustedHosts?: readonly string[];
  allowLoopback?: boolean;
  nodeEnv?: Config['NODE_ENV'];
}

export interface KnowledgeConnector {
  sync(input: {
    connectionId: string;
    config: Record<string, unknown>;
    secrets: Record<string, string>;
    ranges: Array<{
      id?: string;
      kind: string;
      externalId: string;
      ref: string | null;
      paths: string[];
    }>;
    cursor: Record<string, unknown>;
    signal: AbortSignal;
    network?: ConnectorNetwork;
    onCheckpoint(cursor: Record<string, unknown>, checkpoint: SourceCheckpoint): Promise<void>;
  }): AsyncIterable<SourceItem>;
  probe?(input: {
    config: Record<string, unknown>;
    secrets: Record<string, string>;
    range: { kind: string; externalId: string; ref: string | null; paths: string[] };
    signal: AbortSignal;
    network?: ConnectorNetwork;
  }): Promise<void>;
}

export interface KnowledgeDeps {
  db: Database;
  logger: Logger;
  knowledgeDir: string;
  parse: (input: {
    filename: string;
    mimeType: string;
    data: Buffer;
    signal?: AbortSignal;
    asr?: AsrProfile;
    asrProfileName?: string;
  }) => Promise<IngestionDocument>;
  chunkMarkdown: (
    markdown: string,
    pageMap: IngestionDocument['pageMap'],
    options: { chunkTokens: number; overlap: number },
    blocks?: IngestionDocument['blocks'],
  ) => ChunkDraft[];
  connectors: Partial<Record<KnowledgeSourceRow['type'], KnowledgeConnector>>;
  decrypt: (payload: string) => Record<string, string> | Promise<Record<string, string>>;
  onWikiUpdate?: (input: WikiUpdateInput) => Promise<void>;
  wikiModel?: string | undefined;
  summaryModel?: string | undefined;
  onSummaryJobs?: (input: { baseId: string; jobIds: string[] }) => Promise<void>;
  trustedHosts?: readonly string[];
  allowLoopback?: boolean;
  nodeEnv?: Config['NODE_ENV'] | undefined;
  queryFn?: SdkQueryFn | undefined;
  imageQueryFn?: ImageQueryFn;
  anthropicBaseUrl: string | undefined;
}

export interface SyncRunResult {
  cursorAfter: Record<string, unknown>;
  stats: { listed: number; created: number; updated: number; disabled: number; failed: number };
}

export type KnowledgeJobResult = Pick<repo.knowledge.FinishJobInput, 'result' | 'probeResult'>;

export function requirePayload(job: KnowledgeJobRow) {
  const parsed = knowledgeJobPayloadSchema.safeParse(job.payload);
  if (!parsed.success) throw new Error(`job payload 不合法: ${parsed.error.message}`);
  return parsed.data;
}

export async function ensureJobRunning(
  deps: KnowledgeDeps,
  jobId: string,
  signal: AbortSignal,
): Promise<void> {
  checkAborted(signal);
  const job = await repo.knowledge.getJob(deps.db, jobId);
  if (job?.status !== 'running') throw new KnowledgeCancelled();
}

export async function setStep(
  deps: KnowledgeDeps,
  jobId: string,
  step: string,
  progress: number,
): Promise<void> {
  await deps.db
    .update(schema.knowledgeJobs)
    .set({ step, progress })
    .where(and(eq(schema.knowledgeJobs.id, jobId), eq(schema.knowledgeJobs.status, 'running')));
}

export async function settleDocumentStatus(
  deps: KnowledgeDeps,
  document: KnowledgeDocumentRow,
  status: KnowledgeDocumentRow['status'],
): Promise<void> {
  await deps.db
    .update(schema.knowledgeDocuments)
    .set({ status, updatedAt: new Date() })
    .where(
      and(
        eq(schema.knowledgeDocuments.id, document.id),
        document.currentVersionId === null
          ? isNull(schema.knowledgeDocuments.currentVersionId)
          : eq(schema.knowledgeDocuments.currentVersionId, document.currentVersionId),
        ne(schema.knowledgeDocuments.status, 'disabled'),
        isNull(schema.knowledgeDocuments.disabledReason),
      ),
    );
}

export async function listAllPages<T>(
  fetchPage: (cursor: string | null) => Promise<{ items: T[]; nextCursor: string | null } | null>,
): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | null = null;
  do {
    const page = await fetchPage(cursor);
    if (page === null) throw new Error('知识库分页游标已失效');
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return items;
}

export async function runBounded<T, R>(
  items: readonly T[],
  signal: AbortSignal,
  task: (item: T, taskSignal: AbortSignal) => Promise<R>,
): Promise<R[]> {
  const limit = pLimit(MODEL_CONCURRENCY);
  const controller = new AbortController();
  const taskSignal = AbortSignal.any([signal, controller.signal]);
  let failed = false;
  let firstError: unknown;
  const settled = await Promise.allSettled(
    items.map((item) =>
      limit(async () => {
        if (failed) throw firstError;
        try {
          return await task(item, taskSignal);
        } catch (err) {
          if (!failed) {
            failed = true;
            firstError = err;
            controller.abort();
          }
          throw err;
        }
      }),
    ),
  );
  if (failed) throw firstError;
  return settled.map((result) => (result as PromiseFulfilledResult<R>).value);
}

export async function hasManualEdits(
  deps: KnowledgeDeps,
  document: KnowledgeDocumentRow,
): Promise<boolean> {
  if (!document.currentVersionId) return false;
  return (await repo.knowledge.countEditedChunks(deps.db, document.currentVersionId)) > 0;
}

export function filenameOf(document: KnowledgeDocumentRow): string {
  const stored = document.metadata.originalFilename;
  return typeof stored === 'string' ? stored : document.title;
}

export function originOf(document: KnowledgeDocumentRow): 'source' | 'manual' | 'faq' | 'wiki' {
  if (document.contentKind === 'faq') return 'faq';
  if (document.contentKind === 'wiki') return 'wiki';
  return document.sourceConnectionId === null ? 'manual' : 'source';
}

export function toNewChunks(
  drafts: ChunkDraft[],
  embeddings?: Array<number[] | null>,
): repo.knowledge.NewChunk[] {
  return drafts.map((draft, ordinal) => ({
    ordinal,
    parentOrdinal: draft.parentOrdinal ?? null,
    indexRole: draft.indexRole ?? 'leaf',
    kind: draft.kind,
    heading: draft.heading,
    content: draft.content,
    searchText: draft.searchText ?? segmentForSearch(draft.content),
    embedding: embeddings ? (embeddings[ordinal] ?? null) : (draft.embedding ?? null),
    pageFrom: draft.pageFrom,
    pageTo: draft.pageTo,
    locator: draft.locator ?? null,
    tokenCount: Math.ceil(draft.content.length / 2),
    ...(draft.metadata ? { metadata: draft.metadata } : {}),
  }));
}
