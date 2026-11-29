import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { api, type KnowledgeDocumentVersion } from '../api.js';
import {
  flatQ,
  idQ,
  mut,
  pairMut,
  qry,
  scopedMut,
  useCursor,
  useDrainPages,
  useFlatCursor,
  useIdQ,
  useMut,
  useQ,
} from './client.js';
import {
  findPagedVersion,
  isMissingJob,
  isTerminalKnowledgeJob,
  KNOWLEDGE_PAGE_SIZE,
  knowledgeKeys as k,
  knowledgeJobQuery,
  knowledgeShouldPoll,
} from './knowledge-shared.js';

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
const genDocMut = <TData>(b: string, fn: (documentId: string) => Promise<TData>) =>
  useMut(fn, undefined, {
    onSuccess: (_d, docId, _c, client: QueryClient) =>
      Promise.all(
        [k.document(docId), k.documents(b), k.jobs(b)].map((queryKey) =>
          client.invalidateQueries({ queryKey }),
        ),
      ),
  });

export const useKnowledgeBases = flatQ(k.bases, (c, s) =>
  api.knowledgeBases(c === undefined ? {} : { cursor: c }, s),
);
export const useKnowledgeBasePins = qry(k.pins, ({ signal }) => api.knowledgeBasePins(signal), {
  retry: false,
});
export const useSetKnowledgeBasePin = pairMut('baseId', 'pinned', api.setKnowledgeBasePin, [
  k.pins,
]);
export const useKnowledgeBase = (id: string) =>
  useQ(k.base(id), () => api.knowledgeBase(id), { staleTime: 0 });
export const useKnowledgeBaseSummary = (id: string) =>
  useQ(k.summary(id), ({ signal }) => api.knowledgeBaseSummary(id, signal), {
    staleTime: 0,
    refetchInterval: (q) =>
      knowledgeShouldPoll(q.state.data?.lastJob ? [q.state.data.lastJob] : []) ? 3_000 : false,
  });
export const useKnowledgeBaseActivity = (id: string) =>
  useQ(k.activity(id), () => api.knowledgeBaseActivity(id).then((p) => p.items), { staleTime: 0 });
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
export const useKnowledgeFolders = (b: string) => useQ(k.folders(b), () => api.knowledgeFolders(b));
export const useCreateKnowledgeFolder = scopedMut(api.createKnowledgeFolder, structKeys);
export const useUpdateKnowledgeFolder = (b: string) =>
  pairMut('folderId', 'patch', api.updateKnowledgeFolder, structKeys(b))();
export const useDeleteKnowledgeFolder = (b: string) =>
  useMut(api.deleteKnowledgeFolder, structKeys(b));
export const useKnowledgeTags = (b: string) => useQ(k.tags(b), () => api.knowledgeTags(b));
export const useCreateKnowledgeTag = scopedMut(api.createKnowledgeTag, structKeys);
export const useRenameKnowledgeTag = (b: string) =>
  pairMut('tagId', 'name', api.renameKnowledgeTag, structKeys(b))();
export const useDeleteKnowledgeTag = (b: string) => useMut(api.deleteKnowledgeTag, structKeys(b));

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

export const useKnowledgeDocument = (id: string | null, enabled = true) =>
  useIdQ(k.document(id), id, api.knowledgeDocument, {
    enabled,
    staleTime: 0,
    refetchInterval: (q) =>
      knowledgeShouldPoll(q.state.data ? [q.state.data] : []) ? 3_000 : false,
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
export const useUpdateKnowledgeDocument = (b: string) =>
  pairMut('documentId', 'patch', api.updateKnowledgeDocument, [k.documents(b)])();
export const useDeleteKnowledgeDocument = (b: string) =>
  useMut(api.deleteKnowledgeDocument, [k.documents(b), k.wikiPages(b)]);
export const useKnowledgeDocumentChunks = (documentId: string, versionId: string | null) =>
  useCursor(
    k.chunks(documentId, versionId ?? ''),
    (c, s) => api.knowledgeChunks(documentId, versionId ?? undefined, s, c),
    {
      enabled: versionId !== null,
    },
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
export const useReprocessKnowledgeDocument = (b: string) =>
  useMut((d: string) => api.reprocessKnowledgeDocument(d, true), [k.documents(b), k.jobs(b)]);
export const useGenerateKnowledgeDocumentSummary = (b: string) =>
  genDocMut(b, api.generateKnowledgeDocumentSummary);
export const useGenerateKnowledgeDocumentTags = (b: string) =>
  genDocMut(b, api.generateKnowledgeDocumentTags);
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

export const useRetryKnowledgeJob = (b: string) =>
  useMut(api.retryKnowledgeJob, [k.jobs(b), k.documents(b)]);
export const useCancelKnowledgeJob = (b: string) =>
  useMut(api.cancelKnowledgeJob, [k.jobs(b), k.documents(b)]);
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
export const useKnowledgeOriginalBlob = (versionId: string, enabled = true) =>
  useQ(k.original(versionId), ({ signal }) => api.knowledgeOriginalBlob(versionId, signal), {
    enabled,
    staleTime: 60_000,
  });
export const useKnowledgeFaqCitationVersion = (d: string, versionId: string, enabled: boolean) =>
  useQ<KnowledgeDocumentVersion | null>(
    k.faqCitationVersion(d, versionId),
    ({ signal }) => findPagedVersion((c) => api.knowledgeDocumentVersions(d, c, signal), versionId),
    { enabled, staleTime: 60_000 },
  );
