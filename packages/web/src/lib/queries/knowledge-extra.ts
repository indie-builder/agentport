import type * as S from '@agentport/shared';
import { useQueries, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import {
  ApiError,
  type KnowledgeFaqBatchResult,
  type KnowledgeFaqDetail,
  type KnowledgeSearchOptions,
  nativeRequest,
} from '../api.js';
import { type ApiClient, rpc } from '../orpc.js';
import * as F from './_factory.js';
import { useCursorList } from './client.js';
import {
  boolParam,
  findPagedVersion,
  isMissingJob,
  isTerminalKnowledgeJob,
  knowledgeKeys as K,
  knowledgeShouldPoll,
} from './knowledge-docs.js';

const kb = rpc.knowledge.bases;
const kf = rpc.knowledge.faqs;
const ks = rpc.knowledge.sources;
const kw = rpc.knowledge.wiki;
const mp = rpc.knowledge.modelProfiles;
type KB = ApiClient['knowledge'];
type FaqFilter = Omit<Parameters<KB['bases']['faqs']>[0]['query'], 'isRecommended'> & {
  isRecommended?: boolean;
};
type FaqBatchInput =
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
type FaqVersion = NonNullable<KnowledgeFaqDetail['draftVersion']>;
type ProfilePatch = Parameters<KB['modelProfiles']['update']>[0]['body'];

const faqInv = (c: Parameters<typeof F.inv>[0], b: string, d: string) =>
  F.inv(c, K.faqs(b), K.faq(d), K.documents(b));
const wikiInv =
  (b: string) => (c: Parameters<typeof F.inv>[0], _: unknown, v: { pageId: string }) =>
    F.inv(c, K.wikiPage(v.pageId), K.wikiPages(b), K.wikiGraph(b));

async function runFaqBatch(id: string, body: FaqBatchInput): Promise<KnowledgeFaqBatchResult> {
  const res = (await kb.faqBatch({ params: { id }, body })).body;
  if (!Array.isArray((res as { results?: unknown }).results))
    throw new ApiError(500, '批量操作响应格式不正确，请稍后重试。');
  return res;
}
const chunk = <T>(items: T[], size = 100): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

// --- FAQs ---
export const useKnowledgeFaqs = (id: string, filter: FaqFilter) =>
  useCursorList({
    queryKey: [...K.faqs(id), filter],
    queryFn: (c, s) => {
      const { isRecommended, ...rest } = filter;
      return kb.faqs(
        {
          params: { id },
          query: F.pg(50, c, {
            ...rest,
            ...(isRecommended === undefined ? {} : { isRecommended: boolParam(isRecommended) }),
          }),
        },
        F.sig(s),
      );
    },
  });
export const useKnowledgeFaq = F.nPQ('documentId', (id) => K.faq(id ?? ''), kf.get, {
  staleTime: 0,
});
export const useCreateKnowledgeFaq = F.sBodyM(kb.createFaq, (id) => [K.faqs(id), K.jobs(id)]);
export const useUpdateKnowledgeFaq = (b: string) =>
  F.useMut(
    (v: { documentId: string } & Parameters<KB['faqs']['update']>[0]['body']) =>
      kf.update({ params: { documentId: v.documentId }, body: v }),
    (c, _, v) => {
      faqInv(c, b, v.documentId);
      F.inv(c, K.jobs(b));
    },
  );
export const usePublishKnowledgeFaq = (b: string) =>
  F.useMut(
    ({
      documentId,
      ...body
    }: {
      documentId: string;
      versionId: string;
      expectedVersionId: string | null;
    }) => kf.publish({ params: { documentId }, body }),
    (c, _, v) => faqInv(c, b, v.documentId),
  );
export const useSetKnowledgeFaqStatus = F.sPFieldM(
  'documentId',
  'enabled',
  kf.status,
  (b) => (c, _, v) => faqInv(c, b, v.documentId),
);
export const useDeleteKnowledgeFaq = F.sPM('documentId', kf.remove, (b) => [K.faqs(b)], true);
export const useImportKnowledgeFaqs = (id: string) =>
  F.useMut(
    async (body: S.KnowledgeFaqImportInput) => (await kb.importFaqs({ params: { id }, body })).body,
    [K.faqs(id), K.jobs(id)],
  );
export const usePublishKnowledgeFaqBatch = (id: string) =>
  F.useMut(
    (body: FaqBatchInput) => runFaqBatch(id, body),
    [K.faqs(id), K.jobs(id), K.faqAll, K.faqDrafts, K.documents(id)],
  );
export const useBatchKnowledgeFaqs = (id: string) =>
  F.useMut((body: FaqBatchInput) => runFaqBatch(id, body), [K.faqs(id), K.documents(id)]);

export function summarizeFaqDrafts(
  results: Array<{
    data?: Array<{ documentId: string; draft: FaqVersion | null }> | undefined;
    isSuccess: boolean;
    isError: boolean;
    isFetching: boolean;
  }>,
  chunkIds: string[][],
) {
  const byDocumentId = new Map<string, FaqVersion | null>();
  const missing = new Set<string>();
  results.forEach((r, i) => {
    for (const item of r.data ?? []) byDocumentId.set(item.documentId, item.draft);
    if (r.isSuccess && r.data !== undefined) {
      const got = new Set(r.data.map((x) => x.documentId));
      for (const id of chunkIds[i] ?? []) if (!got.has(id)) missing.add(id);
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
      queryKey: K.faqDraftList(ids),
      queryFn: () => kf.drafts({ body: { documentIds: ids } }),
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
  results.forEach((r, i) => {
    for (const j of r.data?.items ?? []) byId.set(j.id, j.status);
    const ids = chunkIds[i] ?? [];
    if (r.isError && isMissingJob(r.error)) for (const id of ids) missing.add(id);
    else if (!r.isError && r.data !== undefined) {
      const got = new Set(r.data.items.map((j) => j.id));
      for (const id of ids) if (!got.has(id)) missing.add(id);
    }
    if (r.isError && !isMissingJob(r.error)) error = true;
    if (r.isError && r.isFetching) retrying = true;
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
      queryKey: K.batchJobs(baseId, ids),
      queryFn: () => rpc.knowledge.jobs.list({ query: { baseId, ids, limit: ids.length } }),
      enabled: ids.length > 0,
      retry: (n: number, e: unknown) => !isMissingJob(e) && n < 1,
      refetchInterval: (q: {
        state: { data?: { items: Array<{ status: string }> } | undefined; error?: unknown };
      }) =>
        isMissingJob(q.state.error) ||
        q.state.data?.items.every((j) => isTerminalKnowledgeJob(j.status))
          ? false
          : 2_000,
    })),
  });
  return { chunkIds, results };
}
export const useExportKnowledgeFaqs = F.mut(
  (v: { baseId: string; format: 'json' | 'csv'; version: 'published' | 'draft' }) =>
    nativeRequest<Blob>(
      `/knowledge/bases/${v.baseId}/faqs/export?format=${v.format}&version=${v.version}`,
      { responseType: 'blob' },
    ),
);
export function useKnowledgeFaqTest(
  id: string,
  o: {
    q: string;
    limit?: number | undefined;
    rerank?: boolean | undefined;
    minVectorScore?: number | undefined;
    onlyRecommended?: boolean | undefined;
    faqPriority?: boolean | undefined;
    faqDirectAnswerThreshold?: number | undefined;
  },
) {
  const q = o.q.trim();
  return F.useQ(
    [
      ...K.faqs(id),
      'test',
      q,
      o.limit ?? 10,
      o.rerank ?? true,
      o.minVectorScore ?? 0.3,
      o.onlyRecommended ?? false,
      o.faqPriority ?? false,
      o.faqDirectAnswerThreshold ?? 0.9,
    ],
    ({ signal }) =>
      kb.testFaqs(
        {
          params: { id },
          body: {
            q,
            ...(o.limit === undefined ? {} : { limit: o.limit }),
            ...(o.rerank === undefined ? {} : { rerank: o.rerank }),
            ...(o.minVectorScore === undefined ? {} : { minVectorScore: o.minVectorScore }),
            onlyRecommended: o.onlyRecommended ?? false,
            faqPriority: o.faqPriority ?? false,
            faqDirectAnswerThreshold: o.faqDirectAnswerThreshold ?? 0.9,
          },
        },
        F.sig(signal),
      ),
    { enabled: q.length > 0, staleTime: 10_000 },
  );
}

// --- Search, Sources, Wiki & Model Profiles ---
export function useKnowledgeSearch(id: string, o: KnowledgeSearchOptions) {
  const q = o.q.trim();
  const bp = <K extends string>(k: K, v: boolean | undefined) =>
    v === undefined ? {} : { [k]: boolParam(v) };
  return F.useQ(
    K.search(id, { ...o, q }),
    ({ signal }) =>
      kb.search(
        {
          params: { id },
          query: {
            q,
            ...(o.limit === undefined ? {} : { limit: o.limit }),
            folders: o.folders,
            tags: o.tags,
            kinds: o.kinds,
            ...(o.minVectorScore === undefined ? {} : { minVectorScore: o.minVectorScore }),
            ...(o.faqDirectAnswerThreshold === undefined
              ? {}
              : { faqDirectAnswerThreshold: o.faqDirectAnswerThreshold }),
            ...bp('rerank', o.rerank),
            ...bp('onlyRecommended', o.onlyRecommended),
            ...bp('faqPriority', o.faqPriority),
            ...bp('diagnostics', o.diagnostics),
          },
        },
        F.sig(signal),
      ),
    { enabled: q.length > 0, staleTime: 10_000 },
  );
}
export const useEvaluateKnowledgeRetrieval = F.sBodyM(kb.evaluate);
export const useKnowledgeSources = F.idFlatQ(K.sources, kb.sources);
export const useCreateKnowledgeSource = F.sBodyM(kb.createSource, (id) => [K.sources(id)]);
export const useDeleteKnowledgeSource = (id: string) =>
  F.useMut(
    async (v: { sourceId: string; documents: 'keep' | 'delete' }) => {
      await ks.remove({ params: { sourceId: v.sourceId }, query: { documents: v.documents } });
    },
    [K.sources(id), K.documents(id)],
  );
export const useUpdateKnowledgeSource = F.sPatchM('sourceId', ks.update, (id) => [
  K.sources(id),
  K.documents(id),
  K.wikiPages(id),
  K.faqs(id),
]);
export const useTestKnowledgeSource = F.pM('sourceId', ks.test);
export const useKnowledgeSyncItems = (
  sourceId: string | null,
  syncRunId: string | null,
  status?: 'failed' | 'skipped',
) =>
  useCursorList({
    queryKey: K.syncItems(sourceId ?? '', syncRunId ?? '', status),
    queryFn: (c) =>
      ks.runItems({
        params: { sourceId: sourceId ?? '', syncRunId: syncRunId ?? '' },
        query: { ...(status ? { status } : {}), ...(c ? { cursor: c } : {}) },
      }),
    enabled: sourceId !== null && syncRunId !== null,
  });
export const useSyncKnowledgeSource = F.sPM(
  'sourceId',
  ks.sync,
  (id) => (c, _, sid) => F.inv(c, K.sourceRuns(sid), K.sources(id), K.jobs(id)),
);
export function useKnowledgeSourceRuns(sourceId: string | null) {
  const client = useQueryClient();
  const settled = useRef(new Set<string>());
  const q = F.useQ(
    K.sourceRuns(sourceId ?? ''),
    () => ks.runs({ params: { sourceId: sourceId ?? '' }, query: {} }),
    {
      enabled: sourceId !== null,
      select: (p) => p.items,
      refetchInterval: (st) => (knowledgeShouldPoll(st.state.data?.items) ? 2_000 : false),
    },
  );
  useEffect(() => {
    for (const run of q.data ?? []) {
      if (!isTerminalKnowledgeJob(run.status) || settled.current.has(run.id)) continue;
      settled.current.add(run.id);
      F.inv(client, K.syncItemsAll(sourceId ?? '', run.id));
    }
  }, [client, sourceId, q.data]);
  return q;
}
export const useKnowledgeWikiPages = F.idFlatQ(K.wikiPages, kb.wikiPages);
export const useKnowledgeWikiPage = (id: string | null) =>
  F.useQ(K.wikiPage(id ?? ''), () => kw.get({ params: { pageId: id ?? '' }, query: {} }), {
    enabled: id !== null,
    staleTime: 0,
  });
export const useLoadOlderKnowledgeWikiVersions = F.mut((v: { pageId: string; cursor: string }) =>
  kw.versions({ params: { pageId: v.pageId }, query: { cursor: v.cursor } }),
);
export const useCreateKnowledgeWikiPage = F.sBodyM(kb.createWikiPage, (id) => [
  K.wikiPages(id),
  K.wikiGraph(id),
]);
export const useSaveKnowledgeWikiPage = F.sPatchM('pageId', kw.update, wikiInv);
export const useKnowledgeWikiGraph = (id: string, enabled = true) =>
  F.useQ(K.wikiGraph(id), () => kb.wikiGraph({ params: { id } }), { enabled, staleTime: 30_000 });
export const useKnowledgeWikiLinks = F.nPQ('pageId', (id) => K.wikiLinks(id ?? ''), kw.links, {
  staleTime: 5_000,
});
export const useKnowledgeWikiDiff = (p: string | null, f: string | null, t: string | null) =>
  F.useQ(
    K.wikiDiff(p ?? '', f ?? '', t ?? ''),
    () =>
      kw.diff({
        params: { pageId: p ?? '' },
        query: { fromVersionId: f ?? '', toVersionId: t ?? '' },
      }),
    { enabled: p !== null && f !== null && t !== null, staleTime: 60_000 },
  );
export const useGenerateKnowledgeWikiPage = F.mut((v: { pageId: string; instruction?: string }) =>
  kw.generate({
    params: { pageId: v.pageId },
    body: v.instruction ? { instruction: v.instruction } : {},
  }),
);
export const useRollbackKnowledgeWikiPage = F.sPFieldM('pageId', 'versionId', kw.rollback, wikiInv);
export const usePublishKnowledgeWikiVersion = F.sPFieldM(
  'pageId',
  'versionId',
  kw.publish,
  wikiInv,
);
export const useKnowledgeWikiCitationVersion = (pageId: string, versionId: string) =>
  F.useQ(
    K.wikiCitationVersion(pageId, versionId),
    () =>
      findPagedVersion(
        (c) => kw.versions({ params: { pageId }, query: c ? { cursor: c } : {} }),
        versionId,
      ),
    { staleTime: 60_000 },
  );
export const useKnowledgeModelProfiles = () =>
  F.useQ(
    K.profiles,
    async () => (await mp.list({ query: {} })).flatMap((p) => ('endpointUrl' in p ? [p] : [])),
    { staleTime: 60_000 },
  );
export const useKnowledgeModelProfileSelections = () =>
  F.useQ(
    K.profileSelections,
    async () =>
      (await mp.list({ query: { view: 'selection' } })).flatMap((p) =>
        'supportsImageVectors' in p ? [p] : [],
      ),
    { staleTime: 60_000 },
  );
export const useCreateKnowledgeModelProfile = F.bodyM(mp.create, [K.profiles]);
export const useUpdateKnowledgeModelProfile = F.mut(
  (v: { id: string; patch: ProfilePatch }) =>
    mp.update({ params: { profileId: v.id }, body: v.patch }),
  [K.all],
);
export const useDeleteKnowledgeModelProfile = F.mut(
  async (profileId: string) => {
    await mp.remove({ params: { profileId } });
  },
  [K.all],
);
export const useTestKnowledgeModelProfile = F.pM('profileId', mp.test);
