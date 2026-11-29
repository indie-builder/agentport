import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { api, type KnowledgeSearchOptions } from '../api.js';
import { flatQ, idQ, mut, pairMut, qry, scopedMut, useCursor, useQ } from './client.js';
import {
  findPagedVersion,
  isTerminalKnowledgeJob,
  knowledgeKeys as k,
  knowledgeShouldPoll,
} from './knowledge-shared.js';

// model profiles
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

// search & retrieval evaluation
export function useKnowledgeSearch(baseId: string, options: KnowledgeSearchOptions) {
  const term = options.q.trim();
  return useQ(
    k.search(baseId, { ...options, q: term }),
    ({ signal }) => api.knowledgeSearch(baseId, { ...options, q: term }, signal),
    { enabled: term.length > 0, staleTime: 10_000 },
  );
}
export const useEvaluateKnowledgeRetrieval = scopedMut(api.evaluateKnowledgeRetrieval);

// sources
export const useKnowledgeSources = (b: string) =>
  flatQ(k.sources(b), (c) => api.knowledgeSources(b, c))();
export const useCreateKnowledgeSource = scopedMut(api.createKnowledgeSource, (b) => [k.sources(b)]);
export const useDeleteKnowledgeSource = (b: string) =>
  pairMut('sourceId', 'documents', api.deleteKnowledgeSource, [k.sources(b), k.documents(b)])();
export const useUpdateKnowledgeSource = (b: string) =>
  pairMut('sourceId', 'patch', api.updateKnowledgeSource, [
    k.sources(b),
    k.documents(b),
    k.wikiPages(b),
    k.faqs(b),
  ])();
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
export const useSyncKnowledgeSource = (b: string) =>
  mut(api.syncKnowledgeSource, (_r, sId) => [k.sourceRuns(sId), k.sources(b), k.jobs(b)])();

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

// wiki
const wikiPageKeys = (b: string) => (_d: unknown, v: { pageId: string }) => [
  k.wikiPage(v.pageId),
  k.wikiPages(b),
  k.wikiGraph(b),
];
export const useKnowledgeWikiPages = (b: string) =>
  flatQ(k.wikiPages(b), (c) => api.knowledgeWikiPages(b, c))();
export const useKnowledgeWikiPage = (id: string | null) =>
  idQ(k.wikiPage, api.knowledgeWikiPage, { staleTime: 0 })(id);
export const useLoadOlderKnowledgeWikiVersions = pairMut(
  'pageId',
  'cursor',
  api.knowledgeWikiVersions,
);
export const useCreateKnowledgeWikiPage = scopedMut(api.createKnowledgeWikiPage, (b) => [
  k.wikiPages(b),
  k.wikiGraph(b),
]);
export const useSaveKnowledgeWikiPage = (b: string) =>
  pairMut('pageId', 'patch', api.updateKnowledgeWikiPage, wikiPageKeys(b))();
export const useKnowledgeWikiGraph = (b: string, enabled = true) =>
  useQ(k.wikiGraph(b), () => api.knowledgeWikiGraph(b), { enabled, staleTime: 30_000 });
export const useKnowledgeWikiLinks = (id: string | null) =>
  idQ(k.wikiLinks, api.knowledgeWikiLinks, { staleTime: 5_000 })(id);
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
export const useRollbackKnowledgeWikiPage = (b: string) =>
  pairMut('pageId', 'versionId', api.rollbackKnowledgeWikiPage, wikiPageKeys(b))();
export const usePublishKnowledgeWikiVersion = (b: string) =>
  pairMut('pageId', 'versionId', api.publishKnowledgeWikiVersion, wikiPageKeys(b))();
export const useKnowledgeWikiCitationVersion = (pageId: string, versionId: string) =>
  useQ(
    k.wikiCitationVersion(pageId, versionId),
    () => findPagedVersion((c) => api.knowledgeWikiVersions(pageId, c), versionId),
    { staleTime: 60_000 },
  );
