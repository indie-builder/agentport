import { useQueries } from '@tanstack/react-query';
import { api, type KnowledgeFaqDetail, type KnowledgeSearchResponse } from '../api.js';
import { idQ, mut, scopedMut, useCursor, useMut, useQ } from './client.js';
import {
  isMissingJob,
  isTerminalKnowledgeJob,
  KNOWLEDGE_PAGE_SIZE,
  knowledgeKeys as k,
} from './knowledge-shared.js';

const faqItemKeys = (b: string, d: string) => [k.faqs(b), k.faq(d), k.documents(b)];

export const useKnowledgeFaqs = (
  b: string,
  filter: NonNullable<Parameters<typeof api.knowledgeFaqs>[1]>,
) =>
  useCursor([...k.faqs(b), filter], (c, s) =>
    api.knowledgeFaqs(
      b,
      { ...filter, limit: KNOWLEDGE_PAGE_SIZE, ...(c === undefined ? {} : { cursor: c }) },
      s,
    ),
  );
export const useKnowledgeFaq = (id: string | null) =>
  idQ(k.faq, api.knowledgeFaq, { staleTime: 0 })(id);
export const useCreateKnowledgeFaq = scopedMut(api.createKnowledgeFaq, (b) => [
  k.faqs(b),
  k.jobs(b),
]);
export const useUpdateKnowledgeFaq = (b: string) =>
  useMut(
    (v: { documentId: string } & Parameters<typeof api.updateKnowledgeFaq>[1]) =>
      api.updateKnowledgeFaq(v.documentId, v),
    (_d, v) => [...faqItemKeys(b, v.documentId), k.jobs(b)],
  );
export const usePublishKnowledgeFaq = (b: string) =>
  useMut(
    (v: { documentId: string; versionId: string; expectedVersionId: string | null }) =>
      api.publishKnowledgeFaq(v.documentId, {
        versionId: v.versionId,
        expectedVersionId: v.expectedVersionId,
      }),
    (_d, v) => faqItemKeys(b, v.documentId),
  );
export const useSetKnowledgeFaqStatus = (b: string) =>
  useMut(
    (v: { documentId: string; enabled: boolean }) =>
      api.setKnowledgeFaqStatus(v.documentId, v.enabled),
    (_d, v) => faqItemKeys(b, v.documentId),
  );
export const useDeleteKnowledgeFaq = (b: string) => useMut(api.deleteKnowledgeFaq, [k.faqs(b)]);
export const useImportKnowledgeFaqs = scopedMut(api.importKnowledgeFaqs, (b) => [
  k.faqs(b),
  k.jobs(b),
]);
export const usePublishKnowledgeFaqBatch = scopedMut(api.batchKnowledgeFaqs, (b) => [
  k.faqs(b),
  k.jobs(b),
  k.faqAll,
  k.faqDrafts,
  k.documents(b),
]);
export const useBatchKnowledgeFaqs = scopedMut(api.batchKnowledgeFaqs, (b) => [
  k.faqs(b),
  k.documents(b),
]);

type KnowledgeFaqVersion = NonNullable<KnowledgeFaqDetail['draftVersion']>;

function chunk<T>(items: T[], size = 100): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function summarizeFaqDrafts(
  results: Array<{
    data?: Array<{ documentId: string; draft: KnowledgeFaqVersion | null }> | undefined;
    isSuccess: boolean;
    isError: boolean;
    isFetching: boolean;
  }>,
  chunkIds: string[][],
) {
  const byDocumentId = new Map<string, KnowledgeFaqVersion | null>();
  const missing = new Set<string>();
  results.forEach((result, index) => {
    for (const item of result.data ?? []) byDocumentId.set(item.documentId, item.draft);
    if (result.isSuccess && result.data !== undefined) {
      const returned = new Set(result.data.map((item) => item.documentId));
      for (const id of chunkIds[index] ?? []) if (!returned.has(id)) missing.add(id);
    }
  });
  return {
    byDocumentId,
    missing,
    complete:
      results.length > 0 &&
      missing.size === 0 &&
      results.every((r) => r.isSuccess && !r.isError && !r.isFetching),
    errorCount: results.filter((r) => r.isError).length,
    retrying: results.some((r) => r.isError && r.isFetching),
  };
}

export function useKnowledgeFaqDrafts(documentIds: string[], enabled: boolean) {
  const chunkIds = chunk(documentIds);
  const results = useQueries({
    queries: chunkIds.map((ids) => ({
      queryKey: k.faqDraftList(ids),
      queryFn: () => api.knowledgeFaqDrafts(ids),
      enabled: enabled && ids.length > 0,
      staleTime: 0,
    })),
  });
  return { chunkIds, results };
}

export function summarizeFaqJobs(
  results: Array<{
    data?: { items: Array<{ id: string; status: string }> } | undefined;
    error?: unknown;
    isError: boolean;
    isFetching: boolean;
  }>,
  chunkIds: string[][],
) {
  const byId = new Map<string, string>();
  const missing = new Set<string>();
  let error = false;
  let retrying = false;
  results.forEach((result, index) => {
    for (const job of result.data?.items ?? []) byId.set(job.id, job.status);
    const ids = chunkIds[index] ?? [];
    if (result.isError && isMissingJob(result.error)) {
      for (const id of ids) missing.add(id);
    } else if (!result.isError && result.data !== undefined) {
      const returned = new Set(result.data.items.map((job) => job.id));
      for (const id of ids) if (!returned.has(id)) missing.add(id);
    }
    if (result.isError && !isMissingJob(result.error)) error = true;
    if (result.isError && result.isFetching) retrying = true;
  });
  return {
    statuses: new Map(chunkIds.flat().map((id) => [id, byId.get(id)])),
    missing,
    error,
    retrying,
  };
}

export function useKnowledgeFaqImportJobs(baseId: string, jobIds: string[]) {
  const chunkIds = chunk(jobIds);
  const results = useQueries({
    queries: chunkIds.map((ids) => ({
      queryKey: k.batchJobs(baseId, ids),
      queryFn: () => api.knowledgeJobs(baseId, { ids, limit: ids.length }),
      enabled: ids.length > 0,
      retry: (failureCount: number, error: unknown) => !isMissingJob(error) && failureCount < 1,
      refetchInterval: (query: {
        state: { data?: { items: Array<{ status: string }> } | undefined; error?: unknown };
      }) => {
        if (isMissingJob(query.state.error)) return false;
        const items = query.state.data?.items;
        if (items === undefined) return 2_000;
        return items.every((job) => isTerminalKnowledgeJob(job.status)) ? false : 2_000;
      },
    })),
  });
  return { chunkIds, results };
}

export const useExportKnowledgeFaqs = mut(
  (v: { baseId: string; format: 'json' | 'csv'; version: 'published' | 'draft' }) =>
    api.exportKnowledgeFaqs(v.baseId, v.format, v.version),
);

type FaqTestBody = Parameters<typeof api.testKnowledgeFaqs>[1];
type FaqTestInput = { q: string } & {
  [P in keyof Omit<FaqTestBody, 'q'>]?: FaqTestBody[P] | undefined;
};

export function useKnowledgeFaqTest(baseId: string, o: FaqTestInput) {
  const q = o.q.trim();
  const onlyRecommended = o.onlyRecommended ?? false;
  const faqPriority = o.faqPriority ?? false;
  const faqDirectAnswerThreshold = o.faqDirectAnswerThreshold ?? 0.9;
  return useQ<KnowledgeSearchResponse>(
    [
      ...k.faqs(baseId),
      'test',
      q,
      o.limit ?? 10,
      o.rerank ?? true,
      o.minVectorScore ?? 0.3,
      onlyRecommended,
      faqPriority,
      faqDirectAnswerThreshold,
    ],
    ({ signal }) =>
      api.testKnowledgeFaqs(
        baseId,
        {
          q,
          ...(o.limit === undefined ? {} : { limit: o.limit }),
          ...(o.rerank === undefined ? {} : { rerank: o.rerank }),
          ...(o.minVectorScore === undefined ? {} : { minVectorScore: o.minVectorScore }),
          onlyRecommended,
          faqPriority,
          faqDirectAnswerThreshold,
        },
        signal,
      ),
    { enabled: q.length > 0, staleTime: 10_000 },
  );
}
