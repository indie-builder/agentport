import * as S from '@agentport/shared';
import { isNotNull, sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  check,
  customType,
  halfvec,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
} from 'drizzle-orm/pg-core';

import * as H from './helpers.js';
import { knowledgeBases, knowledgeFolders, knowledgeModelProfiles, knowledgeTags } from './knowledge-bases.js';

const { bigIntDef, boolDef, createdAtCol, enumCol, enumDef, enumReq, fk, fkNull, idPk, idx, inCheck, intDef, intDefs } =
  H;
const {
  intReq,
  jsonArr,
  jsonCol,
  jsonObj,
  jsonReq,
  nInts,
  nn,
  nTxts,
  nullInCheck,
  timestamps,
  ts,
  tsCols,
  txt,
  txtDef,
} = H;
const { txtDefs, txts, uidx } = H;

const TAG_ORIGINS = ['manual', 'auto'] as const;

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
    ...txts('title mimeType'),
    sourceType: enumReq('source_type', S.knowledgeSourceTypeSchema),
    contentKind: enumDef('content_kind', S.knowledgeContentKindSchema, 'document'),
    ...nTxts(
      'sourceId sourceConnectionId sourceUrl sourcePath currentVersionId summary summaryVersionId summaryError contentHash',
    ),
    sizeBytes: bigIntDef('size_bytes'),
    status: enumDef('status', S.knowledgeDocumentStatusSchema, 'pending'),
    disabledReason: enumCol('disabled_reason', S.knowledgeDisabledReasonSchema),
    summaryStatus: enumDef('summary_status', S.knowledgeDocumentSummaryStatusSchema, 'none'),
    ...tsCols('summaryGeneratedAt lastSyncedAt'),
    metadata: jsonObj('metadata'),
    customMetadata: jsonObj<Record<string, string>>('custom_metadata'),
    ...timestamps(),
  },
  (t) => [
    idx('knowledge_documents_base_status_idx', [t.baseId, t.status, t.updatedAt.desc()]),
    idx('knowledge_documents_base_created_idx', [t.baseId, t.createdAt.desc().nullsFirst(), t.id.desc().nullsFirst()]),
    idx('knowledge_documents_base_folder_idx', [t.baseId, t.folderId]),
    idx('knowledge_documents_base_kind_updated_idx', [t.baseId, t.contentKind, t.updatedAt]),
    idx('knowledge_documents_source_connection_idx', t.sourceConnectionId),
    index('knowledge_documents_custom_metadata_idx').using('gin', t.customMetadata),
    uidx('knowledge_documents_source_idx', [t.baseId, t.sourceType, t.sourceId], isNotNull(t.sourceId)),
    uidx(
      'knowledge_documents_wiki_page_idx',
      [t.baseId, sql`(${t.metadata} ->> 'wikiPageId')`],
      sql`${t.contentKind} = 'wiki' and ${t.metadata} ->> 'wikiPageId' is not null`,
    ),
    inCheck('knowledge_documents_source_type_check', t.sourceType, S.knowledgeSourceTypeSchema),
    inCheck('knowledge_documents_status_check', t.status, S.knowledgeDocumentStatusSchema),
    inCheck('knowledge_documents_content_kind_check', t.contentKind, S.knowledgeContentKindSchema),
    nullInCheck('knowledge_documents_disabled_reason_check', t.disabledReason, S.knowledgeDisabledReasonSchema),
    check(
      'knowledge_documents_disabled_status_check',
      sql`(${t.status} = 'disabled') = (${t.disabledReason} is not null)`,
    ),
    inCheck('knowledge_documents_summary_status_check', t.summaryStatus, S.knowledgeDocumentSummaryStatusSchema),
  ],
);

export const knowledgeDocumentVersions = pgTable(
  'knowledge_document_versions',
  {
    id: idPk(),
    documentId: fk('document_id', () => knowledgeDocuments.id),
    version: intReq('version'),
    ...txts('blobSha256 markdownSha256 originalFilename mimeType'),
    sizeBytes: bigIntDef('size_bytes'),
    sourceRevision: text('source_revision'),
    origin: enumDef('origin', S.knowledgeVersionOriginSchema, 'source'),
    parentVersionId: fkNull('parent_version_id', (): AnyPgColumn => knowledgeDocumentVersions.id),
    metadata: jsonObj('metadata'),
    faq: jsonCol<S.KnowledgeFaq>('faq'),
    parseStatus: enumReq('parse_status', S.knowledgeParseStatusSchema),
    pageMap: jsonArr<{ page: number; startOffset: number; endOffset: number }>('page_map'),
    images: jsonArr<{ name: string; sha256: string; mimeType: string; page: number; warnings: string[] }>('images'),
    embeddingProfileId: fk('embedding_profile_id', () => knowledgeModelProfiles.id, 'restrict'),
    ...createdAtCol(),
  },
  (t) => [
    uidx('knowledge_document_versions_document_version_idx', [t.documentId, t.version]),
    idx('knowledge_document_versions_blob_idx', t.blobSha256),
    idx('knowledge_document_versions_parent_idx', t.parentVersionId),
    inCheck('knowledge_document_versions_parse_status_check', t.parseStatus, S.knowledgeParseStatusSchema),
    inCheck('knowledge_document_versions_origin_check', t.origin, S.knowledgeVersionOriginSchema),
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
    ordinal: intReq('ordinal'),
    ...nInts('parentOrdinal pageFrom pageTo'),
    indexRole: enumDef('index_role', S.knowledgeChunkIndexRoleSchema, 'leaf'),
    kind: enumDef('kind', S.knowledgeChunkKindSchema, 'text'),
    heading: text('heading'),
    ...txtDefs('content searchText'),
    searchVector: tsvector('search_vector').generatedAlwaysAs(sql`to_tsvector('simple', search_text)`),
    embedding: halfvec('embedding', { dimensions: S.KNOWLEDGE_EMBEDDING_DIMENSIONS }),
    enabled: boolDef('enabled', true),
    isCurrentVersion: boolDef('is_current_version', true),
    editedByUser: boolDef('edited_by_user'),
    locator: jsonCol<S.KnowledgeLocator>('locator'),
    tokenCount: intDef('token_count'),
    metadata: jsonObj('metadata'),
    generatedQuestions: jsonArr('generated_questions'),
    ...timestamps(),
  },
  (t) => [
    uidx('knowledge_chunks_version_ordinal_idx', [t.versionId, t.ordinal]),
    index('knowledge_chunks_search_idx')
      .using('gin', t.searchVector)
      .where(sql`${t.enabled} and ${t.indexRole} = 'leaf'`),
    idx('knowledge_chunks_base_document_idx', [t.baseId, t.documentId]),
    idx(
      'knowledge_chunks_base_version_leaf_idx',
      [t.baseId, t.versionId, t.documentId],
      sql`${t.enabled} and ${t.indexRole} = 'leaf'`,
    ),
    idx('knowledge_chunks_parent_lookup_idx', [t.versionId, t.parentOrdinal, t.ordinal, t.id], nn(t.parentOrdinal)),
    index('knowledge_chunks_embedding_idx')
      .using(
        'hnsw',
        sql`(binary_quantize(${t.embedding})::bit(${sql.raw(String(S.KNOWLEDGE_EMBEDDING_DIMENSIONS))})) bit_hamming_ops`,
      )
      .where(sql`${t.enabled} and ${t.isCurrentVersion} and ${t.embedding} is not null`),
    inCheck('knowledge_chunks_kind_check', t.kind, S.knowledgeChunkKindSchema),
    inCheck('knowledge_chunks_index_role_check', t.indexRole, S.knowledgeChunkIndexRoleSchema),
  ],
);

export const knowledgeDocumentTags = pgTable(
  'knowledge_document_tags',
  {
    documentId: fk('document_id', () => knowledgeDocuments.id),
    tagId: fk('tag_id', () => knowledgeTags.id),
    origin: enumDef('origin', TAG_ORIGINS, 'manual'),
  },
  (t) => [
    uidx('knowledge_document_tags_pk', [t.documentId, t.tagId]),
    idx('knowledge_document_tags_tag_idx', t.tagId),
    inCheck('knowledge_document_tags_origin_check', t.origin, TAG_ORIGINS),
  ],
);

export const knowledgeSources = pgTable(
  'knowledge_sources',
  {
    id: idPk(),
    baseId: fk('base_id', () => knowledgeBases.id),
    type: enumReq('type', S.knowledgeSourceConfigTypeSchema),
    name: txt('name'),
    config: jsonObj('config'),
    ...nTxts('secretsEncrypted syncCron lastSyncStatus lastError'),
    status: enumDef('status', S.knowledgeSourceStatusSchema, 'active'),
    cursor: jsonObj('cursor'),
    lastSyncAt: ts('last_sync_at'),
    ...timestamps(),
  },
  (t) => [
    idx('knowledge_sources_base_idx', t.baseId),
    inCheck('knowledge_sources_type_check', t.type, S.knowledgeSourceConfigTypeSchema),
    inCheck('knowledge_sources_status_check', t.status, S.knowledgeSourceStatusSchema),
  ],
);

export const knowledgeSourceRanges = pgTable(
  'knowledge_source_ranges',
  {
    id: idPk(),
    sourceId: fk('source_id', () => knowledgeSources.id),
    kind: enumReq('kind', S.knowledgeSourceRangeKindSchema),
    externalId: txt('external_id'),
    ref: text('ref'),
    paths: jsonArr('paths'),
    enabled: boolDef('enabled', true),
  },
  (t) => [
    uidx('knowledge_source_ranges_scope_idx', [t.sourceId, t.kind, t.externalId, sql`coalesce(${t.ref}, '')`]),
    inCheck('knowledge_source_ranges_kind_check', t.kind, S.knowledgeSourceRangeKindSchema),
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
    idx('knowledge_document_source_ranges_range_idx', t.rangeId),
  ],
);

export const knowledgeSyncRuns = pgTable(
  'knowledge_sync_runs',
  {
    id: idPk(),
    sourceId: fk('source_id', () => knowledgeSources.id),
    status: enumDef('status', S.knowledgeJobStatusSchema, 'queued'),
    ...tsCols('startedAt endedAt'),
    cursorBefore: jsonCol<Record<string, unknown>>('cursor_before'),
    cursorAfter: jsonCol<Record<string, unknown>>('cursor_after'),
    stats: jsonb('stats')
      .$type<{ listed: number; created: number; updated: number; disabled: number; failed: number }>()
      .notNull()
      .default({ listed: 0, created: 0, updated: 0, disabled: 0, failed: 0 }),
    error: text('error'),
    ...createdAtCol(),
  },
  (t) => [
    idx('knowledge_sync_runs_source_idx', [t.sourceId, t.createdAt.desc()]),
    inCheck('knowledge_sync_runs_status_check', t.status, S.knowledgeJobStatusSchema),
  ],
);

export const knowledgeSyncItems = pgTable(
  'knowledge_sync_items',
  {
    id: idPk(),
    syncRunId: fk('sync_run_id', () => knowledgeSyncRuns.id),
    sourceId: fk('source_id', () => knowledgeSources.id),
    rangeId: fkNull('range_id', () => knowledgeSourceRanges.id),
    ...txts('externalId code'),
    documentId: fkNull('document_id', () => knowledgeDocuments.id),
    status: enumReq('status', S.knowledgeSyncItemStatusSchema),
    message: txtDef('message'),
    retryable: boolDef('retryable'),
    ...createdAtCol(),
  },
  (t) => [
    idx('knowledge_sync_items_run_idx', [t.syncRunId, t.createdAt]),
    idx('knowledge_sync_items_source_idx', [t.sourceId, t.createdAt]),
    inCheck('knowledge_sync_items_status_check', t.status, S.knowledgeSyncItemStatusSchema),
    check('knowledge_sync_items_message_check', sql`char_length(${t.message}) <= 500`),
  ],
);

export const knowledgeJobs = pgTable(
  'knowledge_jobs',
  {
    id: idPk(),
    type: enumReq('type', S.knowledgeJobTypeSchema),
    baseId: fkNull('base_id', () => knowledgeBases.id, 'cascade'),
    documentId: fkNull('document_id', () => knowledgeDocuments.id, 'cascade'),
    sourceId: fkNull('source_id', () => knowledgeSources.id, 'cascade'),
    status: enumDef('status', S.knowledgeJobStatusSchema, 'queued'),
    ...nTxts('step error'),
    ...intDefs('progress attempts'),
    result: jsonCol<S.KnowledgeSourceProbeResult>('result'),
    spans: jsonArr<S.KnowledgeJobSpan>('spans'),
    payload: jsonReq<S.KnowledgeJobPayload & Record<string, unknown>>('payload'),
    ...createdAtCol(),
    ...tsCols('startedAt endedAt'),
  },
  (t) => [
    idx('knowledge_jobs_status_created_idx', [t.status, t.createdAt]),
    idx('knowledge_jobs_base_created_idx', [t.baseId, t.createdAt.desc()]),
    idx('knowledge_jobs_document_idx', t.documentId),
    inCheck('knowledge_jobs_type_check', t.type, S.knowledgeJobTypeSchema),
    inCheck('knowledge_jobs_status_check', t.status, S.knowledgeJobStatusSchema),
  ],
);

export const knowledgeWikiPages = pgTable(
  'knowledge_wiki_pages',
  {
    id: idPk(),
    baseId: fk('base_id', () => knowledgeBases.id),
    ...txts('slug title'),
    parentId: fkNull('parent_id', (): AnyPgColumn => knowledgeWikiPages.id),
    position: intDef('position'),
    status: enumDef('status', S.knowledgeWikiPageStatusSchema, 'draft'),
    currentVersionId: text('current_version_id'),
    ...timestamps(),
  },
  (t) => [
    uidx('knowledge_wiki_pages_base_slug_idx', [t.baseId, t.slug]),
    idx('knowledge_wiki_pages_base_parent_idx', [t.baseId, t.parentId, t.position]),
    inCheck('knowledge_wiki_pages_status_check', t.status, S.knowledgeWikiPageStatusSchema),
  ],
);

export const knowledgeWikiVersions = pgTable(
  'knowledge_wiki_versions',
  {
    id: idPk(),
    pageId: fk('page_id', () => knowledgeWikiPages.id),
    version: intReq('version'),
    ...txts('markdown model'),
    sourceChunkIds: jsonArr('source_chunk_ids'),
    generatedBy: enumReq('generated_by', S.knowledgeWikiGeneratedBySchema),
    ...createdAtCol(),
  },
  (t) => [
    uidx('knowledge_wiki_versions_page_version_idx', [t.pageId, t.version]),
    inCheck('knowledge_wiki_versions_generated_by_check', t.generatedBy, S.knowledgeWikiGeneratedBySchema),
  ],
);

export const knowledgeWikiSources = pgTable(
  'knowledge_wiki_sources',
  {
    pageId: fk('page_id', () => knowledgeWikiPages.id),
    documentId: fkNull('document_id', () => knowledgeDocuments.id),
    versionId: fkNull('version_id', () => knowledgeDocumentVersions.id),
    chunkId: fkNull('chunk_id', () => knowledgeChunks.id),
    stale: boolDef('stale'),
  },
  (t) => [
    uidx('knowledge_wiki_sources_page_chunk_idx', [t.pageId, t.chunkId]),
    idx('knowledge_wiki_sources_document_idx', t.documentId),
  ],
);
