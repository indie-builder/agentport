import type * as S from '@agentport/shared';
import { type QueryClient, useInfiniteQuery, useQuery } from '@tanstack/react-query';

import type { AgentSummary } from '../api.js';
import { type ApiClient, rpc } from '../orpc.js';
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
const a = rpc.agents;
const m = rpc.memory;
const mr = rpc.memoryReviews;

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
  c.setQueryData<AgentRef>(AK.all, (p) => p && { ...p, items: [...p.items, { ...agent, isFavorite: false }] });
});
export const useUpdateAgent = () =>
  F.useOptMut<AgentWriteResult, { id: string; input: S.AgentPatch; expectedUpdatedAt?: string }, AgentRef>(
    (v) => a.update(F.verBody(v)),
    AK.all,
    (old, { id, input }) =>
      old && {
        ...old,
        items: old.items.map((x) => {
          if (x.id !== id) return x;
          const next = { ...x, ...input };
          return { ...next, effort: next.effort ?? undefined };
        }),
      },
    { onSettled: (c, v) => F.inv(c, AK.all, AK.tags, AK.filesAll, AK.detail(v.id), AK.budget(v.id)) },
  );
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
  F.qO(AM.file(id, name), ({ signal }) => a.memoryFile({ params: { id, name } }, F.sig(signal)));
export const memoryVersionsQuery = (t: S.MemoryReviewTarget, enabled = true) =>
  F.qO(
    ['memory-versions', t],
    ({ signal }) =>
      t.kind === 'personal'
        ? m.personalVersions({ query: {} }, F.sig(signal))
        : t.kind === 'agent_memory'
          ? m.agentFileVersions({ params: { id: t.agentId, name: t.name }, query: {} }, F.sig(signal))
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
export const useWriteAgentMemoryFile = F.sIdBodyM('name', a.writeMemory, (id) => (c, file) => {
  c.setQueryData(AM.file(id, file.name), file);
  F.inv(c, AM.list(id), AM.file(id), MEM_VERS, MEM_REVS);
});
export const useDeleteAgentMemoryFile = F.sIdPM('name', a.deleteMemory, (id) => (c, _, name) => {
  c.removeQueries({ queryKey: AM.file(id, name) });
  F.inv(c, AM.list(id), AM.file(id), MEM_VERS, MEM_REVS);
});
export const useWriteAgentRule = F.sIdBodyM('slug', a.writeRule, (id) => [AK.rules(id)]);
export const useDeleteAgentRule = F.sIdPM('slug', a.deleteRule, (id) => [AK.rules(id)]);
export const useWriteAgentOutputStyle = F.sIdBodyM('slug', a.writeOutputStyle, (id) => [AK.outputStyles(id)]);
export const useUnselectAgentOutputStyle = F.sIdPM('slug', a.unselectOutputStyle, (id) => [AK.outputStyles(id)]);
export const useDeleteAgentOutputStyle = F.sIdPM('slug', a.deleteOutputStyle, (id) => [AK.outputStyles(id)]);
