import { KNOWLEDGE_JOB_TIMEOUT_MS, type KnowledgeJob } from '@agentport/shared';
import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import {
  ApiError,
  type KnowledgeDocumentVersion,
  type KnowledgeSearchOptions,
  nativeRequest,
} from '../api.js';
import { type ApiClient, rpc } from '../orpc.js';
import * as F from './_factory.js';
import { useCursorList, useDrainPages } from './client.js';

const kb = rpc.knowledge.bases;
const kd = rpc.knowledge.documents;
const kc = rpc.knowledge.chunks;
const kj = rpc.knowledge.jobs;
type KB = ApiClient['knowledge'];
type BasePatch = Parameters<KB['bases']['update']>[0]['body'];
type DocFilter = Parameters<KB['bases']['documents']>[0]['query'];
type SaveManualBody = Parameters<KB['documents']['saveManual']>[0]['body'];
type ImportPkgResult = {
  baseId: string;
  serverId: string;
  counts: {
    folders: number;
    tags: number;
    documents: number;
    versions: number;
    chunks: number;
    wikiPages: number;
  };
};

export const boolParam = (v: boolean): 'true' | 'false' => (v ? 'true' : 'false');
export const isMissingJob = (e: unknown): boolean => e instanceof ApiError && e.status === 404;
export const isTerminalKnowledgeJob = (s: string | undefined): boolean =>
  s === 'succeeded' || s === 'failed' || s === 'cancelled';

type PollJob = {
  status: string;
  type?: string;
  createdAt: string;
  updatedAt?: string;
  startedAt?: string | null;
  summaryStatus?: string;
};
export function knowledgeShouldPoll(items: readonly PollJob[] | undefined): boolean {
  const now = Date.now();
  return (items ?? []).some((i) => {
    const p =
      i.summaryStatus === 'pending' ||
      i.summaryStatus === 'generating' ||
      ['pending', 'queued', 'running', 'processing'].includes(i.status);
    if (!p) return false;
    const win =
      i.type && Object.hasOwn(KNOWLEDGE_JOB_TIMEOUT_MS, i.type)
        ? KNOWLEDGE_JOB_TIMEOUT_MS[i.type as KnowledgeJob['type']]
        : 30 * 60_000;
    return now - new Date(i.startedAt ?? i.updatedAt ?? i.createdAt).getTime() < win;
  });
}

const k = (n: string) => (id: string) => ['knowledge', n, id] as const;
const kNull = (n: string) => (id: string | null) => ['knowledge', n, id] as const;
export const knowledgeKeys = {
  all: ['knowledge'] as const,
  bases: ['knowledge', 'bases'] as const,
  pins: ['knowledge', 'base-pins'] as const,
  base: k('base'),
  summary: k('base-summary'),
  activity: k('base-activity'),
  documents: k('documents'),
  images: (id: string, q: string) => ['knowledge', 'images', id, q] as const,
  document: kNull('document'),
  documentVersions: k('document-versions'),
  documentDiff: (id: string, f: string, t: string) =>
    ['knowledge', 'document-diff', id, f, t] as const,
  manual: k('manual'),
  faqs: k('faqs'),
  faqAll: ['knowledge', 'faq'] as const,
  faq: k('faq'),
  faqDrafts: ['knowledge', 'faq-drafts'] as const,
  faqDraftList: (ids: string[]) => ['knowledge', 'faq-drafts', ...ids] as const,
  faqCitationVersion: (d: string, v: string) =>
    ['knowledge', 'faq-citation-version', d, v] as const,
  chunks: (d: string, v: string) => ['knowledge', 'chunks', d, v] as const,
  chunksOfDocument: k('chunks'),
  markdown: k('markdown'),
  original: k('original'),
  versionDetails: k('version-details'),
  search: (id: string, o: KnowledgeSearchOptions) => ['knowledge', 'search', id, o] as const,
  jobs: k('jobs'),
  batchJobs: (id: string, ids: string[]) => ['knowledge', 'jobs', 'batch', id, ...ids] as const,
  job: k('job'),
  folders: k('folders'),
  tags: k('tags'),
  sources: k('sources'),
  sourceRuns: k('source-runs'),
  syncItems: (s: string, r: string, st?: string) =>
    ['knowledge', 'sync-items', s, r, st ?? 'all'] as const,
  syncItemsAll: (s: string, r: string) => ['knowledge', 'sync-items', s, r] as const,
  wikiPages: k('wiki-pages'),
  wikiPage: k('wiki-page'),
  wikiLinks: k('wiki-links'),
  wikiGraph: k('wiki-graph'),
  wikiDiff: (p: string, f: string, t: string) => ['knowledge', 'wiki-diff', p, f, t] as const,
  wikiCitationVersion: (p: string, v: string) =>
    ['knowledge', 'wiki-citation-version', p, v] as const,
  profiles: ['knowledge', 'model-profiles'] as const,
  profileSelections: ['knowledge', 'model-profiles', 'selection'] as const,
};
const K = knowledgeKeys;

export const knowledgeJobQuery = (jobId: string | null) =>
  queryOptions({
    queryKey: K.job(jobId ?? ''),
    queryFn: () => kj.get({ params: { jobId: jobId ?? '' } }),
    enabled: jobId !== null,
    retry: (n, e) => !isMissingJob(e) && n < 1,
    refetchInterval: (q) =>
      isTerminalKnowledgeJob(q.state.data?.status) || isMissingJob(q.state.error) ? false : 2_000,
  });

export async function findPagedVersion<T extends { id: string }>(
  load: (c: string | undefined) => Promise<{ items: T[]; nextCursor: string | null }>,
  versionId: string,
): Promise<T | null> {
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await load(cursor);
    const found = page.items.find((i) => i.id === versionId);
    if (found) return found;
    if (page.nextCursor === null || seen.has(page.nextCursor)) return null;
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

const structKeys = (id: string) => [K.folders(id), K.tags(id), K.documents(id)] as const;
const importKeys = (id: string) => [K.documents(id), K.jobs(id), K.bases] as const;
const docVerKeys = (b: string, d: string) =>
  [K.documentVersions(d), K.documents(b), K.manual(d), K.document(d)] as const;
const chunkKeys = (b: string, d: string) =>
  [K.chunksOfDocument(d), K.documentVersions(d), K.documents(b)] as const;
const invGen = (b: string) => (c: Parameters<typeof F.inv>[0], _: unknown, d: string) =>
  Promise.all(
    [K.document(d), K.documents(b), K.jobs(b)].map((queryKey) => c.invalidateQueries({ queryKey })),
  );

export const useKnowledgeBases = F.flatQ(K.bases, kb.list);
export const useKnowledgeBasePins = F.sQ(K.pins, (o) => kb.pins({}, o), { retry: false });
export const useSetKnowledgeBasePin = F.mut(
  (v: { baseId: string; pinned: boolean }) =>
    kb.setPin({ params: { id: v.baseId }, body: { pinned: v.pinned } }),
  [K.pins],
);
export const useKnowledgeBase = F.idQ(K.base, kb.get, { staleTime: 0 });
export const useKnowledgeBaseSummary = F.idQ(K.summary, kb.summary, {
  staleTime: 0,
  refetchInterval: (q) =>
    knowledgeShouldPoll(q.state.data?.lastJob ? [q.state.data.lastJob] : []) ? 3_000 : false,
});
export const useKnowledgeBaseActivity = (id: string) =>
  F.useQ(
    K.activity(id),
    async () => (await kb.activity({ params: { id }, query: { limit: 20 } })).items,
    { staleTime: 0 },
  );
export const useCreateKnowledgeBase = F.bodyM(kb.create, [K.bases]);
export const usePreviewKnowledgeChunks = F.sBodyM(kb.chunkPreview);
export const useDuplicateKnowledgeBase = F.mut(
  (v: { baseId: string; body: { name?: string; slug?: string; description?: string } }) =>
    kb.duplicate({ params: { id: v.baseId }, body: v.body }),
  [K.bases],
);
export const useUpdateKnowledgeBase = F.mut(
  (v: { baseId: string; patch: BasePatch }) =>
    kb.update({ params: { id: v.baseId }, body: v.patch }),
  (c, _, v) => F.inv(c, K.bases, K.base(v.baseId)),
);
export const useDeleteKnowledgeBase = F.mut(
  async (id: string) => {
    await kb.remove({ params: { id } });
  },
  [K.bases],
);
export const useKnowledgeFolders = F.idQ(K.folders, kb.folders);
export const useCreateKnowledgeFolder = F.sBodyM(kb.createFolder, structKeys);
export const useUpdateKnowledgeFolder = F.sPatchM(
  'folderId',
  rpc.knowledge.folders.update,
  structKeys,
);
export const useDeleteKnowledgeFolder = F.sPM(
  'folderId',
  rpc.knowledge.folders.remove,
  structKeys,
  true,
);
export const useKnowledgeTags = F.idQ(K.tags, kb.tags);
export const useCreateKnowledgeTag = F.sFieldM('name', kb.createTag, structKeys);
export const useRenameKnowledgeTag = F.sPFieldM(
  'tagId',
  'name',
  rpc.knowledge.tags.update,
  structKeys,
);
export const useDeleteKnowledgeTag = F.sPM('tagId', rpc.knowledge.tags.remove, structKeys, true);
export const useKnowledgeDocuments = (id: string, filter: DocFilter) =>
  useCursorList({
    queryKey: [...K.documents(id), filter],
    queryFn: (c, s) => kb.documents({ params: { id }, query: F.pg(50, c, filter) }, F.sig(s)),
    refetchInterval: (q) =>
      knowledgeShouldPoll(q.state.data?.pages.flatMap((p) => p.items)) ? 3_000 : false,
  });
export const useKnowledgeImages = (id: string, filter: { q: string }) =>
  useCursorList({
    queryKey: K.images(id, filter.q),
    queryFn: (c, s) =>
      kb.images({ params: { id }, query: F.pg(50, c, filter.q ? { q: filter.q } : {}) }, F.sig(s)),
  });
export const useKnowledgeDocument = F.nPQ('documentId', K.document, kd.get, {
  staleTime: 0,
  refetchInterval: (q) => (knowledgeShouldPoll(q.state.data ? [q.state.data] : []) ? 3_000 : false),
});
export const useUploadKnowledgeDocument = F.sBodyM(kb.upload, (id) => [
  K.documents(id),
  K.folders(id),
  K.jobs(id),
  K.bases,
]);
export const useCreateKnowledgeManualDocument = F.sBodyM(kb.createManual, importKeys);
export const useImportKnowledgeUrl = F.sBodyM(kb.createUrl, importKeys);
export const useExportKnowledgeBase = F.mut((id: string) =>
  nativeRequest<Blob>(`/knowledge/bases/${id}/export`, { responseType: 'blob' }),
);
export const useImportKnowledgeBase = F.mut(
  (archive: Blob) =>
    nativeRequest<ImportPkgResult>('/knowledge/bases/import', { method: 'POST', body: archive }),
  [K.bases],
);
export const useUpdateKnowledgeDocument = F.sPatchM('documentId', kd.update, (id) => [
  K.documents(id),
]);
export const useDeleteKnowledgeDocument = F.sPM(
  'documentId',
  kd.remove,
  (id) => [K.documents(id), K.wikiPages(id)],
  true,
);
export const useKnowledgeDocumentChunks = (documentId: string, versionId: string | null) =>
  useCursorList({
    queryKey: K.chunks(documentId, versionId ?? ''),
    queryFn: (c, s) =>
      kd.chunks(
        {
          params: { documentId },
          query: { ...(versionId ? { versionId } : {}), ...(c ? { cursor: c } : {}) },
        },
        F.sig(s),
      ),
    enabled: versionId !== null,
  });
export const useKnowledgeVersionDetails = F.nPQ(
  'versionId',
  (v) => K.versionDetails(v ?? ''),
  rpc.knowledge.versions.details,
  { staleTime: 60_000 },
);
export const useKnowledgeMarkdown = (v: string | null) =>
  F.useQ(
    K.markdown(v ?? ''),
    ({ signal }) =>
      nativeRequest<string>(`/knowledge/versions/${v ?? ''}/markdown`, {
        signal,
        responseType: 'text',
      }),
    { enabled: v !== null, staleTime: 60_000 },
  );
export const useUpdateKnowledgeChunk = (b: string, d: string, v: string | null) =>
  F.useMut(
    (x: {
      chunkId: string;
      patch: { content?: string; heading?: string | null; enabled?: boolean };
    }) =>
      kc.update({
        params: { chunkId: x.chunkId },
        body: { ...x.patch, expectedVersionId: v ?? '' },
      }),
    [...chunkKeys(b, d), K.jobs(b)],
  );
export const useCreateKnowledgeChunk = (b: string, d: string, v: string | null) =>
  F.useMut(
    (x: { content: string; heading?: string | null }) =>
      kd.createChunk({ params: { documentId: d }, body: { ...x, expectedVersionId: v ?? '' } }),
    [...chunkKeys(b, d), K.jobs(b)],
  );
export const useDeleteKnowledgeChunk = (b: string, d: string, v: string | null) =>
  F.useMut(
    (chunkId: string) => kc.remove({ params: { chunkId }, body: { expectedVersionId: v ?? '' } }),
    chunkKeys(b, d),
  );
export const useReprocessKnowledgeDocument = (b: string) =>
  F.useMut(
    (documentId: string) =>
      kd.reprocess({ params: { documentId }, body: { confirmOverwriteManualChunks: true } }),
    [K.documents(b), K.jobs(b)],
  );
export const useGenerateKnowledgeDocumentSummary = F.sPM('documentId', kd.summary, invGen);
export const useGenerateKnowledgeDocumentTags = F.sPM('documentId', kd.tagsGenerate, invGen);
export const useKnowledgeDocumentDiff = (
  documentId: string,
  query: { fromVersionId: string; toVersionId: string },
  enabled = true,
) =>
  F.useQ(
    K.documentDiff(documentId, query.fromVersionId, query.toVersionId),
    ({ signal }) => kd.diff({ params: { documentId }, query }, F.sig(signal)),
    { enabled, staleTime: 60_000 },
  );
export const useDownloadKnowledgeDocuments = (id: string) =>
  F.useMut((documentIds: string[]) =>
    nativeRequest<Blob>(`/knowledge/bases/${id}/documents/download`, {
      method: 'POST',
      body: { documentIds },
      responseType: 'blob',
    }),
  );
export function useKnowledgeDocumentVersions(documentId: string | null) {
  const query = useCursorList({
    queryKey: K.documentVersions(documentId ?? ''),
    queryFn: (c, s) =>
      kd.versions(
        { params: { documentId: documentId ?? '' }, query: c ? { cursor: c } : {} },
        F.sig(s),
      ),
    enabled: documentId !== null,
  });
  useDrainPages(query);
  return { ...query, versions: query.data?.pages.flatMap((p) => p.items) ?? [] };
}
const docVerAct =
  (fn: typeof kd.rollback, extra?: (b: string, d: string) => readonly F.QKey[]) => (b: string) =>
    F.useMut(
      ({
        documentId,
        ...body
      }: {
        documentId: string;
        versionId: string;
        expectedVersionId: string | null;
      }) => fn({ params: { documentId }, body }),
      (c, _, v) => F.inv(c, ...docVerKeys(b, v.documentId), ...(extra?.(b, v.documentId) ?? [])),
    );
export const useRollbackKnowledgeDocument = docVerAct(kd.rollback, (_, d) => [
  K.chunksOfDocument(d),
]);
export const useKnowledgeDocumentManual = F.nPQ(
  'documentId',
  (id) => K.manual(id ?? ''),
  kd.manual,
  {
    staleTime: 0,
  },
);
export const useSaveKnowledgeDocumentManual = (b: string) =>
  F.useMut(
    ({ documentId, ...body }: { documentId: string } & SaveManualBody) =>
      kd.saveManual({ params: { documentId }, body }),
    (c, _, v) => F.inv(c, ...docVerKeys(b, v.documentId), K.jobs(b)),
  );
export const usePublishKnowledgeDocumentVersion = docVerAct(kd.publish);
export const useBatchKnowledgeDocuments = F.sBodyM(kb.batch, (id) => [
  K.documents(id),
  K.folders(id),
  K.tags(id),
  K.jobs(id),
  K.faqs(id),
]);
export const useKnowledgeJobs = (baseId: string, filters: { documentId?: string } = {}) =>
  F.useFlat(
    [...K.jobs(baseId), filters],
    (c, s) =>
      kj.list(
        {
          query: {
            baseId,
            ...(filters.documentId ? { documentId: filters.documentId } : {}),
            ...(c ? { cursor: c } : {}),
          },
        },
        F.sig(s),
      ),
    {
      refetchInterval: (q) =>
        knowledgeShouldPoll(q.state.data?.pages.flatMap((p) => p.items)) ? 2_000 : false,
    },
  );
export const useRetryKnowledgeJob = F.sPM('jobId', kj.retry, (b) => [K.jobs(b), K.documents(b)]);
export const useCancelKnowledgeJob = F.sPM('jobId', kj.cancel, (b) => [K.jobs(b), K.documents(b)]);
export const useKnowledgeJobDetail = (jobId: string | null) => useQuery(knowledgeJobQuery(jobId));
export function useKnowledgeDocumentJob(b: string, d: string, jobId: string | null) {
  const job = useKnowledgeJobDetail(jobId);
  const client = useQueryClient();
  const settled = useRef<string | null>(null);
  useEffect(() => {
    if (!jobId || !isTerminalKnowledgeJob(job.data?.status) || settled.current === jobId) return;
    settled.current = jobId;
    F.inv(client, ...docVerKeys(b, d), K.jobs(b));
  }, [jobId, job.data?.status, client, d, b]);
  return job;
}
export const useRebuildKnowledgeBase = (id: string) =>
  F.useMut(
    (
      body: {
        documentIds?: string[];
        chunksOnly?: boolean;
        confirmOverwriteManualChunks?: boolean;
      } = {},
    ) => kb.rebuild({ params: { id }, body }),
    [K.all],
  );
export const useKnowledgeOriginalBlob = (v: string, enabled = true) =>
  F.useQ(
    K.original(v),
    ({ signal }) =>
      nativeRequest<Blob>(`/knowledge/versions/${v}/content`, { signal, responseType: 'blob' }),
    { enabled, staleTime: 60_000 },
  );
export const useKnowledgeFaqCitationVersion = (
  documentId: string,
  versionId: string,
  enabled: boolean,
) =>
  F.useQ<KnowledgeDocumentVersion | null>(
    K.faqCitationVersion(documentId, versionId),
    ({ signal }) =>
      findPagedVersion(
        (c) =>
          kd.versions({ params: { documentId }, query: c ? { cursor: c } : {} }, F.sig(signal)),
        versionId,
      ),
    { enabled, staleTime: 60_000 },
  );
