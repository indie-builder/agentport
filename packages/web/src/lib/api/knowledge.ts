import type {
  KnowledgeDocumentVersion,
  KnowledgeFaqImportInput,
  KnowledgeModelProfileSelection,
  KnowledgeSearchQuery,
  KnowledgeSearchResult,
  KnowledgeTarget,
  KnowledgeWikiLinksResult,
  KnowledgeWikiVersionDiff,
} from '@agentport/shared';
import type { ApiClient } from '../orpc.js';
import { ApiError, rpc } from '../orpc.js';
import {
  type ApiOutput,
  byBody,
  byId,
  byIdBody,
  byIdSig,
  byKey,
  byKeyBody,
  byKeySig,
  byOptQuery,
  clientOptions,
  nativeRequest,
  voidKey,
} from './shared.js';

export type {
  KnowledgeChunk,
  KnowledgeDocumentVersion,
  KnowledgeFaq,
  KnowledgeFaqImportResponse,
  KnowledgeLocator,
  KnowledgeSearchDirectAnswer,
  KnowledgeSearchHit,
  KnowledgeSearchScores,
  KnowledgeWikiGraph,
} from '@agentport/shared';

const k = rpc.knowledge;
const {
  bases,
  documents: docs,
  faqs,
  wiki,
  sources,
  chunks,
  jobs,
  folders,
  tags,
  versions,
  modelProfiles: profiles,
} = k;
type Bases = ApiClient['knowledge']['bases'];
type Docs = ApiClient['knowledge']['documents'];
type Faqs = ApiClient['knowledge']['faqs'];

export type KnowledgeFolder = ApiOutput<Bases['folders']>[number];
export type KnowledgeTag = ApiOutput<Bases['tags']>[number];
export type KnowledgeContentKind = KnowledgeTarget['kind'];
export type KnowledgeVersionOrigin = KnowledgeDocumentVersion['origin'];
export type KnowledgeSearchOptions = Partial<Omit<KnowledgeSearchQuery, 'q'>> &
  Pick<KnowledgeSearchQuery, 'q'>;
export type KnowledgeFaqDetail = ApiOutput<Faqs['get']>;
export type KnowledgeFaqSummary = ApiOutput<Bases['faqs']>['items'][number];
export type KnowledgeBatchResult = ApiOutput<Bases['batch']>['results'][number];
export type KnowledgeFaqBatchResult = ApiOutput<Bases['faqBatch']>['body'];
export type KnowledgeBatchInput = Parameters<Bases['batch']>[0]['body'];
export type KnowledgeManualDraft = ApiOutput<Docs['manual']>;
export type KnowledgeSearchResponse = KnowledgeSearchResult;
export type KnowledgeWikiDiff = KnowledgeWikiVersionDiff;
export type KnowledgeDocumentDiff = ApiOutput<Docs['diff']>;
export type KnowledgeSource = ApiOutput<Bases['sources']>['items'][number];
export type KnowledgeWikiVersion = ApiOutput<
  ApiClient['knowledge']['wiki']['versions']
>['items'][number];
export type KnowledgeVersionImage = ApiOutput<
  ApiClient['knowledge']['versions']['details']
>['images'][number];
export type KnowledgeWikiPageDetail = ApiOutput<ApiClient['knowledge']['wiki']['get']>;
export type KnowledgeModelProfile = ApiOutput<ApiClient['knowledge']['modelProfiles']['create']>;

type KnowledgeFaqBatchInput =
  | {
      action: 'publish';
      importBatchId?: string;
      items: Array<{ documentId: string; versionId: string; expectedVersionId: string | null }>;
    }
  | {
      action: 'enable' | 'disable' | 'delete';
      importBatchId?: never;
      items: Array<{ documentId: string }>;
    };

interface KnowledgePackageImportResult {
  baseId: string;
  serverId: string;
  counts: Record<'folders' | 'tags' | 'documents' | 'versions' | 'chunks' | 'wikiPages', number>;
}

const boolMap = <K extends string>(
  src: Partial<Record<K, boolean | undefined>>,
  keys: readonly K[],
) => {
  const out: Partial<Record<K, 'true' | 'false'>> = {};
  for (const key of keys) if (src[key] !== undefined) out[key] = src[key] ? 'true' : 'false';
  return out;
};

export default {
  knowledgeBases: byOptQuery(bases.list),
  knowledgeBase: byId(bases.get),
  knowledgeBasePins: (signal?: AbortSignal) => bases.pins({}, clientOptions(signal)),
  setKnowledgeBasePin: (id: string, pinned: boolean) =>
    bases.setPin({ params: { id }, body: { pinned } }),
  knowledgeBaseSummary: byIdSig(bases.summary),
  knowledgeBaseActivity: (id: string, cursor?: string) =>
    bases.activity({
      params: { id },
      query: { limit: 20, ...(cursor === undefined ? {} : { cursor }) },
    }),
  previewKnowledgeChunks: byIdBody(bases.chunkPreview),
  duplicateKnowledgeBase: byIdBody(bases.duplicate),
  createKnowledgeBase: byBody(bases.create),
  updateKnowledgeBase: byIdBody(bases.update),
  deleteKnowledgeBase: voidKey('id', bases.remove),
  knowledgeFolders: byId(bases.folders),
  createKnowledgeFolder: byIdBody(bases.createFolder),
  updateKnowledgeFolder: byKeyBody('folderId', folders.update),
  deleteKnowledgeFolder: voidKey('folderId', folders.remove),
  knowledgeTags: byId(bases.tags),
  createKnowledgeTag: (id: string, name: string) =>
    bases.createTag({ params: { id }, body: { name } }),
  renameKnowledgeTag: (tagId: string, name: string) =>
    tags.update({ params: { tagId }, body: { name } }),
  deleteKnowledgeTag: voidKey('tagId', tags.remove),
  knowledgeDocuments: (
    id: string,
    query: Parameters<Bases['documents']>[0]['query'] = {},
    signal?: AbortSignal,
  ) => bases.documents({ params: { id }, query }, clientOptions(signal)),
  knowledgeImages: (
    id: string,
    query: Parameters<Bases['images']>[0]['query'] = {},
    signal?: AbortSignal,
  ) => bases.images({ params: { id }, query }, clientOptions(signal)),
  knowledgeDocument: byKeySig('documentId', docs.get),
  generateKnowledgeDocumentSummary: byKey('documentId', docs.summary),
  generateKnowledgeDocumentTags: byKey('documentId', docs.tagsGenerate),
  uploadKnowledgeDocument: byIdBody(bases.upload),
  createKnowledgeManualDocument: byIdBody(bases.createManual),
  importKnowledgeUrl: byIdBody(bases.createUrl),
  updateKnowledgeDocument: byKeyBody('documentId', docs.update),
  deleteKnowledgeDocument: voidKey('documentId', docs.remove),
  reprocessKnowledgeDocument: (documentId: string, confirmOverwriteManualChunks = false) =>
    docs.reprocess({ params: { documentId }, body: { confirmOverwriteManualChunks } }),
  batchKnowledgeDocuments: byIdBody(bases.batch),
  knowledgeDocumentVersions: (documentId: string, cursor?: string, signal?: AbortSignal) =>
    docs.versions(
      { params: { documentId }, query: cursor === undefined ? {} : { cursor } },
      clientOptions(signal),
    ),
  knowledgeDocumentDiff: (
    documentId: string,
    query: { fromVersionId: string; toVersionId: string },
    signal?: AbortSignal,
  ) => docs.diff({ params: { documentId }, query }, clientOptions(signal)),
  rollbackKnowledgeDocument: byKeyBody('documentId', docs.rollback),
  knowledgeDocumentManual: byKeySig('documentId', docs.manual),
  saveKnowledgeDocumentManual: byKeyBody('documentId', docs.saveManual),
  publishKnowledgeDocumentVersion: byKeyBody('documentId', docs.publish),
  knowledgeChunks: (
    documentId: string,
    versionId: string | undefined,
    signal?: AbortSignal,
    cursor?: string,
  ) =>
    docs.chunks(
      {
        params: { documentId },
        query: {
          ...(versionId === undefined ? {} : { versionId }),
          ...(cursor === undefined ? {} : { cursor }),
        },
      },
      clientOptions(signal),
    ),
  updateKnowledgeChunk: byKeyBody('chunkId', chunks.update),
  createKnowledgeChunk: byKeyBody('documentId', docs.createChunk),
  deleteKnowledgeChunk: (chunkId: string, expectedVersionId: string) =>
    chunks.remove({ params: { chunkId }, body: { expectedVersionId } }),
  knowledgeMarkdown: (versionId: string, signal?: AbortSignal) =>
    nativeRequest<string>(`/knowledge/versions/${versionId}/markdown`, {
      signal,
      responseType: 'text',
    }),
  knowledgeOriginalUrl: (versionId: string) => `/api/knowledge/versions/${versionId}/content`,
  knowledgeOriginalBlob: (versionId: string, signal?: AbortSignal) =>
    nativeRequest<Blob>(`/knowledge/versions/${versionId}/content`, {
      signal,
      responseType: 'blob',
    }),
  knowledgeVersionDetails: byKeySig('versionId', versions.details),
  knowledgeVersionImageUrl: (versionId: string, name: string) =>
    `/api/knowledge/versions/${encodeURIComponent(versionId)}/images/${encodeURIComponent(name)}`,
  knowledgeSearch: (id: string, o: KnowledgeSearchOptions, signal?: AbortSignal) =>
    bases.search(
      {
        params: { id },
        query: {
          q: o.q,
          ...(o.limit === undefined ? {} : { limit: o.limit }),
          folders: o.folders,
          tags: o.tags,
          kinds: o.kinds,
          ...(o.minVectorScore === undefined ? {} : { minVectorScore: o.minVectorScore }),
          ...(o.faqDirectAnswerThreshold === undefined
            ? {}
            : { faqDirectAnswerThreshold: o.faqDirectAnswerThreshold }),
          ...boolMap(o, ['rerank', 'onlyRecommended', 'faqPriority', 'diagnostics']),
        },
      },
      clientOptions(signal),
    ),
  evaluateKnowledgeRetrieval: byIdBody(bases.evaluate),
  knowledgeJobs: (
    baseId: string,
    options: { documentId?: string; ids?: string[]; cursor?: string; limit?: number } = {},
    signal?: AbortSignal,
  ) => jobs.list({ query: { baseId, ...options } }, clientOptions(signal)),
  knowledgeJob: byKey('jobId', jobs.get),
  retryKnowledgeJob: byKey('jobId', jobs.retry),
  cancelKnowledgeJob: byKey('jobId', jobs.cancel),
  knowledgeSources: (id: string, cursor?: string) =>
    bases.sources({ params: { id }, query: cursor === undefined ? {} : { cursor } }),
  createKnowledgeSource: byIdBody(bases.createSource),
  updateKnowledgeSource: byKeyBody('sourceId', sources.update),
  deleteKnowledgeSource: async (sourceId: string, documents: 'keep' | 'delete' = 'keep') => {
    await sources.remove({ params: { sourceId }, query: { documents } });
  },
  testKnowledgeSource: byKey('sourceId', sources.test),
  syncKnowledgeSource: byKey('sourceId', sources.sync),
  knowledgeSourceRuns: (sourceId: string) => sources.runs({ params: { sourceId }, query: {} }),
  knowledgeSyncItems: (
    sourceId: string,
    syncRunId: string,
    query: { cursor?: string; status?: 'failed' | 'skipped' } = {},
  ) => sources.runItems({ params: { sourceId, syncRunId }, query }),
  knowledgeFaqs: (
    id: string,
    query: Omit<Parameters<Bases['faqs']>[0]['query'], 'isRecommended'> & {
      isRecommended?: boolean;
    } = {},
    signal?: AbortSignal,
  ) => {
    const { isRecommended, ...rest } = query;
    return bases.faqs(
      { params: { id }, query: { ...rest, ...boolMap({ isRecommended }, ['isRecommended']) } },
      clientOptions(signal),
    );
  },
  knowledgeFaq: byKeySig('documentId', faqs.get),
  knowledgeFaqDrafts: (documentIds: string[], signal?: AbortSignal) =>
    faqs.drafts({ body: { documentIds } }, clientOptions(signal)),
  createKnowledgeFaq: byIdBody(bases.createFaq),
  updateKnowledgeFaq: byKeyBody('documentId', faqs.update),
  publishKnowledgeFaq: byKeyBody('documentId', faqs.publish),
  setKnowledgeFaqStatus: (documentId: string, enabled: boolean) =>
    faqs.status({ params: { documentId }, body: { enabled } }),
  deleteKnowledgeFaq: voidKey('documentId', faqs.remove),
  importKnowledgeFaqs: async (id: string, body: KnowledgeFaqImportInput) =>
    (await bases.importFaqs({ params: { id }, body })).body,
  batchKnowledgeFaqs: async (id: string, input: KnowledgeFaqBatchInput) => {
    const { body } = await bases.faqBatch({ params: { id }, body: input });
    if (!Array.isArray((body as { results?: unknown }).results)) {
      throw new ApiError(500, '批量操作响应格式不正确，请稍后重试。');
    }
    return body as KnowledgeFaqBatchResult;
  },
  exportKnowledgeFaqs: (
    baseId: string,
    format: 'json' | 'csv',
    version: 'published' | 'draft' = 'published',
  ) =>
    nativeRequest<Blob>(
      `/knowledge/bases/${baseId}/faqs/export?format=${format}&version=${version}`,
      {
        responseType: 'blob',
      },
    ),
  testKnowledgeFaqs: (
    id: string,
    body: Parameters<Bases['testFaqs']>[0]['body'],
    signal?: AbortSignal,
  ) => bases.testFaqs({ params: { id }, body }, clientOptions(signal)),
  knowledgeWikiPages: (id: string, cursor?: string) =>
    bases.wikiPages({ params: { id }, query: cursor === undefined ? {} : { cursor } }),
  knowledgeWikiPage: (pageId: string) => wiki.get({ params: { pageId }, query: {} }),
  knowledgeWikiVersions: (pageId: string, cursor?: string) =>
    wiki.versions({ params: { pageId }, query: cursor === undefined ? {} : { cursor } }),
  createKnowledgeWikiPage: byIdBody(bases.createWikiPage),
  updateKnowledgeWikiPage: byKeyBody('pageId', wiki.update),
  knowledgeWikiLinks: (pageId: string): Promise<KnowledgeWikiLinksResult> =>
    wiki.links({ params: { pageId } }),
  knowledgeWikiGraph: byId(bases.wikiGraph),
  knowledgeWikiDiff: (pageId: string, fromVersionId: string, toVersionId: string) =>
    wiki.diff({ params: { pageId }, query: { fromVersionId, toVersionId } }),
  generateKnowledgeWikiPage: (pageId: string, body: { instruction?: string } = {}) =>
    wiki.generate({ params: { pageId }, body }),
  rollbackKnowledgeWikiPage: (pageId: string, versionId: string) =>
    wiki.rollback({ params: { pageId }, body: { versionId } }),
  publishKnowledgeWikiVersion: (pageId: string, versionId: string) =>
    wiki.publish({ params: { pageId }, body: { versionId } }),
  exportKnowledgeBase: (baseId: string) =>
    nativeRequest<Blob>(`/knowledge/bases/${baseId}/export`, { responseType: 'blob' }),
  downloadKnowledgeDocuments: (baseId: string, documentIds: string[]) =>
    nativeRequest<Blob>(`/knowledge/bases/${baseId}/documents/download`, {
      method: 'POST',
      body: { documentIds },
      responseType: 'blob',
    }),
  importKnowledgeBase: (archive: Blob) =>
    nativeRequest<KnowledgePackageImportResult>('/knowledge/bases/import', {
      method: 'POST',
      body: archive,
    }),
  knowledgeModelProfiles: async (): Promise<KnowledgeModelProfile[]> =>
    (await profiles.list({ query: {} })).flatMap((p) => ('endpointUrl' in p ? [p] : [])),
  knowledgeModelProfileSelections: async (): Promise<KnowledgeModelProfileSelection[]> =>
    (await profiles.list({ query: { view: 'selection' } })).flatMap((p) =>
      'supportsImageVectors' in p ? [p] : [],
    ),
  updateKnowledgeModelProfile: byKeyBody('profileId', profiles.update),
  deleteKnowledgeModelProfile: voidKey('profileId', profiles.remove),
  testKnowledgeModelProfile: byKey('profileId', profiles.test),
  rebuildKnowledgeBase: (id: string, body: Parameters<Bases['rebuild']>[0]['body'] = {}) =>
    bases.rebuild({ params: { id }, body }),
  createKnowledgeModelProfile: byBody(profiles.create),
};
