import type { KnowledgeFaq, KnowledgeLocator, KnowledgeSourceProbeResult } from '@agentport/shared';
import {
  KNOWLEDGE_EMBEDDING_DIMENSIONS,
  knowledgeChunkIndexRoleSchema,
  knowledgeChunkKindSchema,
  knowledgeContentKindSchema,
  knowledgeDisabledReasonSchema,
  knowledgeDocumentStatusSchema,
  knowledgeDocumentSummaryStatusSchema,
  knowledgeJobStatusSchema,
  knowledgeJobTypeSchema,
  knowledgeParseStatusSchema,
  knowledgeSourceConfigTypeSchema,
  knowledgeSourceRangeKindSchema,
  knowledgeSourceStatusSchema,
  knowledgeSourceTypeSchema,
  knowledgeSyncItemStatusSchema,
  knowledgeVersionOriginSchema,
  knowledgeWikiGeneratedBySchema,
  knowledgeWikiPageStatusSchema,
} from '@agentport/shared';
import { isNotNull, sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  vector,
} from 'drizzle-orm/pg-core';

import {
  createdAtCol,
  enumCol,
  fk,
  fkNull,
  idPk,
  inCheck,
  jsonArr,
  jsonObj,
  nullInCheck,
  timestamps,
  ts,
} from './helpers.js';
import { knowledgeBases, knowledgeFolders, knowledgeModelProfiles, knowledgeTags } from './knowledge-bases.js';

const tsvector = customType<{ data: string }>({
  dataType: () => 'tsvector',
  fromDriver: (value) => value as string,
});

export const knowledgeDocuments = pgTable(
  'knowledge_documents',
  {
    id: idPk(),
    baseId: fk('base_id', () => knowledgeBases.id),
    folderId: fkNull('folder_id', () => knowledgeFolders.id),
    title: text('title').notNull(),
    sourceType: enumCol('source_type', knowledgeSourceTypeSchema.options).notNull(),
    contentKind: enumCol('content_kind', knowledgeContentKindSchema.options).notNull().default('document'),
    sourceId: text('source_id'),
    sourceConnectionId: text('source_connection_id'),
    sourceUrl: text('source_url'),
    sourcePath: text('source_path'),
    mimeType: text('mime_type').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull().default(0),
    status: enumCol('status', knowledgeDocumentStatusSchema.options).notNull().default('pending'),
    disabledReason: enumCol('disabled_reason', knowledgeDisabledReasonSchema.options),
    currentVersionId: text('current_version_id'),
    summary: text('summary'),
    summaryStatus: enumCol('summary_status', knowledgeDocumentSummaryStatusSchema.options).notNull().default('none'),
    summaryVersionId: text('summary_version_id'),
    summaryGeneratedAt: ts('summary_generated_at'),
    summaryError: text('summary_error'),
    contentHash: text('content_hash'),
    metadata: jsonObj('metadata'),
    lastSyncedAt: ts('last_synced_at'),
    ...timestamps(),
  },
  (t) => [
    index('knowledge_documents_base_status_idx').on(t.baseId, t.status, t.updatedAt.desc()),
    index('knowledge_documents_base_folder_idx').on(t.baseId, t.folderId),
    index('knowledge_documents_base_kind_updated_idx').on(t.baseId, t.contentKind, t.updatedAt),
    index('knowledge_documents_source_connection_idx').on(t.sourceConnectionId),
    uniqueIndex('knowledge_documents_source_idx').on(t.baseId, t.sourceType, t.sourceId).where(isNotNull(t.sourceId)),
    inCheck('knowledge_documents_source_type_check', t.sourceType, knowledgeSourceTypeSchema.options),
    inCheck('knowledge_documents_status_check', t.status, knowledgeDocumentStatusSchema.options),
    inCheck('knowledge_documents_content_kind_check', t.contentKind, knowledgeContentKindSchema.options),
    nullInCheck('knowledge_documents_disabled_reason_check', t.disabledReason, knowledgeDisabledReasonSchema.options),
    check(
      'knowledge_documents_disabled_status_check',
      sql`(${t.status} = 'disabled') = (${t.disabledReason} is not null)`,
    ),
    inCheck('knowledge_documents_summary_status_check', t.summaryStatus, knowledgeDocumentSummaryStatusSchema.options),
  ],
);

export const knowledgeDocumentVersions = pgTable(
  'knowledge_document_versions',
  {
    id: idPk(),
    documentId: fk('document_id', () => knowledgeDocuments.id),
    version: integer('version').notNull(),
    blobSha256: text('blob_sha256').notNull(),
    markdownSha256: text('markdown_sha256').notNull(),
    originalFilename: text('original_filename').notNull(),
    mimeType: text('mime_type').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull().default(0),
    sourceRevision: text('source_revision'),
    origin: enumCol('origin', knowledgeVersionOriginSchema.options).notNull().default('source'),
    parentVersionId: fkNull('parent_version_id', (): AnyPgColumn => knowledgeDocumentVersions.id),
    metadata: jsonObj('metadata'),
    faq: jsonb('faq').$type<KnowledgeFaq>(),
    parseStatus: enumCol('parse_status', knowledgeParseStatusSchema.options).notNull(),
    pageMap: jsonArr<{ page: number; startOffset: number; endOffset: number }>('page_map'),
    images: jsonArr<{
      name: string;
      sha256: string;
      mimeType: string;
      page: number;
      warnings: string[];
    }>('images'),
    embeddingProfileId: fk('embedding_profile_id', () => knowledgeModelProfiles.id, 'restrict'),
    ...createdAtCol(),
  },
  (t) => [
    uniqueIndex('knowledge_document_versions_document_version_idx').on(t.documentId, t.version),
    index('knowledge_document_versions_blob_idx').on(t.blobSha256),
    index('knowledge_document_versions_parent_idx').on(t.parentVersionId),
    inCheck('knowledge_document_versions_parse_status_check', t.parseStatus, knowledgeParseStatusSchema.options),
    inCheck('knowledge_document_versions_origin_check', t.origin, knowledgeVersionOriginSchema.options),
  ],
);

export const knowledgeChunks = pgTable(
  'knowledge_chunks',
  {
    id: idPk(),
    baseId: fk('base_id', () => knowledgeBases.id),
    documentId: fk('document_id', () => knowledgeDocuments.id),
    versionId: fk('version_id', () => knowledgeDocumentVersions.id),
    folderId: fkNull('folder_id', () => knowledgeFolders.id),
    ordinal: integer('ordinal').notNull(),
    parentOrdinal: integer('parent_ordinal'),
    indexRole: enumCol('index_role', knowledgeChunkIndexRoleSchema.options).notNull().default('leaf'),
    kind: enumCol('kind', knowledgeChunkKindSchema.options).notNull().default('text'),
    heading: text('heading'),
    content: text('content').notNull().default(''),
    searchText: text('search_text').notNull().default(''),
    searchVector: tsvector('search_vector').generatedAlwaysAs(sql`to_tsvector('simple', search_text)`),
    embedding: vector('embedding', { dimensions: KNOWLEDGE_EMBEDDING_DIMENSIONS }),
    enabled: boolean('enabled').notNull().default(true),
    editedByUser: boolean('edited_by_user').notNull().default(false),
    pageFrom: integer('page_from'),
    pageTo: integer('page_to'),
    locator: jsonb('locator').$type<KnowledgeLocator>(),
    tokenCount: integer('token_count').notNull().default(0),
    metadata: jsonObj('metadata'),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('knowledge_chunks_version_ordinal_idx').on(t.versionId, t.ordinal),
    index('knowledge_chunks_search_idx').using('gin', t.searchVector),
    index('knowledge_chunks_base_document_idx').on(t.baseId, t.documentId),
    index('knowledge_chunks_parent_lookup_idx')
      .on(t.versionId, t.parentOrdinal, t.ordinal, t.id)
      .where(sql`${t.parentOrdinal} is not null`),
    index('knowledge_chunks_embedding_idx')
      .using('hnsw', t.embedding.op('vector_cosine_ops'))
      .where(sql`${t.enabled} and ${t.embedding} is not null`),
    inCheck('knowledge_chunks_kind_check', t.kind, knowledgeChunkKindSchema.options),
    inCheck('knowledge_chunks_index_role_check', t.indexRole, knowledgeChunkIndexRoleSchema.options),
  ],
);

export const knowledgeDocumentTags = pgTable(
  'knowledge_document_tags',
  {
    documentId: fk('document_id', () => knowledgeDocuments.id),
    tagId: fk('tag_id', () => knowledgeTags.id),
    origin: text('origin', { enum: ['manual', 'auto'] })
      .notNull()
      .default('manual'),
  },
  (t) => [
    uniqueIndex('knowledge_document_tags_pk').on(t.documentId, t.tagId),
    index('knowledge_document_tags_tag_idx').on(t.tagId),
    check('knowledge_document_tags_origin_check', sql`${t.origin} in ('manual', 'auto')`),
  ],
);

export const knowledgeSources = pgTable(
  'knowledge_sources',
  {
    id: idPk(),
    baseId: fk('base_id', () => knowledgeBases.id),
    type: enumCol('type', knowledgeSourceConfigTypeSchema.options).notNull(),
    name: text('name').notNull(),
    config: jsonObj('config'),
    secretsEncrypted: text('secrets_encrypted'),
    status: enumCol('status', knowledgeSourceStatusSchema.options).notNull().default('active'),
    syncCron: text('sync_cron'),
    cursor: jsonObj('cursor'),
    lastSyncAt: ts('last_sync_at'),
    lastSyncStatus: text('last_sync_status'),
    lastError: text('last_error'),
    ...timestamps(),
  },
  (t) => [
    index('knowledge_sources_base_idx').on(t.baseId),
    inCheck('knowledge_sources_type_check', t.type, knowledgeSourceConfigTypeSchema.options),
    inCheck('knowledge_sources_status_check', t.status, knowledgeSourceStatusSchema.options),
  ],
);

export const knowledgeSourceRanges = pgTable(
  'knowledge_source_ranges',
  {
    id: idPk(),
    sourceId: fk('source_id', () => knowledgeSources.id),
    kind: enumCol('kind', knowledgeSourceRangeKindSchema.options).notNull(),
    externalId: text('external_id').notNull(),
    ref: text('ref'),
    paths: jsonArr('paths'),
    enabled: boolean('enabled').notNull().default(true),
  },
  (t) => [
    uniqueIndex('knowledge_source_ranges_scope_idx').on(t.sourceId, t.kind, t.externalId, sql`coalesce(${t.ref}, '')`),
    inCheck('knowledge_source_ranges_kind_check', t.kind, knowledgeSourceRangeKindSchema.options),
  ],
);

export const knowledgeDocumentSourceRanges = pgTable(
  'knowledge_document_source_ranges',
  {
    documentId: fk('document_id', () => knowledgeDocuments.id),
    rangeId: fk('range_id', () => knowledgeSourceRanges.id),
  },
  (t) => [
    primaryKey({ name: 'knowledge_document_source_ranges_pk', columns: [t.documentId, t.rangeId] }),
    index('knowledge_document_source_ranges_range_idx').on(t.rangeId),
  ],
);

export const knowledgeSyncRuns = pgTable(
  'knowledge_sync_runs',
  {
    id: idPk(),
    sourceId: fk('source_id', () => knowledgeSources.id),
    status: enumCol('status', knowledgeJobStatusSchema.options).notNull().default('queued'),
    startedAt: ts('started_at'),
    endedAt: ts('ended_at'),
    cursorBefore: jsonb('cursor_before').$type<Record<string, unknown>>(),
    cursorAfter: jsonb('cursor_after').$type<Record<string, unknown>>(),
    stats: jsonb('stats')
      .$type<{
        listed: number;
        created: number;
        updated: number;
        disabled: number;
        failed: number;
      }>()
      .notNull()
      .default({ listed: 0, created: 0, updated: 0, disabled: 0, failed: 0 }),
    error: text('error'),
    ...createdAtCol(),
  },
  (t) => [
    index('knowledge_sync_runs_source_idx').on(t.sourceId, t.createdAt.desc()),
    inCheck('knowledge_sync_runs_status_check', t.status, knowledgeJobStatusSchema.options),
  ],
);

export const knowledgeSyncItems = pgTable(
  'knowledge_sync_items',
  {
    id: idPk(),
    syncRunId: fk('sync_run_id', () => knowledgeSyncRuns.id),
    sourceId: fk('source_id', () => knowledgeSources.id),
    rangeId: fkNull('range_id', () => knowledgeSourceRanges.id),
    externalId: text('external_id').notNull(),
    documentId: fkNull('document_id', () => knowledgeDocuments.id),
    status: enumCol('status', knowledgeSyncItemStatusSchema.options).notNull(),
    code: text('code').notNull(),
    message: text('message').notNull().default(''),
    retryable: boolean('retryable').notNull().default(false),
    ...createdAtCol(),
  },
  (t) => [
    index('knowledge_sync_items_run_idx').on(t.syncRunId, t.createdAt),
    index('knowledge_sync_items_source_idx').on(t.sourceId, t.createdAt),
    inCheck('knowledge_sync_items_status_check', t.status, knowledgeSyncItemStatusSchema.options),
    check('knowledge_sync_items_message_check', sql`char_length(${t.message}) <= 500`),
  ],
);

export const knowledgeJobs = pgTable(
  'knowledge_jobs',
  {
    id: idPk(),
    type: enumCol('type', knowledgeJobTypeSchema.options).notNull(),
    baseId: fkNull('base_id', () => knowledgeBases.id, 'cascade'),
    documentId: fkNull('document_id', () => knowledgeDocuments.id, 'cascade'),
    sourceId: fkNull('source_id', () => knowledgeSources.id, 'cascade'),
    status: enumCol('status', knowledgeJobStatusSchema.options).notNull().default('queued'),
    step: text('step'),
    progress: integer('progress').notNull().default(0),
    attempts: integer('attempts').notNull().default(0),
    error: text('error'),
    result: jsonb('result').$type<KnowledgeSourceProbeResult>(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    ...createdAtCol(),
    startedAt: ts('started_at'),
    endedAt: ts('ended_at'),
  },
  (t) => [
    index('knowledge_jobs_status_created_idx').on(t.status, t.createdAt),
    index('knowledge_jobs_base_created_idx').on(t.baseId, t.createdAt.desc()),
    index('knowledge_jobs_document_idx').on(t.documentId),
    inCheck('knowledge_jobs_type_check', t.type, knowledgeJobTypeSchema.options),
    inCheck('knowledge_jobs_status_check', t.status, knowledgeJobStatusSchema.options),
  ],
);

export const knowledgeWikiPages = pgTable(
  'knowledge_wiki_pages',
  {
    id: idPk(),
    baseId: fk('base_id', () => knowledgeBases.id),
    slug: text('slug').notNull(),
    title: text('title').notNull(),
    parentId: fkNull('parent_id', (): AnyPgColumn => knowledgeWikiPages.id),
    position: integer('position').notNull().default(0),
    status: enumCol('status', knowledgeWikiPageStatusSchema.options).notNull().default('draft'),
    currentVersionId: text('current_version_id'),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('knowledge_wiki_pages_base_slug_idx').on(t.baseId, t.slug),
    index('knowledge_wiki_pages_base_parent_idx').on(t.baseId, t.parentId, t.position),
    inCheck('knowledge_wiki_pages_status_check', t.status, knowledgeWikiPageStatusSchema.options),
  ],
);

export const knowledgeWikiVersions = pgTable(
  'knowledge_wiki_versions',
  {
    id: idPk(),
    pageId: fk('page_id', () => knowledgeWikiPages.id),
    version: integer('version').notNull(),
    markdown: text('markdown').notNull(),
    sourceChunkIds: jsonArr('source_chunk_ids'),
    model: text('model').notNull(),
    generatedBy: enumCol('generated_by', knowledgeWikiGeneratedBySchema.options).notNull(),
    ...createdAtCol(),
  },
  (t) => [
    uniqueIndex('knowledge_wiki_versions_page_version_idx').on(t.pageId, t.version),
    inCheck('knowledge_wiki_versions_generated_by_check', t.generatedBy, knowledgeWikiGeneratedBySchema.options),
  ],
);

export const knowledgeWikiSources = pgTable(
  'knowledge_wiki_sources',
  {
    pageId: fk('page_id', () => knowledgeWikiPages.id),
    documentId: fkNull('document_id', () => knowledgeDocuments.id),
    versionId: fkNull('version_id', () => knowledgeDocumentVersions.id),
    chunkId: fkNull('chunk_id', () => knowledgeChunks.id),
    stale: boolean('stale').notNull().default(false),
  },
  (t) => [
    uniqueIndex('knowledge_wiki_sources_page_chunk_idx').on(t.pageId, t.chunkId),
    index('knowledge_wiki_sources_document_idx').on(t.documentId),
  ],
);
