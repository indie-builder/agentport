import type * as S from '@agentport/shared';
import { type QueryClient, queryOptions, useQuery } from '@tanstack/react-query';
import type { AgentListParams, AgentMemberList, AgentSummary, AgentWriteResult } from '../api.js';
import { type ApiClient, rpc } from '../orpc.js';
import * as F from './_factory.js';
import { useCursorList } from './client.js';

export const AGENTS_QUERY_KEY = F.AGENTS_QUERY_KEY;
const agentKeys = {
  all: AGENTS_QUERY_KEY,
  browse: [...AGENTS_QUERY_KEY, 'list'] as const,
  options: F.AGENT_OPTIONS_QUERY_KEY,
  tags: ['agent-tags'] as const,
  detail: F.k('agent-detail'),
  stats: (id: string, days: number) => ['agent-stats', id, days] as const,
  budget: F.k('agent-budget'),
  access: F.kn('agent-access'),
  members: F.kn('agent-members'),
  files: F.kn('agent-files'),
  filesAll: ['agent-files'] as const,
  versions: F.kn('agent-versions'),
  version: (id: string, v: number) => ['agent-version', id, v] as const,
  rules: F.k('agent-rules'),
  rulesAll: ['agent-rules'] as const,
  outputStyles: F.k('agent-output-styles'),
  workflows: F.k('agent-workflows'),
  hooks: F.k('agent-hooks'),
};

type AgentRef = Awaited<ReturnType<ApiClient['agents']['reference']>>;
const a = rpc.agents;
const m = rpc.memory;
const mr = rpc.memoryReviews;

export const agentsQuery = queryOptions({
  queryKey: agentKeys.all,
  queryFn: ({ signal }) => a.reference({}, F.sig(signal)),
});
export const agentDetailQuery = (id: string, enabled = true) =>
  queryOptions({
    queryKey: agentKeys.detail(id),
    queryFn: ({ signal }) => a.get({ params: { id } }, F.sig(signal)),
    enabled,
    staleTime: 0,
  });
export const agentStatsQuery = (id: string, days: number) =>
  queryOptions({
    queryKey: agentKeys.stats(id, days),
    queryFn: () => rpc.ops.agentStats({ params: { id }, query: { days } }),
    staleTime: 60_000,
  });

export const useAgentOptions = F.sQ(agentKeys.options, () => a.options({}), { staleTime: 60_000 });
export const useAgents = () => useQuery({ ...agentsQuery, select: (p) => p.items });
export const useAgentsTruncated = () => useQuery({ ...agentsQuery, select: (p) => p.truncated });
export const useAgentsBrowse = (filters: Omit<AgentListParams, 'cursor' | 'limit'>) =>
  useCursorList({
    queryKey: [...agentKeys.browse, filters],
    queryFn: (c, s) => a.list({ query: { ...filters, ...(c ? { cursor: c } : {}) } }, F.sig(s)),
    select: ({ pages }) => pages.flatMap(({ items }) => items.filter((x) => !x.isDefault)),
  });
export const useExperts = () =>
  useQuery({ ...agentsQuery, select: (p) => p.items.filter((x) => !x.isDefault) });
export const useAgentTags = F.sQ(agentKeys.tags, () => a.tags({}));
export const useSetAgentFavorite = F.mut(
  (v: { id: string; favorite: boolean }) =>
    a.favorite({ params: { id: v.id }, body: { favorite: v.favorite } }),
  (c, _, v) => {
    const up = (x: AgentSummary) => (x.id === v.id ? { ...x, isFavorite: v.favorite } : x);
    c.setQueryData<AgentRef>(agentKeys.all, (o) => o && { ...o, items: o.items.map(up) });
    c.setQueriesData<F.CursorPages<AgentSummary>>({ queryKey: agentKeys.browse }, (o) =>
      F.mapPages(o, (it) => it.map(up)),
    );
  },
  { settled: [agentKeys.all, agentKeys.tags] },
);

const invLife = (c: QueryClient, _: unknown, id: string) =>
  F.inv(
    c,
    agentKeys.all,
    agentKeys.tags,
    F.OVERVIEW_QUERY_KEY,
    agentKeys.detail(id),
    agentKeys.access(id),
  );
const applyWrite = (c: QueryClient, r: AgentWriteResult) => {
  if (r.kind === 'detail') c.setQueryData(agentKeys.detail(r.agent.id), r.agent);
  F.inv(c, agentKeys.all, agentKeys.detail(r.agent.id), agentKeys.versions(r.agent.id));
};

export const useArchiveAgent = F.idM(a.archive, invLife);
export const useRestoreAgent = F.idM(a.restore, invLife);
export const useAgentSummary = (id: string | null) =>
  useQuery({ ...agentsQuery, select: (p) => p.items.find((x) => x.id === id) ?? null });
export const useAgentDetail = (id: string | null, enabled = true) =>
  useQuery(agentDetailQuery(id ?? '', enabled && id !== null));
export const useAgentBudget = F.nPQ('id', (id) => agentKeys.budget(id ?? ''), a.budget, {
  staleTime: 30_000,
});
export const useAgentAccess = F.nPQ('id', agentKeys.access, a.access, { staleTime: 0 });
export const useAgentMembers = F.nPQ('id', agentKeys.members, a.members, { staleTime: 0 });
export const useSetAgentMember = () =>
  F.useOptMut<
    Awaited<ReturnType<typeof a.setMember>>,
    { agentId: string; businessId: string; canUse: boolean; canMaintain: boolean },
    AgentMemberList
  >(
    ({ agentId, businessId, canUse, canMaintain }) =>
      a.setMember({ params: { id: agentId, businessId }, body: { canUse, canMaintain } }),
    (v) => agentKeys.members(v.agentId),
    (old, v) =>
      old && {
        ...old,
        members: old.members.map((x) =>
          x.businessId === v.businessId
            ? { ...x, canUse: v.canUse, canMaintain: v.canMaintain }
            : x,
        ),
      },
    { invErr: true, onSuccess: (c, _, v) => F.inv(c, agentKeys.members(v.agentId), agentKeys.all) },
  );
export const useDeleteAgentMember = F.mut(
  (v: { agentId: string; businessId: string }) =>
    a.deleteMember({ params: { id: v.agentId, businessId: v.businessId } }),
  (c, _, v) => F.inv(c, agentKeys.members(v.agentId), agentKeys.all),
);
export const useTransferAgent = F.mut(
  (v: { agentId: string; ownerBusinessId: string }) =>
    a.transfer({ params: { id: v.agentId }, body: { ownerBusinessId: v.ownerBusinessId } }),
  (c, agent) => {
    c.setQueryData(agentKeys.detail(agent.id), agent);
    F.inv(c, agentKeys.all, agentKeys.access(agent.id));
  },
);
export const useAgentFiles = (id: string | null, enabled = true) =>
  F.useQ(agentKeys.files(id), () => a.files({ params: { id: id ?? '' }, query: {} }), {
    enabled: id !== null && enabled,
    staleTime: 0,
  });
export const useAgentVersions = F.nPQ('id', agentKeys.versions, a.versions, { staleTime: 0 });
export const useAgentVersion = (id: string, version: number, enabled: boolean) =>
  F.useQ(agentKeys.version(id, version), () => a.version({ params: { id, version } }), { enabled });
export const useRollbackAgent = F.pFieldM('id', 'version', a.rollback, (c, r, { id }) => {
  if (r.kind === 'detail') c.setQueryData(agentKeys.detail(id), r.agent);
  F.inv(
    c,
    agentKeys.all,
    agentKeys.versions(id),
    agentKeys.filesAll,
    agentKeys.detail(id),
    agentKeys.budget(id),
  );
});
export const usePublishAgent = F.mut(
  (v: { id: string; note?: string }) =>
    a.publish({ params: { id: v.id }, body: v.note ? { note: v.note } : {} }),
  applyWrite,
);
export const useOfflineAgent = F.idM(a.offline, applyWrite);
export const useTrialAgent = F.pFieldM('id', 'prompt', a.trial, [F.RUNS_QUERY_KEY]);
export const useCreateAgent = F.bodyM(a.create, [
  agentKeys.all,
  agentKeys.tags,
  F.OVERVIEW_QUERY_KEY,
]);
export const useDuplicateAgent = F.mut(
  (v: { id: string; slug: string; name: string }) =>
    a.duplicate({ params: { id: v.id }, body: { slug: v.slug, name: v.name } }),
  (c, agent) => {
    F.inv(c, agentKeys.all, F.OVERVIEW_QUERY_KEY);
    c.setQueryData<AgentRef>(
      agentKeys.all,
      (p) => p && { ...p, items: [...p.items, { ...agent, isFavorite: false }] },
    );
  },
);
export const useUpdateAgent = () =>
  F.useOptMut<
    AgentWriteResult,
    { id: string; input: S.AgentPatch; expectedUpdatedAt?: string },
    AgentRef
  >(
    ({ id, input, expectedUpdatedAt }) =>
      a.update({
        params: { id },
        body: { ...input, ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}) },
      }),
    agentKeys.all,
    (old, { id, input }) =>
      old && {
        ...old,
        items: old.items.map((x) => {
          if (x.id !== id) return x;
          const next = { ...x, ...input };
          return { ...next, effort: next.effort ?? undefined };
        }),
      },
    {
      onSettled: (c, v) =>
        F.inv(
          c,
          agentKeys.all,
          agentKeys.tags,
          agentKeys.filesAll,
          agentKeys.detail(v.id),
          agentKeys.budget(v.id),
        ),
    },
  );
export const useDeleteAgent = F.idM(
  a.delete,
  (c, _, id) => {
    c.setQueryData<AgentRef>(
      agentKeys.all,
      (o) => o && { ...o, items: o.items.filter((x) => x.id !== id) },
    );
    c.removeQueries({ queryKey: agentKeys.detail(id), exact: true });
    c.removeQueries({ queryKey: agentKeys.access(id), exact: true });
    F.inv(c, F.OVERVIEW_QUERY_KEY);
  },
  { settled: [agentKeys.all] },
);

// --- Workflows, Rules, Output Styles & Hooks ---
export const agentRulesQuery = F.qOpt(agentKeys.rules, a.rules);
export const agentOutputStylesQuery = F.qOpt(agentKeys.outputStyles, a.outputStyles);
export const agentWorkflowsQuery = F.qOpt(agentKeys.workflows, rpc.workflows.list);
export const agentHooksQuery = F.qOpt(agentKeys.hooks, a.hooks);
const invWf = (c: QueryClient, _: unknown, v: { agentId: string }) =>
  F.inv(c, agentKeys.workflows(v.agentId), agentKeys.files(v.agentId));
const invHk = (c: QueryClient, _: unknown, v: { agentId: string }) =>
  F.inv(c, agentKeys.hooks(v.agentId), agentKeys.files(v.agentId));
export const useCreateAgentWorkflow = F.mut(
  (v: { agentId: string; slug: string; content: string }) =>
    rpc.workflows.create({ params: { id: v.agentId }, body: { slug: v.slug, content: v.content } }),
  invWf,
);
export const useUpdateAgentWorkflow = F.mut(
  (v: { agentId: string; workflowId: string; content: string; expectedUpdatedAt?: string }) =>
    rpc.workflows.update({
      params: { id: v.agentId, workflowId: v.workflowId },
      body: {
        content: v.content,
        ...(v.expectedUpdatedAt ? { expectedUpdatedAt: v.expectedUpdatedAt } : {}),
      },
    }),
  invWf,
);
export const useDeleteAgentWorkflow = F.mut(
  (v: { agentId: string; workflowId: string }) =>
    rpc.workflows.delete({ params: { id: v.agentId, workflowId: v.workflowId } }),
  invWf,
);
export const useWriteAgentHooksSettings = F.mut(
  ({
    agentId,
    ...body
  }: {
    agentId: string;
    enabled: boolean;
    config: Record<string, unknown> | null;
  }) => a.writeHooksSettings({ params: { id: agentId }, body }),
  invHk,
);
export const useWriteAgentHookFile = F.mut(
  ({ agentId, ...body }: { agentId: string; path: string; content: string; executable: boolean }) =>
    a.writeHookFile({ params: { id: agentId }, body }),
  invHk,
);
export const useDeleteAgentHookFile = F.mut(
  (v: { agentId: string; path: string }) =>
    a.deleteHookFile({ params: { id: v.agentId }, query: { path: v.path } }),
  invHk,
);

// --- Memory & Memory Reviews ---
const AM = {
  list: (...ids: [] | [string]) => ['agent-memory', ...ids] as const,
  file: (...p: [] | [string] | [string, string]) => ['agent-memory-file', ...p] as const,
  overview: (id: string) => ['agent-memory', id, 'overview'] as const,
  assembly: (id: string) => ['agent-memory', id, 'assembly'] as const,
};
const MK = {
  personal: ['personal-memory'] as const,
  versions: (t: S.MemoryReviewTarget) => ['memory-versions', t] as const,
  versionsAll: ['memory-versions'] as const,
  reviews: F.kn('memory-reviews'),
  reviewsAll: ['memory-reviews'] as const,
  review: F.k('memory-review'),
  reviewAll: ['memory-review'] as const,
};
const reviewActive = (r: S.MemoryReview) => r.status === 'queued' || r.status === 'running';
const memContent = [MK.personal, MK.versionsAll, AM.list(), AM.file(), agentKeys.rulesAll] as const;
const memReviews = [MK.reviewsAll, MK.reviewAll] as const;

export const agentMemoryQuery = F.qOpt(AM.list, a.memory);
export const agentMemoryOverviewQuery = F.qOpt(AM.overview, m.agentMemoryOverview);
export const agentMemoryAssemblyQuery = F.qOpt(AM.assembly, m.agentMemoryAssembly);
export const useUpdateAgentMemoryPolicy = F.mut(
  (v: { agentId: string; policy: S.MemoryPolicy }) =>
    m.updateAgentMemoryPolicy({ params: { id: v.agentId }, body: { policy: v.policy } }),
  (c, _, v) => F.inv(c, AM.overview(v.agentId), AM.assembly(v.agentId)),
);
export const agentMemoryFileQuery = (id: string, name: string) =>
  queryOptions({
    queryKey: AM.file(id, name),
    queryFn: () => a.memoryFile({ params: { id, name } }),
  });
export const memoryVersionsQuery = (t: S.MemoryReviewTarget, enabled = true) =>
  queryOptions({
    queryKey: MK.versions(t),
    queryFn: ({ signal }) =>
      t.kind === 'personal'
        ? m.personalVersions({ query: {} }, F.sig(signal))
        : t.kind === 'agent_memory'
          ? m.agentFileVersions(
              { params: { id: t.agentId, name: t.name }, query: {} },
              F.sig(signal),
            )
          : m.agentRuleVersions(
              { params: { id: t.agentId, slug: t.slug }, query: {} },
              F.sig(signal),
            ),
    enabled,
    staleTime: 0,
  });
export const usePersonalMemory = F.sQ(MK.personal, () => m.readPersonal(), { staleTime: 0 });
export const usePersonalMemoryVersions = () => useQuery(memoryVersionsQuery({ kind: 'personal' }));
export const useSavePersonalMemory = F.bodyM(m.writePersonal, (c, saved) => {
  c.setQueryData(MK.personal, saved);
  F.inv(c, MK.personal, MK.versionsAll);
});
export const useRollbackMemoryChange = F.idM(m.rollback, [...memContent, ...memReviews]);
export const useMemoryReviews = (agentId: string | null) =>
  useCursorList({
    queryKey: MK.reviews(agentId),
    queryFn: (c, s) => mr.list({ query: F.pg(50, c, agentId ? { agentId } : {}) }, F.sig(s)),
    staleTime: 0,
    refetchInterval: (q) =>
      q.state.data?.pages.some((p) => p.items.some(reviewActive)) ? 3_000 : false,
  });
export const useMemoryReview = F.nPQ('runId', (id) => MK.review(id ?? ''), mr.detail, {
  staleTime: 0,
  refetchInterval: (q) => (q.state.data && reviewActive(q.state.data) ? 3_000 : false),
});
export const useCreateMemoryReview = F.mut(
  (v: { input: S.CreateMemoryReviewInput; idempotencyKey: string }) =>
    mr.create({
      headers: { 'idempotency-key': v.idempotencyKey },
      query: { scope: 'own' },
      body: v.input,
    }),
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
  F.inv(c, AM.list(id), AM.file(id), MK.versionsAll, MK.reviewsAll);
});
export const useDeleteAgentMemoryFile = F.sIdPM('name', a.deleteMemory, (id) => (c, _, name) => {
  c.removeQueries({ queryKey: AM.file(id, name) });
  F.inv(c, AM.list(id), AM.file(id), MK.versionsAll, MK.reviewsAll);
});
export const useWriteAgentRule = F.sIdBodyM('slug', a.writeRule, (id) => [agentKeys.rules(id)]);
export const useDeleteAgentRule = F.sIdPM('slug', a.deleteRule, (id) => [agentKeys.rules(id)]);
export const useWriteAgentOutputStyle = F.sIdBodyM('slug', a.writeOutputStyle, (id) => [
  agentKeys.outputStyles(id),
]);
export const useUnselectAgentOutputStyle = F.sIdPM('slug', a.unselectOutputStyle, (id) => [
  agentKeys.outputStyles(id),
]);
export const useDeleteAgentOutputStyle = F.sIdPM('slug', a.deleteOutputStyle, (id) => [
  agentKeys.outputStyles(id),
]);
