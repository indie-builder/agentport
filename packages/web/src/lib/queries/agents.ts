import type {
  AgentHooks,
  AgentMemoryAssembly,
  AgentMemoryOverview,
  AgentPatch,
  AgentWorkflow,
  CreateMemoryReviewInput,
  CursorPage,
  MemoryChange,
  MemoryFileContent,
  MemoryFileList,
  MemoryReview,
  MemoryReviewTarget,
  OutputStyle,
  Rule,
} from '@agentport/shared';
import { type InfiniteData, type QueryClient, queryOptions, useQuery } from '@tanstack/react-query';
import {
  type AgentListParams,
  type AgentMemberList,
  type AgentSummary,
  type AgentWriteResult,
  api,
} from '../api.js';
import { runKeys } from './chat.js';
import {
  AGENT_OPTIONS_QUERY_KEY,
  AGENTS_QUERY_KEY,
  idQ,
  mapCursorItems,
  mut,
  OVERVIEW_QUERY_KEY,
  optimistic,
  pairMut,
  pairQ,
  qry,
  scopedMut,
  updateMut,
  useCursor,
  useMut,
  useQ,
} from './client.js';

export { AGENTS_QUERY_KEY };

const agentKeys = {
  all: AGENTS_QUERY_KEY,
  browse: [...AGENTS_QUERY_KEY, 'list'] as const,
  options: AGENT_OPTIONS_QUERY_KEY,
  tags: ['agent-tags'] as const,
  detail: (id: string) => ['agent-detail', id] as const,
  stats: (agentId: string, days: number) => ['agent-stats', agentId, days] as const,
  budget: (agentId: string) => ['agent-budget', agentId] as const,
  access: (id: string | null) => ['agent-access', id] as const,
  members: (id: string | null) => ['agent-members', id] as const,
  files: (agentId: string | null) => ['agent-files', agentId] as const,
  filesAll: ['agent-files'] as const,
  versions: (agentId: string | null) => ['agent-versions', agentId] as const,
  version: (agentId: string, version: number) => ['agent-version', agentId, version] as const,
  rules: (id: string) => ['agent-rules', id] as const,
  rulesAll: ['agent-rules'] as const,
  outputStyles: (id: string) => ['agent-output-styles', id] as const,
  workflows: (id: string) => ['agent-workflows', id] as const,
  hooks: (id: string) => ['agent-hooks', id] as const,
};

const k = agentKeys;
type AgentPages = InfiniteData<CursorPage<AgentSummary>, string | undefined>;
type AgentReference = Awaited<ReturnType<typeof api.agentReference>>;

export const agentsQuery = queryOptions({
  queryKey: k.all,
  queryFn: ({ signal }) => api.agentReference(signal),
});
export const agentDetailQuery = (id: string, enabled = true) =>
  queryOptions({
    queryKey: k.detail(id),
    queryFn: ({ signal }) => api.agent(id, signal),
    enabled,
    staleTime: 0,
  });
export const agentStatsQuery = (agentId: string, days: number) =>
  queryOptions({
    queryKey: k.stats(agentId, days),
    queryFn: () => api.agentStats(agentId, days),
    staleTime: 60_000,
  });

const lifecycleKeys = (id: string) => [
  k.all,
  k.tags,
  OVERVIEW_QUERY_KEY,
  k.detail(id),
  k.access(id),
];
const applyWrite = (r: AgentWriteResult, _v: unknown, c: QueryClient) => {
  if (r.kind === 'detail') c.setQueryData(k.detail(r.agent.id), r.agent);
  return [k.all, k.detail(r.agent.id), k.versions(r.agent.id)];
};

export const useAgentOptions = qry(k.options, api.agentOptions, { staleTime: 60_000 });
export const useAgents = () => useQuery({ ...agentsQuery, select: (p) => p.items });
export const useAgentsTruncated = () => useQuery({ ...agentsQuery, select: (p) => p.truncated });
export const useExperts = () =>
  useQuery({ ...agentsQuery, select: (p) => p.items.filter((a) => !a.isDefault) });
export const useAgentTags = () => useQ(k.tags, api.agentTags);
export const useAgentSummary = (id: string | null) =>
  useQuery({ ...agentsQuery, select: (p) => p.items.find((a) => a.id === id) ?? null });
export const useAgentDetail = (id: string | null, enabled = true) =>
  useQuery(agentDetailQuery(id ?? '', enabled && id !== null));
export const useAgentBudget = idQ(k.budget, api.agentBudget, { staleTime: 30_000 });
export const useAgentAccess = idQ(k.access, api.agentAccess, { staleTime: 0 });
export const useAgentMembers = idQ(k.members, api.agentMembers, { staleTime: 0 });
export const useAgentFiles = idQ(k.files, api.agentFiles, { staleTime: 0 });
export const useAgentVersions = idQ(k.versions, api.agentVersions, { staleTime: 0 });
export const useAgentVersion = pairQ(k.version, api.agentVersion);

export const useAgentsBrowse = (filters: Omit<AgentListParams, 'cursor' | 'limit'>) =>
  useCursor([...k.browse, filters], (c, s) => api.agents({ ...filters, cursor: c }, s), {
    select: ({ pages }) => pages.flatMap(({ items }) => items.filter((a) => !a.isDefault)),
  });

export const useSetAgentFavorite = pairMut(
  'id',
  'favorite',
  api.setAgentFavorite,
  (_r, v, c) => {
    const upd = (a: AgentSummary) => (a.id === v.id ? { ...a, isFavorite: v.favorite } : a);
    c.setQueryData(agentsQuery.queryKey, (o) => o && { ...o, items: o.items.map(upd) });
    c.setQueriesData<AgentPages>({ queryKey: k.browse }, (o) =>
      mapCursorItems(o, (items) => items.map(upd)),
    );
  },
  { settle: [k.all, k.tags] },
);

export const useArchiveAgent = mut(api.archiveAgent, (_a, id) => lifecycleKeys(id));
export const useRestoreAgent = mut(api.restoreAgent, (_a, id) => lifecycleKeys(id));
export const useSetAgentMember = mut(
  (v: { agentId: string; businessId: string; canUse: boolean; canMaintain: boolean }) =>
    api.setAgentMember(v.agentId, v.businessId, { canUse: v.canUse, canMaintain: v.canMaintain }),
  (_m, v) => [k.members(v.agentId), k.all],
  optimistic<
    AgentMemberList,
    { agentId: string; businessId: string; canUse: boolean; canMaintain: boolean }
  >(
    (v) => k.members(v.agentId),
    (o, v) =>
      o && {
        ...o,
        members: o.members.map((m) =>
          m.businessId === v.businessId
            ? { ...m, canUse: v.canUse, canMaintain: v.canMaintain }
            : m,
        ),
      },
    { invalidateOnError: true },
  ),
);
export const useDeleteAgentMember = pairMut(
  'agentId',
  'businessId',
  api.deleteAgentMember,
  (_ok, v) => [k.members(v.agentId), k.all],
);
export const useTransferAgent = pairMut(
  'agentId',
  'ownerBusinessId',
  api.transferAgent,
  (a, _v, c) => {
    c.setQueryData(k.detail(a.id), a);
    return [k.all, k.access(a.id)];
  },
);
export const useRollbackAgent = pairMut('id', 'version', api.rollbackAgent, (r, { id }, c) => {
  if (r.kind === 'detail') c.setQueryData(k.detail(id), r.agent);
  return [k.all, k.versions(id), k.filesAll, k.detail(id), k.budget(id)];
});
export const usePublishAgent = mut(
  (v: { id: string; note?: string }) => api.publishAgent(v.id, v.note),
  applyWrite,
);
export const useOfflineAgent = mut(api.offlineAgent, applyWrite);
export const useTrialAgent = pairMut('id', 'prompt', api.trialAgent, [runKeys.all]);
export const useCreateAgent = mut(api.createAgent, [k.all, k.tags, OVERVIEW_QUERY_KEY]);
export const useDuplicateAgent = mut(
  (v: { id: string; slug: string; name: string }) =>
    api.duplicateAgent(v.id, { slug: v.slug, name: v.name }),
  (agent, _v, client) => {
    client.setQueryData(k.all, (prev: AgentReference | undefined) =>
      prev ? { ...prev, items: [...prev.items, agent] } : prev,
    );
    return [k.all, OVERVIEW_QUERY_KEY];
  },
);
export const useUpdateAgent = updateMut(
  api.updateAgent,
  undefined,
  optimistic<AgentReference, { id: string; input: AgentPatch; expectedUpdatedAt?: string }>(
    k.all,
    (old, { id, input }) =>
      old && {
        ...old,
        items: old.items.map((a) =>
          a.id === id ? { ...a, ...input, effort: { ...a, ...input }.effort ?? undefined } : a,
        ),
      },
    { settle: (_d, _e, v) => [k.all, k.tags, k.filesAll, k.detail(v.id), k.budget(v.id)] },
  ),
);
export const useDeleteAgent = mut(
  api.deleteAgent,
  (_d, id, client) => {
    client.setQueryData<AgentReference>(
      k.all,
      (old) => old && { ...old, items: old.items.filter((a) => a.id !== id) },
    );
    client.removeQueries({ queryKey: k.detail(id), exact: true });
    client.removeQueries({ queryKey: k.access(id), exact: true });
    return [OVERVIEW_QUERY_KEY];
  },
  { settle: [k.all] },
);

// workflows, rules, output styles, hooks
export const agentRulesQuery = (id: string) =>
  queryOptions<Rule[]>({ queryKey: k.rules(id), queryFn: () => api.agentRules(id) });
export const agentOutputStylesQuery = (id: string) =>
  queryOptions<OutputStyle[]>({
    queryKey: k.outputStyles(id),
    queryFn: () => api.agentOutputStyles(id),
  });
export const agentWorkflowsQuery = (id: string) =>
  queryOptions<AgentWorkflow[]>({
    queryKey: k.workflows(id),
    queryFn: () => api.agentWorkflows(id),
  });
export const agentHooksQuery = (id: string) =>
  queryOptions<AgentHooks>({ queryKey: k.hooks(id), queryFn: () => api.agentHooks(id) });

const wfKeys = (_d: unknown, v: { agentId: string }) => [
  k.workflows(v.agentId),
  k.files(v.agentId),
];
const hkKeys = (_d: unknown, v: { agentId: string }) => [k.hooks(v.agentId), k.files(v.agentId)];

export const useCreateAgentWorkflow = mut(
  (v: { agentId: string; slug: string; content: string }) =>
    api.createAgentWorkflow(v.agentId, { slug: v.slug, content: v.content }),
  wfKeys,
);
export const useUpdateAgentWorkflow = mut(
  (v: { agentId: string; workflowId: string; content: string; expectedUpdatedAt?: string }) =>
    api.updateAgentWorkflow(v.agentId, v.workflowId, {
      content: v.content,
      ...(v.expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt: v.expectedUpdatedAt }),
    }),
  wfKeys,
);
export const useDeleteAgentWorkflow = mut(
  (v: { agentId: string; workflowId: string }) => api.deleteAgentWorkflow(v.agentId, v.workflowId),
  wfKeys,
);
export const useWriteAgentHooksSettings = mut(
  (v: { agentId: string; enabled: boolean; config: Record<string, unknown> | null }) =>
    api.writeAgentHooksSettings(v.agentId, { enabled: v.enabled, config: v.config }),
  hkKeys,
);
export const useWriteAgentHookFile = mut(
  (v: { agentId: string; path: string; content: string; executable: boolean }) =>
    api.writeAgentHookFile(v.agentId, v),
  hkKeys,
);
export const useDeleteAgentHookFile = mut(
  (v: { agentId: string; path: string }) => api.deleteAgentHookFile(v.agentId, v.path),
  hkKeys,
);

// memory & memory reviews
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
const contentKeys = [mk.personal, mk.versionsAll, amk.list(), amk.file(), k.rulesAll];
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
export const useMemoryReview = idQ(mk.review, api.memoryReview, {
  staleTime: 0,
  refetchInterval: (q) => (q.state.data && reviewActive(q.state.data) ? 3_000 : false),
});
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
    [k.rules(agentId)],
  );
export const useDeleteAgentRule = scopedMut(api.deleteAgentRule, (id) => [k.rules(id)]);
export const useWriteAgentOutputStyle = (agentId: string) =>
  useMut(
    (v: { slug: string; description: string; keepCodingInstructions: boolean; body: string }) =>
      api.writeAgentOutputStyle(agentId, v.slug, {
        description: v.description,
        keepCodingInstructions: v.keepCodingInstructions,
        body: v.body,
      }),
    [k.outputStyles(agentId)],
  );
export const useUnselectAgentOutputStyle = scopedMut(api.unselectAgentOutputStyle, (id) => [
  k.outputStyles(id),
]);
export const useDeleteAgentOutputStyle = scopedMut(api.deleteAgentOutputStyle, (id) => [
  k.outputStyles(id),
]);
