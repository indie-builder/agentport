import { KNOWLEDGE_JOB_TIMEOUT_MS, type KnowledgeDocumentVersion, type KnowledgeJob } from '@agentport/shared';
import type * as S from '@agentport/shared';
import { useInfiniteQuery, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';

import { ApiError, type KnowledgeFaqBatchResult, type KnowledgeFaqDetail, nativeRequest } from '../api.js';
import { type ApiClient, rpc } from '../orpc.js';
import * as F from './_factory.js';
import { useDrainPages } from './client.js';
import {
  knowledgeBasePinsQuery,
  knowledgeBaseQuery,
  knowledgeBasesInfiniteQuery,
  knowledgeFoldersQuery,
  knowledgeTagsQuery,
} from './preload.js';

const kr = rpc.knowledge;
const { bases: kb, documents: kd, jobs: kj, faqs: kf, sources: ks, wiki: kw } = kr;
const kc = kr.chunks;
const mp = kr.modelProfiles;
type KB = ApiClient['knowledge'];
type FaqFilter = Omit<Parameters<KB['bases']['faqs']>[0]['query'], 'isRecommended'> & { isRecommended?: boolean };
type FaqBatchInput =
  | {
      action: 'publish';
      importBatchId?: string;
      items: Array<{ documentId: string; versionId: string; expectedVersionId: string | null }>;
    }
  | { action: 'enable' | 'disable' | 'delete'; importBatchId?: never; items: Array<{ documentId: string }> };
type FaqVersion = NonNullable<KnowledgeFaqDetail['draftVersion']>;
type SearchOpts = Partial<Omit<S.KnowledgeSearchQuery, 'q'>> & Pick<S.KnowledgeSearchQuery, 'q'>;
type ImportPkgResult = {
  baseId: string;
  serverId: string;
  counts: Record<'folders' | 'tags' | 'documents' | 'versions' | 'chunks' | 'wikiPages', number>;
};
type PollJob = {
  status: string;
  type?: string;
  createdAt: string;
  updatedAt?: string;
  startedAt?: string | null;
  summaryStatus?: string;
};
type QRes<T> = { data?: T | undefined; error?: unknown; isSuccess?: boolean; isError: boolean; isFetching: boolean };

export const isMissingJob = (e: unknown): boolean => e instanceof ApiError && e.status === 404;
export const isTerminalKnowledgeJob = (s: string | undefined): boolean =>
  s === 'succeeded' || s === 'failed' || s === 'cancelled';
export const knowledgeShouldPoll = (items: readonly PollJob[] | undefined): boolean => {
  const now = Date.now();
  return (items ?? []).some((i) => {
    const active =
      ['pending', 'generating'].includes(i.summaryStatus ?? '') ||
      ['pending', 'queued', 'running', 'processing'].includes(i.status);
    if (!active) return false;
    const win =
      i.type && Object.hasOwn(KNOWLEDGE_JOB_TIMEOUT_MS, i.type)
        ? KNOWLEDGE_JOB_TIMEOUT_MS[i.type as KnowledgeJob['type']]
        : 30 * 60_000;
    return now - new Date(i.startedAt ?? i.updatedAt ?? i.createdAt).getTime() < win;
  });
};

const kp = (...p: unknown[]) => ['knowledge', ...p] as const;
const k = (n: string) => (id: string) => kp(n, id);
export const knowledgeKeys = {
  all: ['knowledge'] as const,
  bases: kp('bases'),
  documents: k('documents'),
  faqs: k('faqs'),
  faq: k('faq'),
  faqDrafts: kp('faq-drafts'),
  jobs: k('jobs'),
  sources: k('sources'),
  sourceRuns: k('source-runs'),
  wikiPages: k('wiki-pages'),
  wikiPage: k('wiki-page'),
  wikiLinks: k('wiki-links'),
};
const K = knowledgeKeys;
const [PINS, PROFILES] = [kp('base-pins'), kp('model-profiles')];
const [kBase, kDoc, kDocV, kMan] = [k('base'), k('document'), k('document-versions'), k('manual')];
const [kChk, kFld, kTag, kGr] = [k('chunks'), k('folders'), k('tags'), k('wiki-graph')];

export const knowledgeJobQuery = (id: string | null) =>
  F.qO(kp('job', id ?? ''), ({ signal }) => kj.get({ params: { jobId: id ?? '' } }, F.sig(signal)), {
    enabled: id !== null,
    retry: (n, e) => !isMissingJob(e) && n < 1,
    refetchInterval: (q) =>
      isTerminalKnowledgeJob(q.state.data?.status) || isMissingJob(q.state.error) ? false : 2_000,
  });

async function findPagedVersion<T extends { id: string }>(
  load: (c: string | undefined) => Promise<{ items: T[]; nextCursor: string | null }>,
  versionId: string,
): Promise<T | null> {
  const seen = new Set<string>();
  for (let c: string | undefined; ;) {
    const p = await load(c);
    const found = p.items.find((i) => i.id === versionId);
    if (found || p.nextCursor === null || seen.has(p.nextCursor)) return found ?? null;
    seen.add(p.nextCursor);
    c = p.nextCursor;
  }
}

const structKeys = (id: string) => [kFld(id), kTag(id), K.documents(id)] as const;
const importKeys = (id: string) => [K.documents(id), K.jobs(id), K.bases] as const;
const docVerKeys = (b: string, d: string) => [kDocV(d), K.documents(b), kMan(d), kDoc(d)] as const;
const chunkKeys = (b: string, d: string) => [kChk(d), kDocV(d), K.documents(b)] as const;
const invGen = (b: string) => (c: Parameters<typeof F.inv>[0], _: unknown, d: string) =>
  Promise.all([kDoc(d), K.documents(b), K.jobs(b)].map((queryKey) => c.invalidateQueries({ queryKey })));
const faqInv = (c: Parameters<typeof F.inv>[0], b: string, d: string) => F.inv(c, K.faqs(b), K.faq(d), K.documents(b));
const wikiInv = (b: string) => (c: Parameters<typeof F.inv>[0], _: unknown, v: { pageId: string }) =>
  F.inv(c, K.wikiPage(v.pageId), K.wikiPages(b), kGr(b));
const bools = <T extends Record<string, boolean | undefined>>(o: T) =>
  Object.fromEntries(Object.entries(o).flatMap(([n, v]) => (v === undefined ? [] : [[n, v ? 'true' : 'false']]))) as {
    [N in keyof T]?: 'true' | 'false';
  };
const chunk = <T>(items: T[], size = 100): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
const addMissing = <T>(m: Set<string>, ids: string[] | undefined, list: T[], idOf: (x: T) => string) => {
  const s = new Set(list.map(idOf));
  for (const id of ids ?? []) if (!s.has(id)) m.add(id);
};
const pollDocs =
  (ms: number) => (q: { state: { data: { pages: Array<{ items: readonly PollJob[] }> } | undefined } }) =>
    knowledgeShouldPoll(q.state.data?.pages.flatMap((p) => p.items)) ? ms : false;
async function runFaqBatch(id: string, body: FaqBatchInput): Promise<KnowledgeFaqBatchResult> {
  const res = (await kb.faqBatch({ params: { id }, body })).body;
  if (!Array.isArray((res as { results?: unknown }).results))
    throw new ApiError(500, '批量操作响应格式不正确，请稍后重试。');
  return res;
}

// --- Bases, Taxonomy, Documents, Chunks & Jobs ---
export const useKnowledgeBases = (enabled = true) =>
  useInfiniteQuery({ ...knowledgeBasesInfiniteQuery, enabled, select: F.flat });
export const useKnowledgeBasePins = (enabled = true) => useQuery({ ...knowledgeBasePinsQuery, enabled });
export const useSetKnowledgeBasePin = F.asIdBodyM('baseId', kb.setPin, [PINS]);
export const useKnowledgeBase = (id: string) => useQuery(knowledgeBaseQuery(id));
export const useKnowledgeBaseSummary = F.idQ(k('base-summary'), kb.summary, {
  staleTime: 0,
  refetchInterval: F.poll(3_000, (d) => knowledgeShouldPoll(d.lastJob ? [d.lastJob] : [])),
});
export const useKnowledgeBaseActivity = (id: string) =>
  F.useQ(
    kp('base-activity', id),
    async ({ signal }) => (await kb.activity({ params: { id }, query: { limit: 20 } }, F.sig(signal))).items,
    F.ST0,
  );
export const useCreateKnowledgeBase = F.bodyM(kb.create, [K.bases]);
export const usePreviewKnowledgeChunks = F.sBodyM(kb.chunkPreview);
export const useDuplicateKnowledgeBase = F.pBM('id', 'baseId', 'body', kb.duplicate, [K.bases]);
export const useUpdateKnowledgeBase = F.pBM('id', 'baseId', 'patch', kb.update, (c, _, v) =>
  F.inv(c, K.bases, kBase(v.baseId)),
);
export const useDeleteKnowledgeBase = F.idM(kb.remove, [K.bases]);
export const useKnowledgeFolders = (id: string) => useQuery(knowledgeFoldersQuery(id));
export const useCreateKnowledgeFolder = F.sBodyM(kb.createFolder, structKeys);
export const useUpdateKnowledgeFolder = F.sPatchM('folderId', kr.folders.update, structKeys);
export const useDeleteKnowledgeFolder = F.sPM('folderId', kr.folders.remove, structKeys);
export const useKnowledgeTags = (id: string) => useQuery(knowledgeTagsQuery(id));
export const useCreateKnowledgeTag = F.sFieldM('name', kb.createTag, structKeys);
export const useRenameKnowledgeTag = F.sPFieldM('tagId', 'name', kr.tags.update, structKeys);
export const useDeleteKnowledgeTag = F.sPM('tagId', kr.tags.remove, structKeys);
export const useKnowledgeDocuments = (id: string, f: Parameters<KB['bases']['documents']>[0]['query']) =>
  F.useIdPage([...K.documents(id), f], id, kb.documents, 50, f, { refetchInterval: pollDocs(3_000) });
export const useKnowledgeImages = (
  id: string,
  f: { q: string; documentId?: string | undefined; sort?: 'newest' | 'document' | undefined },
) =>
  F.useIdPage(kp('images', id, f.q, f.documentId ?? '', f.sort ?? 'newest'), id, kb.images, 50, {
    ...(f.q ? { q: f.q } : {}),
    ...(f.documentId ? { documentId: f.documentId } : {}),
    ...(f.sort ? { sort: f.sort } : {}),
  });
export const useKnowledgeDocument = F.nPQ('documentId', kDoc, kd.get, {
  staleTime: 0,
  refetchInterval: F.poll(3_000, (d) => knowledgeShouldPoll([d])),
});
export const useUploadKnowledgeDocument = F.sBodyM(kb.upload, (id) => [K.documents(id), kFld(id), K.jobs(id), K.bases]);
export const useCreateKnowledgeManualDocument = F.sBodyM(kb.createManual, importKeys);
export const useImportKnowledgeUrl = F.sBodyM(kb.createUrl, importKeys);
export const useExportKnowledgeBase = F.mut((id: string) =>
  nativeRequest<Blob>(`/knowledge/bases/${id}/export`, { responseType: 'blob' }),
);
export const useImportKnowledgeBase = F.mut(
  (body: Blob) => nativeRequest<ImportPkgResult>('/knowledge/bases/import', { method: 'POST', body }),
  [K.bases],
);
export const useUpdateKnowledgeDocument = F.sPatchM('documentId', kd.update, (id) => [K.documents(id)]);
export const useDeleteKnowledgeDocument = F.sPM('documentId', kd.remove, (id) => [K.documents(id), K.wikiPages(id)]);
export const useKnowledgeDocumentChunks = (documentId: string, v: string | null) =>
  F.useCur(
    kp('chunks', documentId, v ?? ''),
    (c, s) => kd.chunks({ params: { documentId }, query: F.cq(c, v ? { versionId: v } : {}) }, F.sig(s)),
    { enabled: v !== null },
  );
export const useKnowledgeVersionDetails = F.nPQ('versionId', k('version-details'), kr.versions.details, F.M1);
export const useKnowledgeMarkdown = (v: string | null) =>
  F.useNat<string>(kp('markdown', v ?? ''), `/knowledge/versions/${v ?? ''}/markdown`, {
    enabled: v !== null,
    ...F.M1,
    responseType: 'text',
  });
const chunkM =
  <V, T>(fn: (x: V, ev: string, d: string) => Promise<T>, jobs?: boolean) =>
  (b: string, d: string, v: string | null) =>
    F.useMut((x: V) => fn(x, v ?? '', d), jobs ? [...chunkKeys(b, d), K.jobs(b)] : chunkKeys(b, d));
export const useUpdateKnowledgeChunk = chunkM(
  (x: { chunkId: string; patch: { content?: string; heading?: string | null; enabled?: boolean } }, ev) =>
    kc.update({ params: { chunkId: x.chunkId }, body: { ...x.patch, expectedVersionId: ev } }),
  true,
);
export const useCreateKnowledgeChunk = chunkM(
  (x: { content: string; heading?: string | null }, ev, documentId) =>
    kd.createChunk({ params: { documentId }, body: { ...x, expectedVersionId: ev } }),
  true,
);
export const useDeleteKnowledgeChunk = chunkM((chunkId: string, ev) =>
  kc.remove({ params: { chunkId }, body: { expectedVersionId: ev } }),
);
export const useReprocessKnowledgeDocument = (b: string) =>
  F.useMut(
    (input: string | { documentId: string; overrides?: S.KnowledgeProcessOverrides | undefined }) => {
      const documentId = typeof input === 'string' ? input : input.documentId;
      const overrides = typeof input === 'string' ? undefined : input.overrides;
      return kd.reprocess({
        params: { documentId },
        body: { confirmOverwriteManualChunks: true, ...(overrides ? { overrides } : {}) },
      });
    },
    [K.documents(b), K.jobs(b)],
  );
export const useGenerateKnowledgeDocumentSummary = F.sPM('documentId', kd.summary, invGen);
export const useGenerateKnowledgeDocumentTags = F.sPM('documentId', kd.tagsGenerate, invGen);
export const useKnowledgeDocumentDiff = (
  d: string,
  q: { fromVersionId: string; toVersionId: string },
  enabled = true,
) =>
  F.useQ(
    kp('document-diff', d, q.fromVersionId, q.toVersionId),
    ({ signal }) => kd.diff({ params: { documentId: d }, query: q }, F.sig(signal)),
    { enabled, ...F.M1 },
  );
export const useDownloadKnowledgeDocuments = (id: string) =>
  F.useMut((documentIds: string[]) =>
    nativeRequest<Blob>(`/knowledge/bases/${id}/documents/download`, {
      method: 'POST',
      body: { documentIds },
      responseType: 'blob',
    }),
  );
export function useKnowledgeDocumentVersions(id: string | null) {
  const query = F.useCur(
    kDocV(id ?? ''),
    (c, s) => kd.versions({ params: { documentId: id ?? '' }, query: F.cq(c) }, F.sig(s)),
    { enabled: id !== null },
  );
  useDrainPages(query);
  return { ...query, versions: query.data?.pages.flatMap((p) => p.items) ?? [] };
}
const docVerAct = (fn: typeof kd.rollback, extra?: (b: string, d: string) => readonly F.QKey[]) => (b: string) =>
  F.useMut(
    ({ documentId, ...body }: { documentId: string; versionId: string; expectedVersionId: string | null }) =>
      fn({ params: { documentId }, body }),
    (c, _, v) => F.inv(c, ...docVerKeys(b, v.documentId), ...(extra?.(b, v.documentId) ?? [])),
  );
export const useRollbackKnowledgeDocument = docVerAct(kd.rollback, (_, d) => [kChk(d)]);
export const useKnowledgeDocumentManual = F.nPQ('documentId', kMan, kd.manual, F.ST0);
export const useSaveKnowledgeDocumentManual = (b: string) =>
  F.useMut(
    ({ documentId, ...body }: { documentId: string } & Parameters<KB['documents']['saveManual']>[0]['body']) =>
      kd.saveManual({ params: { documentId }, body }),
    (c, _, v) => F.inv(c, ...docVerKeys(b, v.documentId), K.jobs(b)),
  );
export const usePublishKnowledgeDocumentVersion = docVerAct(kd.publish);
export const useBatchKnowledgeDocuments = F.sBodyM(kb.batch, (id) => [...structKeys(id), K.jobs(id), K.faqs(id)]);
export const useKnowledgeJobs = (baseId: string, f: { documentId?: string } = {}) =>
  F.usePage(
    [...K.jobs(baseId), f],
    kj.list,
    0,
    { baseId, ...(f.documentId ? { documentId: f.documentId } : {}) },
    { refetchInterval: pollDocs(2_000), select: F.flat },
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
    (body: { documentIds?: string[]; chunksOnly?: boolean; confirmOverwriteManualChunks?: boolean } = {}) =>
      kb.rebuild({ params: { id }, body }),
    [K.all],
  );
export const useKnowledgeOriginalBlob = (v: string, enabled = true) =>
  F.useNat<Blob>(kp('original', v), `/knowledge/versions/${v}/content`, { enabled, ...F.M1, responseType: 'blob' });
export const useKnowledgeFaqCitationVersion = (d: string, v: string, enabled: boolean) =>
  F.useQ<KnowledgeDocumentVersion | null>(
    kp('faq-citation-version', d, v),
    ({ signal }) =>
      findPagedVersion((c) => kd.versions({ params: { documentId: d }, query: F.cq(c) }, F.sig(signal)), v),
    { enabled, ...F.M1 },
  );

// --- FAQs ---
export const useKnowledgeFaqs = (id: string, { isRecommended: rec, ...rest }: FaqFilter) =>
  F.useIdPage([...K.faqs(id), { ...rest, ...F.def({ isRecommended: rec }) }], id, kb.faqs, 50, {
    ...rest,
    ...bools({ isRecommended: rec }),
  });
export const useKnowledgeFaq = F.nPQ('documentId', K.faq, kf.get, F.ST0);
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
    ({ documentId, ...body }: { documentId: string; versionId: string; expectedVersionId: string | null }) =>
      kf.publish({ params: { documentId }, body }),
    (c, _, v) => faqInv(c, b, v.documentId),
  );
export const useSetKnowledgeFaqStatus = F.sPFieldM(
  'documentId',
  'enabled',
  kf.status,
  (b) => (c, _, v) => faqInv(c, b, v.documentId),
);
export const useDeleteKnowledgeFaq = F.sPM('documentId', kf.remove, (b) => [K.faqs(b)]);
export const useImportKnowledgeFaqs = (id: string) =>
  F.useMut(
    async (body: S.KnowledgeFaqImportInput) => (await kb.importFaqs({ params: { id }, body })).body,
    [K.faqs(id), K.jobs(id)],
  );
export const usePublishKnowledgeFaqBatch = (id: string) =>
  F.useMut(
    (body: FaqBatchInput) => runFaqBatch(id, body),
    [K.faqs(id), K.jobs(id), kp('faq'), K.faqDrafts, K.documents(id)],
  );
export const useBatchKnowledgeFaqs = (id: string) =>
  F.useMut((body: FaqBatchInput) => runFaqBatch(id, body), [K.faqs(id), K.documents(id)]);

export function summarizeFaqDrafts(
  results: Array<QRes<Array<{ documentId: string; draft: FaqVersion | null }>>>,
  chunkIds: string[][],
) {
  const byDocumentId = new Map<string, FaqVersion | null>();
  const missing = new Set<string>();
  results.forEach((r, i) => {
    for (const x of r.data ?? []) byDocumentId.set(x.documentId, x.draft);
    if (r.isSuccess && r.data !== undefined) addMissing(missing, chunkIds[i], r.data, (x) => x.documentId);
  });
  return {
    byDocumentId,
    missing,
    complete:
      results.length > 0 && missing.size === 0 && results.every((r) => r.isSuccess && !r.isError && !r.isFetching),
    errorCount: results.filter((r) => r.isError).length,
    retrying: results.some((r) => r.isError && r.isFetching),
  };
}
export function useKnowledgeFaqDrafts(documentIds: string[], enabled: boolean) {
  const chunkIds = chunk(documentIds);
  const queries = chunkIds.map((ids) => ({
    queryKey: kp('faq-drafts', ...ids),
    queryFn: ({ signal }: { signal: AbortSignal }) => kf.drafts({ body: { documentIds: ids } }, F.sig(signal)),
    enabled: enabled && ids.length > 0,
    staleTime: 0,
  }));
  return { chunkIds, results: useQueries({ queries }) };
}
export function summarizeFaqJobs(
  results: Array<QRes<{ items: Array<{ id: string; status: string }> }>>,
  chunkIds: string[][],
) {
  const byId = new Map<string, string>();
  const missing = new Set<string>();
  results.forEach((r, i) => {
    for (const j of r.data?.items ?? []) byId.set(j.id, j.status);
    if (r.isError && isMissingJob(r.error)) chunkIds[i]?.forEach((id) => missing.add(id));
    else if (!r.isError && r.data !== undefined) addMissing(missing, chunkIds[i], r.data.items, (j) => j.id);
  });
  return {
    statuses: new Map(chunkIds.flat().map((id) => [id, byId.get(id)])),
    missing,
    error: results.some((r) => r.isError && !isMissingJob(r.error)),
    retrying: results.some((r) => r.isError && r.isFetching),
  };
}
export function useKnowledgeFaqImportJobs(baseId: string, jobIds: string[]) {
  const chunkIds = chunk(jobIds);
  const queries = chunkIds.map((ids) => ({
    queryKey: kp('jobs', 'batch', baseId, ...ids),
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      kj.list({ query: { baseId, ids, limit: ids.length } }, F.sig(signal)),
    enabled: ids.length > 0,
    retry: (n: number, e: unknown) => !isMissingJob(e) && n < 1,
    refetchInterval: (q: { state: { data?: { items: Array<{ status: string }> } | undefined; error?: unknown } }) =>
      isMissingJob(q.state.error) || q.state.data?.items.every((j) => isTerminalKnowledgeJob(j.status)) ? false : 2_000,
  }));
  return { chunkIds, results: useQueries({ queries }) };
}
export const useExportKnowledgeFaqs = F.mut(
  (v: { baseId: string; format: 'json' | 'csv'; version: 'published' | 'draft' }) =>
    nativeRequest<Blob>(`/knowledge/bases/${v.baseId}/faqs/export?format=${v.format}&version=${v.version}`, {
      responseType: 'blob',
    }),
);
export function useKnowledgeFaqTest(
  id: string,
  o: { q: string } & F.Opt<Omit<Parameters<KB['bases']['testFaqs']>[0]['body'], 'q'>>,
) {
  const q = o.q.trim();
  const body = { onlyRecommended: false, faqPriority: false, faqDirectAnswerThreshold: 0.9, ...F.def(o), q };
  const key = [
    ...K.faqs(id),
    'test',
    { ...body, limit: o.limit ?? 10, rerank: o.rerank ?? true, minVectorScore: o.minVectorScore ?? 0.3 },
  ];
  return F.useQ(key, ({ signal }) => kb.testFaqs({ params: { id }, body }, F.sig(signal)), {
    enabled: q.length > 0,
    staleTime: 10_000,
  });
}

// --- Search, Sources, Wiki & Model Profiles ---
export function useKnowledgeSearch(id: string, o: SearchOpts) {
  const { rerank, onlyRecommended, faqPriority, diagnostics, folders, tags, kinds, ...rest } = o;
  const q = o.q.trim();
  const query = {
    folders,
    tags,
    kinds,
    ...F.def({ ...rest, q }),
    ...bools({ rerank, onlyRecommended, faqPriority, diagnostics }),
  };
  return F.useQ(kp('search', id, { ...o, q }), ({ signal }) => kb.search({ params: { id }, query }, F.sig(signal)), {
    enabled: q.length > 0,
    staleTime: 10_000,
  });
}
export const useEvaluateKnowledgeRetrieval = F.sBodyM(kb.evaluate);
export const useKnowledgeSources = F.idFlatQ(K.sources, kb.sources);
export const useCreateKnowledgeSource = F.sBodyM(kb.createSource, (id) => [K.sources(id)]);
export const useDeleteKnowledgeSource = (id: string) =>
  F.useMut(
    ({ sourceId, documents }: { sourceId: string; documents: 'keep' | 'delete' }) =>
      ks.remove({ params: { sourceId }, query: { documents } }),
    [K.sources(id), K.documents(id)],
  );
export const useUpdateKnowledgeSource = F.sPatchM('sourceId', ks.update, (id) => [
  K.sources(id),
  K.documents(id),
  K.wikiPages(id),
  K.faqs(id),
]);
export const useTestKnowledgeSource = F.pM('sourceId', ks.test);
export const useKnowledgeSyncItems = (sId: string | null, rId: string | null, status?: 'failed' | 'skipped') =>
  F.useCur(
    kp('sync-items', sId ?? '', rId ?? '', status ?? 'all'),
    (c, s) =>
      ks.runItems(
        { params: { sourceId: sId ?? '', syncRunId: rId ?? '' }, query: F.cq(c, status ? { status } : {}) },
        F.sig(s),
      ),
    { enabled: sId !== null && rId !== null },
  );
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
    ({ signal }) => ks.runs({ params: { sourceId: sourceId ?? '' }, query: {} }, F.sig(signal)),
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
      F.inv(client, kp('sync-items', sourceId ?? '', run.id));
    }
  }, [client, sourceId, q.data]);
  return q;
}
export const useKnowledgeWikiPages = F.idFlatQ(K.wikiPages, kb.wikiPages);
export const useKnowledgeWikiPage = (id: string | null) =>
  F.useQ(K.wikiPage(id ?? ''), ({ signal }) => kw.get({ params: { pageId: id ?? '' }, query: {} }, F.sig(signal)), {
    enabled: id !== null,
    staleTime: 0,
  });
export const useLoadOlderKnowledgeWikiVersions = F.mut(({ pageId, cursor }: { pageId: string; cursor: string }) =>
  kw.versions({ params: { pageId }, query: { cursor } }),
);
export const useCreateKnowledgeWikiPage = F.sBodyM(kb.createWikiPage, (id) => [K.wikiPages(id), kGr(id)]);
export const useSaveKnowledgeWikiPage = F.sPatchM('pageId', kw.update, wikiInv);
export const useKnowledgeWikiGraph = (id: string, enabled = true) =>
  F.useQ(kGr(id), ({ signal }) => kb.wikiGraph({ params: { id } }, F.sig(signal)), { enabled, staleTime: 30_000 });
export const useKnowledgeWikiLinks = F.nPQ('pageId', K.wikiLinks, kw.links, { staleTime: 5_000 });
export const useKnowledgeWikiDiff = (p: string | null, f: string | null, t: string | null) =>
  F.useQ(
    kp('wiki-diff', p ?? '', f ?? '', t ?? ''),
    ({ signal }) =>
      kw.diff({ params: { pageId: p ?? '' }, query: { fromVersionId: f ?? '', toVersionId: t ?? '' } }, F.sig(signal)),
    { enabled: p !== null && f !== null && t !== null, ...F.M1 },
  );
export const useGenerateKnowledgeWikiPage = F.mut(({ pageId, instruction }: { pageId: string; instruction?: string }) =>
  kw.generate({ params: { pageId }, body: F.def({ instruction }) }),
);
export const useRollbackKnowledgeWikiPage = F.sPFieldM('pageId', 'versionId', kw.rollback, wikiInv);
export const usePublishKnowledgeWikiVersion = F.sPFieldM('pageId', 'versionId', kw.publish, wikiInv);
export const useKnowledgeWikiCitationVersion = (pageId: string, versionId: string) =>
  F.useQ(
    kp('wiki-citation-version', pageId, versionId),
    ({ signal }) =>
      findPagedVersion((c) => kw.versions({ params: { pageId }, query: F.cq(c) }, F.sig(signal)), versionId),
    F.M1,
  );
export const useKnowledgeModelProfiles = () =>
  F.useQ(
    PROFILES,
    async ({ signal }) => (await mp.list({ query: {} }, F.sig(signal))).flatMap((p) => ('endpointUrl' in p ? [p] : [])),
    F.M1,
  );
export const useKnowledgeModelProfileSelections = () =>
  F.useQ(
    [...PROFILES, 'selection'],
    async ({ signal }) =>
      (await mp.list({ query: { view: 'selection' } }, F.sig(signal))).flatMap((p) =>
        'supportsImageVectors' in p ? [p] : [],
      ),
    F.M1,
  );
export const useCreateKnowledgeModelProfile = F.bodyM(mp.create, [PROFILES]);
export const useUpdateKnowledgeModelProfile = F.pBM('profileId', 'id', 'patch', mp.update, [K.all]);
export const useDeleteKnowledgeModelProfile = F.pM('profileId', mp.remove, [K.all]);
export const useTestKnowledgeModelProfile = F.pM('profileId', mp.test);
