import {
  type AsrProfile,
  embedImages,
  embedTexts,
  KnowledgeModelError,
  KnowledgeParseError,
  segmentForSearch,
} from '@agentport/core';
import type { createServiceLogger } from '@agentport/core/logger';
import { type Database, repo, schema } from '@agentport/db';
import {
  errorText,
  KNOWLEDGE_EMBEDDING_DIMENSIONS,
  knowledgeJobPayloadSchema,
  supportsKnowledgeImageVectors,
} from '@agentport/shared';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { and, eq, isNull, ne } from 'drizzle-orm';
import pLimit from 'p-limit';
import type { Config } from '../config.js';
import type { OneShotQueryFn } from '../one-shot-sdk.js';
import type { ChunkDraft, ParsedDocument } from './parsing.js';

export type { ChunkDraft };

export type KnowledgeDocumentRow = typeof schema.knowledgeDocuments.$inferSelect;
export type KnowledgeJobRow = typeof schema.knowledgeJobs.$inferSelect;
export type KnowledgeSourceRow = typeof schema.knowledgeSources.$inferSelect;
export type KnowledgeBaseRow = typeof schema.knowledgeBases.$inferSelect;

export const LIST_PAGE_SIZE = 200;
const RETRYABLE_MODEL = new Set(['timeout', 'rate_limit', 'unavailable']);
const RETRYABLE_PARSE = new Set([
  'parser_unavailable',
  'upstream_http',
  'upstream_failure',
  'aborted',
]);

export type IngestionDocument = Omit<ParsedDocument, 'blocks'> &
  Partial<Pick<ParsedDocument, 'blocks'>>;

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
    onCheckpoint(cursor: Record<string, unknown>, checkpoint: { complete: boolean }): Promise<void>;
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
  logger: ReturnType<typeof createServiceLogger>;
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
  onWikiUpdate?: (input: { baseId: string; jobIds: string[] }) => Promise<void>;
  wikiModel?: string | undefined;
  summaryModel?: string | undefined;
  onSummaryJobs?: (input: { baseId: string; jobIds: string[] }) => Promise<void>;
  trustedHosts?: readonly string[];
  allowLoopback?: boolean;
  nodeEnv?: Config['NODE_ENV'] | undefined;
  queryFn?: OneShotQueryFn<string> | undefined;
  imageQueryFn?: OneShotQueryFn<string | AsyncIterable<SDKUserMessage>>;
  anthropicBaseUrl: string | undefined;
}

export type KnowledgeJobResult = Pick<repo.knowledge.FinishJobInput, 'result' | 'probeResult'>;

export const isRetryableKnowledgeError = (err: unknown): boolean =>
  (err instanceof KnowledgeModelError && RETRYABLE_MODEL.has(err.kind)) ||
  (err instanceof KnowledgeParseError && RETRYABLE_PARSE.has(err.code));

export function describeKnowledgeError(err: unknown): string {
  const prefix =
    err instanceof KnowledgeModelError
      ? `${err.kind}: `
      : err instanceof KnowledgeParseError
        ? `parse_${err.code}: `
        : '';
  return `${prefix}${errorText(err)}`.slice(0, 500);
}

export class KnowledgeCancelled extends Error {
  constructor() {
    super('cancelled');
  }
}
export class KnowledgeProfileMismatch extends Error {}
export class SourceSnapshotStale extends Error {}

export function checkAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new KnowledgeCancelled();
}

async function delay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return void (await Bun.sleep(ms));
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      Bun.sleep(ms),
      new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

async function withModelRetry<T>(
  call: () => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await call();
    } catch (err) {
      if (attempt + 1 >= 3 || !isRetryableKnowledgeError(err)) throw err;
      await delay(1_000 * 2 ** attempt + Math.random() * 100, signal);
    }
  }
}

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
  if ((await repo.knowledge.getJob(deps.db, jobId))?.status !== 'running')
    throw new KnowledgeCancelled();
}

export const setStep = (deps: KnowledgeDeps, jobId: string, step: string, progress: number) =>
  deps.db
    .update(schema.knowledgeJobs)
    .set({ step, progress })
    .where(and(eq(schema.knowledgeJobs.id, jobId), eq(schema.knowledgeJobs.status, 'running')));

export const settleDocumentStatus = (
  deps: KnowledgeDeps,
  document: KnowledgeDocumentRow,
  status: KnowledgeDocumentRow['status'],
) =>
  deps.db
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
  const limit = pLimit(2);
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

export const hasManualEdits = async (
  deps: KnowledgeDeps,
  document: KnowledgeDocumentRow,
): Promise<boolean> =>
  document.currentVersionId
    ? (await repo.knowledge.countEditedChunks(deps.db, document.currentVersionId)) > 0
    : false;

export const filenameOf = (document: KnowledgeDocumentRow): string =>
  typeof document.metadata.originalFilename === 'string'
    ? document.metadata.originalFilename
    : document.title;

export const originOf = (document: KnowledgeDocumentRow): 'source' | 'manual' | 'faq' | 'wiki' =>
  document.contentKind === 'faq'
    ? 'faq'
    : document.contentKind === 'wiki'
      ? 'wiki'
      : document.sourceConnectionId === null
        ? 'manual'
        : 'source';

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

export type EmbeddingClient = Awaited<ReturnType<typeof embeddingClient>>;

async function loadEnabledProfile(
  deps: KnowledgeDeps,
  profileId: string,
  kind: 'embedding' | 'asr',
) {
  const profile = await repo.knowledge.getModelProfileWithSecret(deps.db, profileId);
  if (profile?.kind !== kind || !profile.enabled) return null;
  const apiKey = profile.secretsEncrypted
    ? (await deps.decrypt(profile.secretsEncrypted)).apiKey
    : undefined;
  return { profile, apiKey };
}

export async function embeddingClient(deps: KnowledgeDeps, profileId: string) {
  const loaded = await loadEnabledProfile(deps, profileId, 'embedding');
  if (!loaded) throw new Error('embedding profile 不可用');
  const { profile, apiKey } = loaded;
  const settings = {
    endpointUrl: profile.endpointUrl,
    model: profile.model,
    dimensions: KNOWLEDGE_EMBEDDING_DIMENSIONS,
    ...(apiKey ? { apiKey } : {}),
    embeddingProtocol: profile.embeddingProtocol,
    imageInputEnabled: profile.imageInputEnabled,
  };
  return {
    profileId: profile.id,
    imageVectors: supportsKnowledgeImageVectors({
      protocol: profile.embeddingProtocol,
      model: profile.model,
      supportsImageInput: profile.imageInputEnabled,
    }),
    embed: (texts: string[], signal?: AbortSignal) =>
      withModelRetry(() => embedTexts(settings, texts, signal), signal),
    embedImage: (image: { mimeType: string; dataBase64: string }, signal?: AbortSignal) =>
      withModelRetry(async () => {
        const [vector] = await embedImages(settings, [image], signal);
        if (!vector) throw new Error('图片向量返回为空');
        return vector;
      }, signal),
  };
}

export async function embedAll(
  client: EmbeddingClient,
  texts: string[],
  signal: AbortSignal,
): Promise<number[][]> {
  const batches = Array.from({ length: Math.ceil(texts.length / 32) }, (_, index) =>
    texts.slice(index * 32, (index + 1) * 32),
  );
  return (
    await runBounded(batches, signal, (batch, taskSignal) => {
      checkAborted(taskSignal);
      return client.embed(batch, taskSignal);
    })
  ).flat();
}

export async function resolveAsrProfile(
  deps: KnowledgeDeps,
  base: KnowledgeBaseRow,
): Promise<{ profile: AsrProfile; name: string } | undefined> {
  if (!base.asrProfileId) return undefined;
  const loaded = await loadEnabledProfile(deps, base.asrProfileId, 'asr');
  if (!loaded) return undefined;
  return {
    profile: {
      endpointUrl: loaded.profile.endpointUrl,
      model: loaded.profile.model,
      ...(loaded.apiKey ? { apiKey: loaded.apiKey } : {}),
    },
    name: loaded.profile.name,
  };
}
