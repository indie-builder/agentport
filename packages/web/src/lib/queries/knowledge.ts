import { KNOWLEDGE_JOB_TIMEOUT_MS, type KnowledgeJob } from '@agentport/shared';
import { queryOptions, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import {
  ApiError,
  api,
  type KnowledgeDocumentVersion,
  type KnowledgeSearchOptions,
} from '../api.js';
import {
  argQ,
  flatQ,
  idQ,
  invMut,
  mut,
  pairMut,
  pairQ,
  qry,
  scopedFlatQ,
  scopedMut,
  scopedPairMut,
  useCursor,
  useDrainPages,
  useFlatCursor,
  useMut,
  useQ,
} from './client.js';

const KNOWLEDGE_DOCUMENT_WINDOW_MS = 30 * 60_000;
export const KNOWLEDGE_PAGE_SIZE = 50;

type PollableJob = {
  status: string;
  type?: string;
  createdAt: string;
  updatedAt?: string;
  startedAt?: string | null;
  summaryStatus?: string;
};

export const isMissingJob = (error: unknown): boolean =>
  error instanceof ApiError && error.status === 404;
export const isTerminalKnowledgeJob = (status: string | undefined): boolean =>
  status === 'succeeded' || status === 'failed' || status === 'cancelled';

export function knowledgeShouldPoll(items: readonly PollableJob[] | undefined): boolean {
  const now = Date.now();
  return (items ?? []).some((item) => {
    const summaryPending = item.summaryStatus === 'pending' || item.summaryStatus === 'generating';
    const jobPending = ['pending', 'queued', 'running', 'processing'].includes(item.status);
    if (!summaryPending && !jobPending) return false;
    const window =
      item.type !== undefined && Object.hasOwn(KNOWLEDGE_JOB_TIMEOUT_MS, item.type)
        ? KNOWLEDGE_JOB_TIMEOUT_MS[item.type as KnowledgeJob['type']]
        : KNOWLEDGE_DOCUMENT_WINDOW_MS;
    return now - new Date(item.startedAt ?? item.updatedAt ?? item.createdAt).getTime() < window;
  });
}

export const knowledgeKeys = {
  all: ['knowledge'] as const,
  bases: ['knowledge', 'bases'] as const,
  pins: ['knowledge', 'base-pins'] as const,
  base: (id: string) => ['knowledge', 'base', id] as const,
  summary: (id: string) => ['knowledge', 'base-summary', id] as const,
  activity: (id: string) => ['knowledge', 'base-activity', id] as const,
  documents: (baseId: string) => ['knowledge', 'documents', baseId] as const,
  images: (baseId: string, q: string) => ['knowledge', 'images', baseId, q] as const,
  document: (documentId: string | null) => ['knowledge', 'document', documentId] as const,
  documentVersions: (documentId: string) => ['knowledge', 'document-versions', documentId] as const,
  documentDiff: (documentId: string, fromVersionId: string, toVersionId: string) =>
    ['knowledge', 'document-diff', documentId, fromVersionId, toVersionId] as const,
  manual: (documentId: string) => ['knowledge', 'manual', documentId] as const,
  faqs: (baseId: string) => ['knowledge', 'faqs', baseId] as const,
  faqAll: ['knowledge', 'faq'] as const,
  faq: (documentId: string) => ['knowledge', 'faq', documentId] as const,
  faqDrafts: ['knowledge', 'faq-drafts'] as const,
  faqDraftList: (ids: string[]) => ['knowledge', 'faq-drafts', ...ids] as const,
  faqCitationVersion: (documentId: string, versionId: string) =>
    ['knowledge', 'faq-citation-version', documentId, versionId] as const,
  chunks: (documentId: string, versionId: string) =>
    ['knowledge', 'chunks', documentId, versionId] as const,
  chunksOfDocument: (documentId: string) => ['knowledge', 'chunks', documentId] as const,
  markdown: (versionId: string) => ['knowledge', 'markdown', versionId] as const,
  original: (versionId: string) => ['knowledge', 'original', versionId] as const,
  versionDetails: (versionId: string) => ['knowledge', 'version-details', versionId] as const,
  search: (baseId: string, options: KnowledgeSearchOptions) =>
    ['knowledge', 'search', baseId, options] as const,
  jobs: (baseId: string) => ['knowledge', 'jobs', baseId] as const,
  batchJobs: (baseId: string, ids: string[]) =>
    ['knowledge', 'jobs', 'batch', baseId, ...ids] as const,
  job: (jobId: string) => ['knowledge', 'job', jobId] as const,
  folders: (baseId: string) => ['knowledge', 'folders', baseId] as const,
  tags: (baseId: string) => ['knowledge', 'tags', baseId] as const,
  sources: (baseId: string) => ['knowledge', 'sources', baseId] as const,
  sourceRuns: (sourceId: string) => ['knowledge', 'source-runs', sourceId] as const,
  syncItems: (sourceId: string, syncRunId: string, status?: string) =>
    ['knowledge', 'sync-items', sourceId, syncRunId, status ?? 'all'] as const,
  syncItemsAll: (sourceId: string, syncRunId: string) =>
    ['knowledge', 'sync-items', sourceId, syncRunId] as const,
  wikiPages: (baseId: string) => ['knowledge', 'wiki-pages', baseId] as const,
  wikiPage: (pageId: string) => ['knowledge', 'wiki-page', pageId] as const,
  wikiLinks: (pageId: string) => ['knowledge', 'wiki-links', pageId] as const,
  wikiGraph: (baseId: string) => ['knowledge', 'wiki-graph', baseId] as const,
  wikiDiff: (pageId: string, fromVersionId: string, toVersionId: string) =>
    ['knowledge', 'wiki-diff', pageId, fromVersionId, toVersionId] as const,
  wikiCitationVersion: (pageId: string, versionId: string) =>
    ['knowledge', 'wiki-citation-version', pageId, versionId] as const,
  profiles: ['knowledge', 'model-profiles'] as const,
  profileSelections: ['knowledge', 'model-profiles', 'selection'] as const,
};

const k = knowledgeKeys;

export const knowledgeJobQuery = (jobId: string | null) =>
  queryOptions({
    queryKey: k.job(jobId ?? ''),
    queryFn: () => api.knowledgeJob(jobId ?? ''),
    enabled: jobId !== null,
    retry: (failureCount, error) => !isMissingJob(error) && failureCount < 1,
    refetchInterval: (query) =>
      isTerminalKnowledgeJob(query.state.data?.status) || isMissingJob(query.state.error)
        ? false
        : 2_000,
  });

async function findPagedVersion<T extends { id: string }>(
  load: (cursor: string | undefined) => Promise<{ items: T[]; nextCursor: string | null }>,
  versionId: string,
): Promise<T | null> {
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await load(cursor);
    const found = page.items.find((item) => item.id === versionId);
    if (found) return found;
    if (page.nextCursor === null || seen.has(page.nextCursor)) return null;
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

// bases, folders, tags, documents, chunks, versions, jobs
const structKeys = (b: string) => [k.folders(b), k.tags(b), k.documents(b)];
const importKeys = (b: string) => [k.documents(b), k.jobs(b), k.bases];
const docVerKeys = (b: string, d: string) => [
  k.documentVersions(d),
  k.documents(b),
  k.manual(d),
  k.document(d),
];
const chunkKeys = (b: string, d: string, withJobs = false) => [
  k.chunksOfDocument(d),
  k.documentVersions(d),
  k.documents(b),
  ...(withJobs ? [k.jobs(b)] : []),
];
const genDocMut = <TData>(fn: (documentId: string) => Promise<TData>) =>
  invMut(fn, (b: string) => (_d, docId) => [k.document(docId), k.documents(b), k.jobs(b)]);

export const useKnowledgeBases = flatQ(k.bases, (c, s) =>
  api.knowledgeBases(c === undefined ? {} : { cursor: c }, s),
);
export const useKnowledgeBasePins = qry(k.pins, ({ signal }) => api.knowledgeBasePins(signal), {
  retry: false,
});
export const useSetKnowledgeBasePin = pairMut('baseId', 'pinned', api.setKnowledgeBasePin, [
  k.pins,
]);
export const useKnowledgeBase = argQ(k.base, api.knowledgeBase, { staleTime: 0 });
export const useKnowledgeBaseSummary = argQ(k.summary, api.knowledgeBaseSummary, {
  staleTime: 0,
  refetchInterval: (q) =>
    knowledgeShouldPoll(q.state.data?.lastJob ? [q.state.data.lastJob] : []) ? 3_000 : false,
});
export const useKnowledgeBaseActivity = argQ(
  k.activity,
  async (id) => (await api.knowledgeBaseActivity(id)).items,
  { staleTime: 0 },
);
export const useCreateKnowledgeBase = mut(api.createKnowledgeBase, [k.bases]);
export const usePreviewKnowledgeChunks = scopedMut(api.previewKnowledgeChunks);
export const useDuplicateKnowledgeBase = pairMut('baseId', 'body', api.duplicateKnowledgeBase, [
  k.bases,
]);
export const useUpdateKnowledgeBase = pairMut(
  'baseId',
  'patch',
  api.updateKnowledgeBase,
  (_d, v) => [k.bases, k.base(v.baseId)],
);
export const useDeleteKnowledgeBase = mut(api.deleteKnowledgeBase, [k.bases]);
export const useKnowledgeFolders = argQ(k.folders, api.knowledgeFolders);
export const useCreateKnowledgeFolder = scopedMut(api.createKnowledgeFolder, structKeys);
export const useUpdateKnowledgeFolder = scopedPairMut(
  'folderId',
  'patch',
  api.updateKnowledgeFolder,
  structKeys,
);
export const useDeleteKnowledgeFolder = invMut(api.deleteKnowledgeFolder, structKeys);
export const useKnowledgeTags = argQ(k.tags, api.knowledgeTags);
export const useCreateKnowledgeTag = scopedMut(api.createKnowledgeTag, structKeys);
export const useRenameKnowledgeTag = scopedPairMut(
  'tagId',
  'name',
  api.renameKnowledgeTag,
  structKeys,
);
export const useDeleteKnowledgeTag = invMut(api.deleteKnowledgeTag, structKeys);

export const useKnowledgeDocuments = (
  b: string,
  filter: NonNullable<Parameters<typeof api.knowledgeDocuments>[1]>,
) =>
  useCursor(
    [...k.documents(b), filter],
    (c, s) =>
      api.knowledgeDocuments(
        b,
        { ...filter, limit: KNOWLEDGE_PAGE_SIZE, ...(c === undefined ? {} : { cursor: c }) },
        s,
      ),
    {
      refetchInterval: (q) =>
        knowledgeShouldPoll(q.state.data?.pages.flatMap((p) => p.items)) ? 3_000 : false,
    },
  );

export const useKnowledgeImages = (b: string, filter: { q: string }) =>
  useCursor(k.images(b, filter.q), (c, s) =>
    api.knowledgeImages(
      b,
      {
        ...(filter.q === '' ? {} : { q: filter.q }),
        limit: KNOWLEDGE_PAGE_SIZE,
        ...(c === undefined ? {} : { cursor: c }),
      },
      s,
    ),
  );

export const useKnowledgeDocument = idQ(k.document, api.knowledgeDocument, {
  staleTime: 0,
  refetchInterval: (q) => (knowledgeShouldPoll(q.state.data ? [q.state.data] : []) ? 3_000 : false),
});

export const useUploadKnowledgeDocument = scopedMut(api.uploadKnowledgeDocument, (b) => [
  k.documents(b),
  k.folders(b),
  k.jobs(b),
  k.bases,
]);
export const useCreateKnowledgeManualDocument = scopedMut(
  api.createKnowledgeManualDocument,
  importKeys,
);
export const useImportKnowledgeUrl = scopedMut(api.importKnowledgeUrl, importKeys);
export const useExportKnowledgeBase = mut(api.exportKnowledgeBase);
export const useImportKnowledgeBase = mut(api.importKnowledgeBase, [k.bases]);
export const useUpdateKnowledgeDocument = scopedPairMut(
  'documentId',
  'patch',
  api.updateKnowledgeDocument,
  (b: string) => [k.documents(b)],
);
export const useDeleteKnowledgeDocument = invMut(api.deleteKnowledgeDocument, (b: string) => [
  k.documents(b),
  k.wikiPages(b),
]);
export const useKnowledgeDocumentChunks = (documentId: string, versionId: string | null) =>
  useCursor(
    k.chunks(documentId, versionId ?? ''),
    (c, s) => api.knowledgeChunks(documentId, versionId ?? undefined, s, c),
    { enabled: versionId !== null },
  );
export const useKnowledgeVersionDetails = idQ(k.versionDetails, api.knowledgeVersionDetails, {
  staleTime: 60_000,
});
export const useKnowledgeMarkdown = idQ(k.markdown, api.knowledgeMarkdown, { staleTime: 60_000 });

export const useUpdateKnowledgeChunk = (b: string, d: string, vId: string | null) =>
  useMut(
    (v: {
      chunkId: string;
      patch: { content?: string; heading?: string | null; enabled?: boolean };
    }) => api.updateKnowledgeChunk(v.chunkId, { ...v.patch, expectedVersionId: vId ?? '' }),
    chunkKeys(b, d, true),
  );
export const useCreateKnowledgeChunk = (b: string, d: string, vId: string | null) =>
  useMut(
    (i: { content: string; heading?: string | null }) =>
      api.createKnowledgeChunk(d, { ...i, expectedVersionId: vId ?? '' }),
    chunkKeys(b, d, true),
  );
export const useDeleteKnowledgeChunk = (b: string, d: string, vId: string | null) =>
  useMut((chunkId: string) => api.deleteKnowledgeChunk(chunkId, vId ?? ''), chunkKeys(b, d));
export const useReprocessKnowledgeDocument = invMut(
  (d: string) => api.reprocessKnowledgeDocument(d, true),
  (b: string) => [k.documents(b), k.jobs(b)],
);
export const useGenerateKnowledgeDocumentSummary = genDocMut(api.generateKnowledgeDocumentSummary);
export const useGenerateKnowledgeDocumentTags = genDocMut(api.generateKnowledgeDocumentTags);
export const useKnowledgeDocumentDiff = (
  documentId: string,
  params: { fromVersionId: string; toVersionId: string },
  enabled = true,
) =>
  useQ(
    k.documentDiff(documentId, params.fromVersionId, params.toVersionId),
    ({ signal }) => api.knowledgeDocumentDiff(documentId, params, signal),
    { enabled, staleTime: 60_000 },
  );
export const useDownloadKnowledgeDocuments = scopedMut(api.downloadKnowledgeDocuments);

export function useKnowledgeDocumentVersions(documentId: string | null) {
  const query = useCursor(
    k.documentVersions(documentId ?? ''),
    (c, s) => api.knowledgeDocumentVersions(documentId ?? '', c, s),
    { enabled: documentId !== null },
  );
  useDrainPages(query);
  return { ...query, versions: query.data?.pages.flatMap((page) => page.items) ?? [] };
}

const docVerMut = (
  b: string,
  fn: (
    id: string,
    body: { versionId: string; expectedVersionId: string | null },
  ) => Promise<unknown>,
  withChunks = false,
) =>
  useMut(
    (v: { documentId: string; versionId: string; expectedVersionId: string | null }) =>
      fn(v.documentId, { versionId: v.versionId, expectedVersionId: v.expectedVersionId }),
    (_d, v) => [
      ...docVerKeys(b, v.documentId),
      ...(withChunks ? [k.chunksOfDocument(v.documentId)] : []),
    ],
  );

export const useRollbackKnowledgeDocument = (b: string) =>
  docVerMut(b, api.rollbackKnowledgeDocument, true);
export const useKnowledgeDocumentManual = idQ(k.manual, api.knowledgeDocumentManual, {
  staleTime: 0,
});
export const useSaveKnowledgeDocumentManual = (b: string) =>
  useMut(
    (v: { documentId: string } & Parameters<typeof api.saveKnowledgeDocumentManual>[1]) =>
      api.saveKnowledgeDocumentManual(v.documentId, {
        content: v.content,
        expectedVersionId: v.expectedVersionId,
      }),
    (_d, v) => [...docVerKeys(b, v.documentId), k.jobs(b)],
  );
export const usePublishKnowledgeDocumentVersion = (b: string) =>
  docVerMut(b, api.publishKnowledgeDocumentVersion);
export const useBatchKnowledgeDocuments = scopedMut(api.batchKnowledgeDocuments, (b) => [
  k.documents(b),
  k.folders(b),
  k.tags(b),
  k.jobs(b),
  k.faqs(b),
]);

export const useKnowledgeJobs = (b: string, filters: { documentId?: string } = {}) =>
  useFlatCursor(
    [...k.jobs(b), filters],
    (c, s) =>
      api.knowledgeJobs(
        b,
        {
          ...(filters.documentId ? { documentId: filters.documentId } : {}),
          ...(c === undefined ? {} : { cursor: c }),
        },
        s,
      ),
    {
      refetchInterval: (q) =>
        knowledgeShouldPoll(q.state.data?.pages.flatMap((p) => p.items)) ? 2_000 : false,
    },
  );
const jobInv = (b: string) => [k.jobs(b), k.documents(b)];
export const useRetryKnowledgeJob = invMut(api.retryKnowledgeJob, jobInv);
export const useCancelKnowledgeJob = invMut(api.cancelKnowledgeJob, jobInv);
export const useKnowledgeJobDetail = (jobId: string | null) =>
  useQ(knowledgeJobQuery(jobId).queryKey, () => api.knowledgeJob(jobId ?? ''), {
    enabled: jobId !== null,
    retry: (failureCount, error) => !isMissingJob(error) && failureCount < 1,
    refetchInterval: (q) =>
      isTerminalKnowledgeJob(q.state.data?.status) || isMissingJob(q.state.error) ? false : 2_000,
  });

export function useKnowledgeDocumentJob(b: string, d: string, jobId: string | null) {
  const job = useKnowledgeJobDetail(jobId);
  const client = useQueryClient();
  const settled = useRef<string | null>(null);
  useEffect(() => {
    if (!jobId || !isTerminalKnowledgeJob(job.data?.status) || settled.current === jobId) return;
    settled.current = jobId;
    for (const queryKey of [...docVerKeys(b, d), k.jobs(b)])
      void client.invalidateQueries({ queryKey });
  }, [jobId, job.data?.status, client, d, b]);
  return job;
}

export const useRebuildKnowledgeBase = (b: string) =>
  useMut(
    (i: Parameters<typeof api.rebuildKnowledgeBase>[1] = {}) => api.rebuildKnowledgeBase(b, i),
    [k.all],
  );
export const useKnowledgeOriginalBlob = argQ(k.original, api.knowledgeOriginalBlob, {
  staleTime: 60_000,
});
export const useKnowledgeFaqCitationVersion = pairQ<
  string,
  string,
  KnowledgeDocumentVersion | null
>(
  k.faqCitationVersion,
  (d, versionId, signal) =>
    findPagedVersion((c) => api.knowledgeDocumentVersions(d, c, signal), versionId),
  { staleTime: 60_000 },
);

// model profiles, search, sources, wiki
export const useKnowledgeModelProfiles = qry(k.profiles, api.knowledgeModelProfiles, {
  staleTime: 60_000,
});
export const useKnowledgeModelProfileSelections = qry(
  k.profileSelections,
  api.knowledgeModelProfileSelections,
  { staleTime: 60_000 },
);
export const useCreateKnowledgeModelProfile = mut(api.createKnowledgeModelProfile, [k.profiles]);
export const useUpdateKnowledgeModelProfile = pairMut(
  'id',
  'patch',
  api.updateKnowledgeModelProfile,
  [k.all],
);
export const useDeleteKnowledgeModelProfile = mut(api.deleteKnowledgeModelProfile, [k.all]);
export const useTestKnowledgeModelProfile = mut(api.testKnowledgeModelProfile);

export function useKnowledgeSearch(baseId: string, options: KnowledgeSearchOptions) {
  const term = options.q.trim();
  return useQ(
    k.search(baseId, { ...options, q: term }),
    ({ signal }) => api.knowledgeSearch(baseId, { ...options, q: term }, signal),
    { enabled: term.length > 0, staleTime: 10_000 },
  );
}
export const useEvaluateKnowledgeRetrieval = scopedMut(api.evaluateKnowledgeRetrieval);

export const useKnowledgeSources = scopedFlatQ(k.sources, api.knowledgeSources);
export const useCreateKnowledgeSource = scopedMut(api.createKnowledgeSource, (b) => [k.sources(b)]);
export const useDeleteKnowledgeSource = scopedPairMut(
  'sourceId',
  'documents',
  api.deleteKnowledgeSource,
  (b: string) => [k.sources(b), k.documents(b)],
);
export const useUpdateKnowledgeSource = scopedPairMut(
  'sourceId',
  'patch',
  api.updateKnowledgeSource,
  (b: string) => [k.sources(b), k.documents(b), k.wikiPages(b), k.faqs(b)],
);
export const useTestKnowledgeSource = mut(api.testKnowledgeSource);
export const useKnowledgeSyncItems = (
  sourceId: string | null,
  syncRunId: string | null,
  status: 'failed' | 'skipped' | undefined = undefined,
) =>
  useCursor(
    k.syncItems(sourceId ?? '', syncRunId ?? '', status),
    (c) =>
      api.knowledgeSyncItems(sourceId ?? '', syncRunId ?? '', {
        ...(status === undefined ? {} : { status }),
        ...(c === undefined ? {} : { cursor: c }),
      }),
    { enabled: sourceId !== null && syncRunId !== null },
  );
export const useSyncKnowledgeSource = invMut(api.syncKnowledgeSource, (b: string) => (_r, sId) => [
  k.sourceRuns(sId),
  k.sources(b),
  k.jobs(b),
]);

export function useKnowledgeSourceRuns(sourceId: string | null) {
  const client = useQueryClient();
  const settled = useRef(new Set<string>());
  const query = useQ(k.sourceRuns(sourceId ?? ''), () => api.knowledgeSourceRuns(sourceId ?? ''), {
    enabled: sourceId !== null,
    select: (page) => page.items,
    refetchInterval: (q) => (knowledgeShouldPoll(q.state.data?.items) ? 2_000 : false),
  });
  useEffect(() => {
    for (const run of query.data ?? []) {
      if (!isTerminalKnowledgeJob(run.status) || settled.current.has(run.id)) continue;
      settled.current.add(run.id);
      void client.invalidateQueries({ queryKey: k.syncItemsAll(sourceId ?? '', run.id) });
    }
  }, [client, sourceId, query.data]);
  return query;
}

const wikiPageKeys = (b: string) => (_d: unknown, v: { pageId: string }) => [
  k.wikiPage(v.pageId),
  k.wikiPages(b),
  k.wikiGraph(b),
];
export const useKnowledgeWikiPages = scopedFlatQ(k.wikiPages, api.knowledgeWikiPages);
export const useKnowledgeWikiPage = idQ(k.wikiPage, api.knowledgeWikiPage, { staleTime: 0 });
export const useLoadOlderKnowledgeWikiVersions = pairMut(
  'pageId',
  'cursor',
  api.knowledgeWikiVersions,
);
export const useCreateKnowledgeWikiPage = scopedMut(api.createKnowledgeWikiPage, (b) => [
  k.wikiPages(b),
  k.wikiGraph(b),
]);
export const useSaveKnowledgeWikiPage = scopedPairMut(
  'pageId',
  'patch',
  api.updateKnowledgeWikiPage,
  wikiPageKeys,
);
export const useKnowledgeWikiGraph = argQ(k.wikiGraph, api.knowledgeWikiGraph, {
  staleTime: 30_000,
});
export const useKnowledgeWikiLinks = idQ(k.wikiLinks, api.knowledgeWikiLinks, { staleTime: 5_000 });
export const useKnowledgeWikiDiff = (
  pageId: string | null,
  fromId: string | null,
  toId: string | null,
) =>
  useQ(
    k.wikiDiff(pageId ?? '', fromId ?? '', toId ?? ''),
    () => api.knowledgeWikiDiff(pageId ?? '', fromId ?? '', toId ?? ''),
    { enabled: pageId !== null && fromId !== null && toId !== null, staleTime: 60_000 },
  );
export const useGenerateKnowledgeWikiPage = mut((v: { pageId: string; instruction?: string }) =>
  api.generateKnowledgeWikiPage(v.pageId, v.instruction ? { instruction: v.instruction } : {}),
);
export const useRollbackKnowledgeWikiPage = scopedPairMut(
  'pageId',
  'versionId',
  api.rollbackKnowledgeWikiPage,
  wikiPageKeys,
);
export const usePublishKnowledgeWikiVersion = scopedPairMut(
  'pageId',
  'versionId',
  api.publishKnowledgeWikiVersion,
  wikiPageKeys,
);
export const useKnowledgeWikiCitationVersion = pairQ(
  k.wikiCitationVersion,
  (pageId, versionId) => findPagedVersion((c) => api.knowledgeWikiVersions(pageId, c), versionId),
  { staleTime: 60_000 },
);
