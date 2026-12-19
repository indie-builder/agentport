import { isRecord } from '@agentport/core/record';
import type * as S from '@agentport/shared';
import { type QueryClient, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import type { AgentSummary } from '../api.js';
import { type ApiClient, ApiError, rpc } from '../orpc.js';
import * as F from './_factory.js';
import { agentDetailQuery, agentsBrowseInfiniteQuery, agentsQuery, agentTagsQuery } from './preload.js';

export { agentDetailQuery, agentsQuery };

export const AGENTS_QUERY_KEY = F.AGENTS_QUERY_KEY;
const k = F.k;
const AK = {
  all: AGENTS_QUERY_KEY,
  browse: [...AGENTS_QUERY_KEY, 'list'] as const,
  tags: ['agent-tags'] as const,
  detail: k('agent-detail'),
  budget: k('agent-budget'),
  access: k('agent-access'),
  members: k('agent-members'),
  files: k('agent-files'),
  filesAll: ['agent-files'] as const,
  versions: k('agent-versions'),
  rules: k('agent-rules'),
  outputStyles: k('agent-output-styles'),
  workflows: k('agent-workflows'),
  hooks: k('agent-hooks'),
};

type AG = ApiClient['agents'];
type AgentRef = Awaited<ReturnType<AG['reference']>>;
type AgentWriteResult = Awaited<ReturnType<AG['update']>>;
type AgentMemberList = Awaited<ReturnType<AG['members']>>;
export type ScopedBeforeInput<K extends string> =
  string | ({ [P in K]: string } & { before?: string | null | undefined });

const a = rpc.agents;
const m = rpc.memory;
const mr = rpc.memoryReviews;

export function patchAgentSummary(agent: AgentSummary, id: string, input: S.AgentPatch): AgentSummary {
  if (agent.id !== id) return agent;
  const { effort: _effort, ...summaryPatch } = input;
  return { ...agent, ...summaryPatch };
}

export function matchesAgentBrowseFilters(
  agent: Pick<AgentSummary, 'name' | 'slug' | 'description' | 'tags' | 'isFavorite'>,
  filters?: Record<string, unknown>,
): boolean {
  if (!filters) return true;
  if (typeof filters.status === 'string' && filters.status !== 'active') return false;
  if (filters.favorite === true || filters.favorite === 'true') return Boolean(agent.isFavorite);
  if (typeof filters.tag === 'string' && filters.tag && !agent.tags?.includes(filters.tag)) return false;
  if (typeof filters.q === 'string' && filters.q.trim()) {
    const query = filters.q.trim().toLowerCase();
    const haystack = `${agent.name} ${agent.slug ?? ''} ${agent.description}`.toLowerCase();
    if (!haystack.includes(query)) return false;
  }
  return true;
}

export function prependAgentToBrowsePages(
  pagesData: F.CursorPages<AgentSummary> | undefined,
  agent: AgentSummary,
  filters?: Record<string, unknown>,
): F.CursorPages<AgentSummary> | undefined {
  if (!pagesData?.pages.length || !matchesAgentBrowseFilters(agent, filters)) return pagesData;
  const firstPage = pagesData.pages[0];
  if (!firstPage || pagesData.pages.some((page) => page.items.some((item) => item.id === agent.id))) return pagesData;
  return {
    ...pagesData,
    pages: [{ ...firstPage, items: [agent, ...firstPage.items] }, ...pagesData.pages.slice(1)],
  };
}

type DeleteBeforeBody = { before?: string | null | undefined };
type MemoryDeleteParams = { params: { id: string }; query: { name: string }; body?: DeleteBeforeBody };
type RuleDeleteParams = { params: { id: string; slug: string }; body?: DeleteBeforeBody };

export function buildScopedDeleteParams(id: string, key: 'name', input: ScopedBeforeInput<'name'>): MemoryDeleteParams;
export function buildScopedDeleteParams(id: string, key: 'slug', input: ScopedBeforeInput<'slug'>): RuleDeleteParams;
export function buildScopedDeleteParams(
  id: string,
  key: 'name' | 'slug',
  input: ScopedBeforeInput<'name'> | ScopedBeforeInput<'slug'>,
): MemoryDeleteParams | RuleDeleteParams {
  const value = typeof input === 'string' ? input : 'name' in input ? input.name : input.slug;
  const body = typeof input !== 'string' && input.before !== undefined ? { body: { before: input.before } } : {};
  return key === 'name'
    ? { params: { id }, query: { name: value }, ...body }
    : { params: { id, slug: value }, ...body };
}

export const agentStatsQuery = (id: string, days: number) =>
  F.qO(
    ['agent-stats', id, days],
    ({ signal }) => rpc.ops.agentStats({ params: { id }, query: { days } }, F.sig(signal)),
    F.M1,
  );

export const useAgentOptions = F.sQ(F.AGENT_OPTIONS_QUERY_KEY, (o) => a.options({}, o), F.M1);
export const useAgents = () => useQuery({ ...agentsQuery, select: (p) => p.items });
export const useAgentsTruncated = () => useQuery({ ...agentsQuery, select: (p) => p.truncated });
export const useAgentsBrowse = (filters: Omit<Parameters<AG['list']>[0]['query'], 'cursor' | 'limit'>) =>
  useInfiniteQuery({
    ...agentsBrowseInfiniteQuery(filters),
    select: ({ pages }) => pages.flatMap(({ items }) => items.filter((x) => !x.isDefault)),
  });
export const useExperts = () => useQuery({ ...agentsQuery, select: (p) => p.items.filter((x) => !x.isDefault) });
export const useAgentTags = (enabled = true) => useQuery({ ...agentTagsQuery, enabled });
export const useSetAgentFavorite = F.asIdBodyM(
  'id',
  a.favorite,
  (c, _, v) => {
    const up = (x: AgentSummary) => (x.id === v.id ? { ...x, isFavorite: v.favorite } : x);
    c.setQueryData<AgentRef>(AK.all, (o) => o && { ...o, items: o.items.map(up) });
    c.setQueriesData<F.CursorPages<AgentSummary>>({ queryKey: AK.browse }, (o) => F.mapPages(o, (it) => it.map(up)));
  },
  { settled: [AK.all, AK.tags] },
);

const invLife = (c: QueryClient, _: unknown, id: string) =>
  F.inv(c, AK.all, AK.tags, F.OVERVIEW_QUERY_KEY, AK.detail(id), AK.access(id));
const applyWrite = (c: QueryClient, r: AgentWriteResult) => {
  if (r.kind === 'detail') c.setQueryData(AK.detail(r.agent.id), r.agent);
  F.inv(c, AK.all, AK.detail(r.agent.id), AK.versions(r.agent.id));
};

export const useArchiveAgent = F.idM(a.archive, invLife);
export const useRestoreAgent = F.idM(a.restore, invLife);
export const useAgentSummary = (id: string | null) =>
  useQuery({ ...agentsQuery, select: (p) => p.items.find((x) => x.id === id) ?? null });
export const useAgentDetail = (id: string | null, enabled = true) =>
  useQuery(agentDetailQuery(id ?? '', enabled && id !== null));
export const useAgentBudget = F.nPQ('id', AK.budget, a.budget, { staleTime: 30_000 });
export const useAgentAccess = F.nPQ('id', AK.access, a.access, F.ST0);
export const useAgentMembers = F.nPQ('id', AK.members, a.members, F.ST0);
export const useSetAgentMember = () =>
  F.useOptMut<
    Awaited<ReturnType<typeof a.setMember>>,
    { agentId: string; businessId: string; canUse: boolean; canMaintain: boolean },
    AgentMemberList
  >(
    ({ agentId, businessId, ...body }) => a.setMember({ params: { id: agentId, businessId }, body }),
    (v) => AK.members(v.agentId),
    (old, v) =>
      old && {
        ...old,
        members: old.members.map((x) =>
          x.businessId === v.businessId ? { ...x, canUse: v.canUse, canMaintain: v.canMaintain } : x,
        ),
      },
    { invErr: true, onSuccess: (c, _, v) => F.inv(c, AK.members(v.agentId), AK.all) },
  );
export const useDeleteAgentMember = F.mut(
  ({ agentId: id, businessId }: { agentId: string; businessId: string }) =>
    a.deleteMember({ params: { id, businessId } }),
  (c, _, v) => F.inv(c, AK.members(v.agentId), AK.all),
);
export const useTransferAgent = F.asIdBodyM('agentId', a.transfer, (c, agent) => {
  c.setQueryData(AK.detail(agent.id), agent);
  F.inv(c, AK.all, AK.access(agent.id));
});
export const useAgentFiles = (id: string | null, enabled = true) =>
  F.useQ(AK.files(id ?? ''), ({ signal }) => a.files({ params: { id: id ?? '' }, query: {} }, F.sig(signal)), {
    enabled: id !== null && enabled,
    staleTime: 0,
  });
export const useAgentVersions = F.nPQ('id', AK.versions, a.versions, F.ST0);
export const useAgentVersion = (id: string, version: number, enabled: boolean) =>
  F.useQ(['agent-version', id, version], ({ signal }) => a.version({ params: { id, version } }, F.sig(signal)), {
    enabled,
  });
export const useRollbackAgent = F.pFieldM('id', 'version', a.rollback, (c, r, { id }) => {
  if (r.kind === 'detail') c.setQueryData(AK.detail(id), r.agent);
  F.inv(c, AK.all, AK.versions(id), AK.filesAll, AK.detail(id), AK.budget(id));
});
export const usePublishAgent = F.mut(
  ({ id, note }: { id: string; note?: string }) => a.publish({ params: { id }, body: F.def({ note }) }),
  applyWrite,
);
export const useOfflineAgent = F.idM(a.offline, applyWrite);
export const useTrialAgent = F.pFieldM('id', 'prompt', a.trial, [F.RUNS_QUERY_KEY]);
export const useCreateAgent = F.bodyM(a.create, [AK.all, AK.tags, F.OVERVIEW_QUERY_KEY]);
export const useDuplicateAgent = F.asIdBodyM('id', a.duplicate, (c, agent) => {
  F.inv(c, AK.all, F.OVERVIEW_QUERY_KEY);
  const summary: AgentSummary = { ...agent, isFavorite: false };
  c.setQueryData<AgentRef>(AK.all, (p) => p && { ...p, items: [...p.items, summary] });
  for (const [key] of c.getQueriesData<F.CursorPages<AgentSummary>>({ queryKey: AK.browse })) {
    const filters = isRecord(key[2]) ? key[2] : undefined;
    c.setQueryData<F.CursorPages<AgentSummary>>(key, (old) => prependAgentToBrowsePages(old, summary, filters));
  }
});
export const useUpdateAgent = () => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string; input: S.AgentPatch; expectedUpdatedAt?: string }) => a.update(F.verBody(v)),
    onMutate: async (v) => {
      await client.cancelQueries({ queryKey: AK.all });
      const prevAll = client.getQueryData<AgentRef>(AK.all);
      const prevBrowse = client.getQueriesData<F.CursorPages<AgentSummary>>({ queryKey: AK.browse });
      const patch = (item: AgentSummary) => patchAgentSummary(item, v.id, v.input);
      client.setQueryData<AgentRef>(AK.all, (old) => old && { ...old, items: old.items.map(patch) });
      client.setQueriesData<F.CursorPages<AgentSummary>>({ queryKey: AK.browse }, (old) =>
        F.mapPages(old, (items) => items.map(patch)),
      );
      return { prevAll, prevBrowse };
    },
    onError: (_err, _v, ctx) => {
      if (ctx?.prevAll !== undefined) client.setQueryData<AgentRef>(AK.all, ctx.prevAll);
      for (const [key, data] of ctx?.prevBrowse ?? []) {
        if (data !== undefined) client.setQueryData(key, data);
      }
    },
    onSettled: (_data, _err, v) => F.inv(client, AK.all, AK.tags, AK.filesAll, AK.detail(v.id), AK.budget(v.id)),
  });
};
export const useDeleteAgent = F.idM(
  a.delete,
  (c, _, id) => {
    c.setQueryData<AgentRef>(AK.all, (o) => o && { ...o, items: o.items.filter((x) => x.id !== id) });
    c.removeQueries({ queryKey: AK.detail(id), exact: true });
    c.removeQueries({ queryKey: AK.access(id), exact: true });
    F.inv(c, F.OVERVIEW_QUERY_KEY);
  },
  { settled: [AK.all] },
);

// --- Workflows, Rules, Output Styles & Hooks ---
export const agentRulesQuery = F.qOpt(AK.rules, a.rules);
export const agentOutputStylesQuery = F.qOpt(AK.outputStyles, a.outputStyles);
export const agentWorkflowsQuery = F.qOpt(AK.workflows, rpc.workflows.list);
export const agentHooksQuery = F.qOpt(AK.hooks, a.hooks);
const invWf = (c: QueryClient, _: unknown, v: { agentId: string }) =>
  F.inv(c, AK.workflows(v.agentId), AK.files(v.agentId));
const invHk = (c: QueryClient, _: unknown, v: { agentId: string }) =>
  F.inv(c, AK.hooks(v.agentId), AK.files(v.agentId));
export const useCreateAgentWorkflow = F.asIdBodyM('agentId', rpc.workflows.create, invWf);
export const useUpdateAgentWorkflow = F.mut(
  ({
    agentId: id,
    workflowId,
    content,
    expectedUpdatedAt,
  }: {
    agentId: string;
    workflowId: string;
    content: string;
    expectedUpdatedAt?: string;
  }) => rpc.workflows.update({ params: { id, workflowId }, body: { content, ...F.def({ expectedUpdatedAt }) } }),
  invWf,
);
export const useDeleteAgentWorkflow = F.mut(
  ({ agentId: id, workflowId }: { agentId: string; workflowId: string }) =>
    rpc.workflows.delete({ params: { id, workflowId } }),
  invWf,
);
export const useWriteAgentHooksSettings = F.asIdBodyM('agentId', a.writeHooksSettings, invHk);
export const useWriteAgentHookFile = F.asIdBodyM('agentId', a.writeHookFile, invHk);
export const useDeleteAgentHookFile = F.mut(
  ({ agentId: id, path }: { agentId: string; path: string }) => a.deleteHookFile({ params: { id }, query: { path } }),
  invHk,
);

// --- Memory & Memory Reviews ---
const AM = {
  list: (...ids: [] | [string]) => ['agent-memory', ...ids] as const,
  file: (...p: [] | [string] | [string, string]) => ['agent-memory-file', ...p] as const,
  overview: (id: string) => ['agent-memory', id, 'overview'] as const,
  assembly: (id: string) => ['agent-memory', id, 'assembly'] as const,
};
const MEM_PERS = ['personal-memory'] as const;
const MEM_VERS = ['memory-versions'] as const;
const MEM_REVS = ['memory-reviews'] as const;
const memContent = [MEM_PERS, MEM_VERS, AM.list(), AM.file(), ['agent-rules']] as const;
const memReviews = [MEM_REVS, ['memory-review']] as const;

export const agentMemoryQuery = F.qOpt(AM.list, a.memory);
export const agentMemoryOverviewQuery = F.qOpt(AM.overview, m.agentMemoryOverview);
export const agentMemoryAssemblyQuery = F.qOpt(AM.assembly, m.agentMemoryAssembly);
export const useUpdateAgentMemoryPolicy = F.asIdBodyM('agentId', m.updateAgentMemoryPolicy, (c, _, v) =>
  F.inv(c, AM.overview(v.agentId), AM.assembly(v.agentId)),
);
export const agentMemoryFileQuery = (id: string, name: string) =>
  F.qO(AM.file(id, name), ({ signal }) => a.memoryFile({ params: { id }, query: { name } }, F.sig(signal)));
export const memoryVersionsQuery = (t: S.MemoryReviewTarget, enabled = true) =>
  F.qO(
    ['memory-versions', t],
    ({ signal }) =>
      t.kind === 'personal'
        ? m.personalVersions({ query: {} }, F.sig(signal))
        : t.kind === 'agent_memory'
          ? m.agentFileVersions({ params: { id: t.agentId }, query: { name: t.name } }, F.sig(signal))
          : m.agentRuleVersions({ params: { id: t.agentId, slug: t.slug }, query: {} }, F.sig(signal)),
    { enabled, staleTime: 0 },
  );
export const usePersonalMemory = F.sQ(MEM_PERS, (o) => m.readPersonal(undefined, o), F.ST0);
export const usePersonalMemoryVersions = () => useQuery(memoryVersionsQuery({ kind: 'personal' }));
export const useSavePersonalMemory = F.bodyM(m.writePersonal, (c, saved) => {
  c.setQueryData(MEM_PERS, saved);
  F.inv(c, MEM_PERS, MEM_VERS);
});
export const useRollbackMemoryChange = F.idM(m.rollback, [...memContent, ...memReviews]);
export const useMemoryReviews = (agentId: string | null) =>
  F.usePage(['memory-reviews', agentId], mr.list, 50, agentId ? { agentId } : {}, {
    staleTime: 0,
    refetchInterval: F.pollPages(3_000, F.isActive),
  });
export const useMemoryReview = F.nPQ('runId', k('memory-review'), mr.detail, {
  staleTime: 0,
  refetchInterval: F.poll(3_000, F.isActive),
});
export const useCreateMemoryReview = F.mut(
  (v: { input: S.CreateMemoryReviewInput; idempotencyKey: string }) =>
    mr.create({ headers: { 'idempotency-key': v.idempotencyKey }, query: { scope: 'own' }, body: v.input }),
  memReviews,
);
export const useApplyMemoryReview = F.pM('runId', mr.apply, [...memReviews, ...memContent]);
export const useRejectMemoryReview = F.mut(
  (runId: string) => mr.decide({ params: { runId }, body: { decision: 'rejected' } }),
  [...memReviews, ...memContent],
);
export const useCancelMemoryReview = F.pM('runId', rpc.chat.cancelRun, memReviews);
type WriteMemoryInput = { name: string } & Parameters<AG['writeMemory']>[0]['body'];
type WriteRuleInput = { slug: string } & Parameters<AG['writeRule']>[0]['body'];
const invMem = (c: QueryClient, id: string) => F.inv(c, AM.list(id), AM.file(id), MEM_VERS, MEM_REVS);
const staleErr = (onStale: () => void) => ({
  onError: (e: Error) => {
    if (e instanceof ApiError && e.code === 'CONFLICT_STALE') onStale();
  },
});

export const useWriteAgentMemoryFile = (id: string) => {
  const client = useQueryClient();
  return F.useMut(
    ({ name, ...body }: WriteMemoryInput) => a.writeMemory({ params: { id }, query: { name }, body }),
    (c, file) => {
      c.setQueryData(AM.file(id, file.name), file);
      invMem(c, id);
    },
    staleErr(() => invMem(client, id)),
  );
};
export const useDeleteAgentMemoryFile = (id: string) => {
  const client = useQueryClient();
  return F.useMut<void, ScopedBeforeInput<'name'>>(
    (v) => a.deleteMemory(buildScopedDeleteParams(id, 'name', v)),
    (c, _, v) => {
      const name = typeof v === 'string' ? v : v.name;
      c.removeQueries({ queryKey: AM.file(id, name) });
      invMem(c, id);
    },
    staleErr(() => invMem(client, id)),
  );
};
export const useWriteAgentRule = (id: string) => {
  const client = useQueryClient();
  return F.useMut(
    ({ slug, ...body }: WriteRuleInput) => a.writeRule({ params: { id, slug }, body }),
    [AK.rules(id)],
    staleErr(() => F.inv(client, AK.rules(id))),
  );
};
export const useDeleteAgentRule = (id: string) => {
  const client = useQueryClient();
  return F.useMut<void, ScopedBeforeInput<'slug'>>(
    (v) => a.deleteRule(buildScopedDeleteParams(id, 'slug', v)),
    [AK.rules(id)],
    staleErr(() => F.inv(client, AK.rules(id))),
  );
};
export const useWriteAgentOutputStyle = F.sIdBodyM('slug', a.writeOutputStyle, (id) => [AK.outputStyles(id)]);
export const useUnselectAgentOutputStyle = F.sIdPM('slug', a.unselectOutputStyle, (id) => [AK.outputStyles(id)]);
export const useDeleteAgentOutputStyle = F.sIdPM('slug', a.deleteOutputStyle, (id) => [AK.outputStyles(id)]);
