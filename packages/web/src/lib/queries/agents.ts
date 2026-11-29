import type { AgentPatch, CursorPage } from '@agentport/shared';
import { type InfiniteData, type QueryClient, queryOptions, useQuery } from '@tanstack/react-query';
import {
  type AgentListParams,
  type AgentMemberList,
  type AgentSummary,
  type AgentWriteResult,
  api,
} from '../api.js';
import {
  idQ,
  mapCursorItems,
  mut,
  optimistic,
  pairMut,
  useCursor,
  useIdQ,
  useQ,
} from './client.js';
import { OVERVIEW_QUERY_KEY } from './platform.js';
import { runKeys } from './runs.js';

export const AGENTS_QUERY_KEY = ['agents'] as const;
export const AGENT_OPTIONS_QUERY_KEY = ['agent-options'] as const;

export const agentKeys = {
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

export const useAgentOptions = (enabled = true) =>
  useQ(k.options, api.agentOptions, { enabled, staleTime: 60_000 });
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
export const useAgentAccess = (id: string | null) =>
  useIdQ(k.access(id), id, api.agentAccess, { staleTime: 0 });
export const useAgentMembers = (id: string | null) =>
  useIdQ(k.members(id), id, api.agentMembers, { staleTime: 0 });
export const useAgentFiles = (id: string | null, enabled = true) =>
  useIdQ(k.files(id), id, api.agentFiles, { enabled, staleTime: 0 });
export const useAgentVersions = (id: string | null, enabled = true) =>
  useIdQ(k.versions(id), id, api.agentVersions, { enabled, staleTime: 0 });
export const useAgentVersion = (id: string, ver: number, enabled: boolean) =>
  useQ(k.version(id, ver), () => api.agentVersion(id, ver), { enabled });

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

export const useUpdateAgent = mut(
  (v: { id: string; input: AgentPatch; expectedUpdatedAt?: string }) =>
    api.updateAgent(v.id, v.input, v.expectedUpdatedAt),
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
