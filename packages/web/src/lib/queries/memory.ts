import type {
  AgentMemoryAssembly,
  AgentMemoryOverview,
  CreateMemoryReviewInput,
  MemoryChange,
  MemoryFileContent,
  MemoryFileList,
  MemoryReview,
  MemoryReviewTarget,
} from '@agentport/shared';
import { queryOptions, useQuery } from '@tanstack/react-query';
import { api } from '../api.js';
import { agentKeys } from './agents.js';
import { idQ, mut, pairMut, qry, scopedMut, useCursor, useMut } from './client.js';

const amk = {
  list: (...ids: [] | [string]) => ['agent-memory', ...ids] as const,
  file: (...parts: [] | [string] | [string, string]) => ['agent-memory-file', ...parts] as const,
  overview: (id: string) => ['agent-memory', id, 'overview'] as const,
  assembly: (id: string) => ['agent-memory', id, 'assembly'] as const,
};
const mk = {
  personal: ['personal-memory'] as const,
  versions: (target: MemoryReviewTarget) => ['memory-versions', target] as const,
  versionsAll: ['memory-versions'] as const,
  reviews: (agentId: string | null) => ['memory-reviews', agentId] as const,
  reviewsAll: ['memory-reviews'] as const,
  review: (runId: string) => ['memory-review', runId] as const,
  reviewAll: ['memory-review'] as const,
};

export const agentMemoryQuery = (id: string) =>
  queryOptions<MemoryFileList>({ queryKey: amk.list(id), queryFn: () => api.agentMemory(id) });
export const agentMemoryOverviewQuery = (id: string) =>
  queryOptions<AgentMemoryOverview>({
    queryKey: amk.overview(id),
    queryFn: () => api.agentMemoryOverview(id),
  });
export const agentMemoryAssemblyQuery = (id: string) =>
  queryOptions<AgentMemoryAssembly>({
    queryKey: amk.assembly(id),
    queryFn: () => api.agentMemoryAssembly(id),
  });
export const agentMemoryFileQuery = (id: string, name: string) =>
  queryOptions<MemoryFileContent>({
    queryKey: amk.file(id, name),
    queryFn: () => api.agentMemoryFile(id, name),
  });
export const memoryVersionsQuery = (target: MemoryReviewTarget, enabled = true) =>
  queryOptions<{ items: MemoryChange[]; nextCursor: string | null }>({
    queryKey: mk.versions(target),
    queryFn: ({ signal }) =>
      target.kind === 'personal'
        ? api.personalMemoryVersions({}, signal)
        : target.kind === 'agent_memory'
          ? api.agentMemoryVersions(target.agentId, target.name, signal)
          : api.agentRuleVersions(target.agentId, target.slug, signal),
    enabled,
    staleTime: 0,
  });

const reviewActive = (r: MemoryReview) => r.status === 'queued' || r.status === 'running';
const contentKeys = [mk.personal, mk.versionsAll, amk.list(), amk.file(), agentKeys.rulesAll];
const reviewKeys = [mk.reviewsAll, mk.reviewAll];
const agentMemKeys = (id: string) => [amk.list(id), amk.file(id), mk.versionsAll, mk.reviewsAll];

export const useUpdateAgentMemoryPolicy = pairMut(
  'agentId',
  'policy',
  api.updateAgentMemoryPolicy,
  (_d, v) => [amk.overview(v.agentId), amk.assembly(v.agentId)],
);
export const usePersonalMemory = qry(mk.personal, api.personalMemory, { staleTime: 0 });
export const usePersonalMemoryVersions = () => useQuery(memoryVersionsQuery({ kind: 'personal' }));
export const useSavePersonalMemory = mut(api.writePersonalMemory, (saved, _v, client) => {
  client.setQueryData(mk.personal, saved);
  return [mk.personal, mk.versionsAll];
});
export const useRollbackMemoryChange = mut(api.rollbackMemoryChange, [
  ...contentKeys,
  ...reviewKeys,
]);

export const useMemoryReviews = (agentId: string | null) =>
  useCursor(
    mk.reviews(agentId),
    (c, s) =>
      api.memoryReviews(
        { ...(agentId ? { agentId } : {}), ...(c ? { cursor: c } : {}), limit: 50 },
        s,
      ),
    {
      staleTime: 0,
      refetchInterval: (q) =>
        q.state.data?.pages.some((p) => p.items.some(reviewActive)) ? 3_000 : false,
    },
  );
export const useMemoryReview = (runId: string | null) =>
  idQ(mk.review, api.memoryReview, {
    staleTime: 0,
    refetchInterval: (q) => (q.state.data && reviewActive(q.state.data) ? 3_000 : false),
  })(runId);
export const useCreateMemoryReview = mut(
  (v: { input: CreateMemoryReviewInput; idempotencyKey: string }) =>
    api.createMemoryReview(v.input, v.idempotencyKey, 'own'),
  reviewKeys,
);
export const useApplyMemoryReview = mut(api.applyMemoryReview, [...reviewKeys, ...contentKeys]);
export const useRejectMemoryReview = mut(api.rejectMemoryReview, [...reviewKeys, ...contentKeys]);
export const useCancelMemoryReview = mut(api.cancelRun, reviewKeys);

export const useWriteAgentMemoryFile = (agentId: string) =>
  useMut(
    (v: { name: string; content: string }) => api.writeAgentMemoryFile(agentId, v.name, v.content),
    (file, _v, client) => {
      client.setQueryData(agentMemoryFileQuery(agentId, file.name).queryKey, file);
      return agentMemKeys(agentId);
    },
  );
export const useDeleteAgentMemoryFile = scopedMut(
  api.deleteAgentMemoryFile,
  (id) => (_d, name, c) => {
    c.removeQueries({ queryKey: amk.file(id, name) });
    return agentMemKeys(id);
  },
);
export const useWriteAgentRule = (agentId: string) =>
  useMut(
    (v: { slug: string; content: string; globs: string }) =>
      api.writeAgentRule(agentId, v.slug, { content: v.content, globs: v.globs }),
    [agentKeys.rules(agentId)],
  );
export const useDeleteAgentRule = scopedMut(api.deleteAgentRule, (id) => [agentKeys.rules(id)]);
export const useWriteAgentOutputStyle = (agentId: string) =>
  useMut(
    (v: { slug: string; description: string; keepCodingInstructions: boolean; body: string }) =>
      api.writeAgentOutputStyle(agentId, v.slug, {
        description: v.description,
        keepCodingInstructions: v.keepCodingInstructions,
        body: v.body,
      }),
    [agentKeys.outputStyles(agentId)],
  );
export const useUnselectAgentOutputStyle = scopedMut(api.unselectAgentOutputStyle, (id) => [
  agentKeys.outputStyles(id),
]);
export const useDeleteAgentOutputStyle = scopedMut(api.deleteAgentOutputStyle, (id) => [
  agentKeys.outputStyles(id),
]);
