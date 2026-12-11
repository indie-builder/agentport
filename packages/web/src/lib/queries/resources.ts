import type * as S from '@agentport/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';

import { api, ApiError, type EvalSampleCandidate, type EvalTarget, type RunList, type RunQuery } from '../api.js';
import { rpc } from '../orpc.js';
import { toast, toastError, toastSuccess } from '../toast.js';
import { useDebouncedValue } from '../use-debounced-value.js';
import * as F from './_factory.js';
import { useCursorList } from './client.js';
import { mergeRunQuestions, useRefetchWhenRunEnds, withRunQuestion } from './run-questions.js';

// --- Runs ---
export interface RunQuestionList {
  items: S.PublicRunQuestion[];
}
const runKeys = {
  all: F.RUNS_QUERY_KEY,
  list: (q: RunQuery = {}) =>
    ['runs', q.agentId ?? null, q.status ?? null, q.trigger ?? null, q.since ?? null, q.limit ?? 50] as const,
  detail: F.k('run'),
  approvals: F.kn('run-approvals'),
  feedback: F.k('run-feedback'),
  feedbackAll: ['run-feedback'] as const,
  questions: F.k('run-questions'),
};
export const runQuestionsQueryKey = runKeys.questions;
export const useRuns = (query: RunQuery = {}, enabled = true) =>
  useCursorList<RunList>({
    queryKey: runKeys.list(query),
    queryFn: (c, s) => rpc.runs.list({ query: { ...query, ...(c ? { cursor: c } : {}) } }, F.sig(s)),
    enabled,
    staleTime: 5_000,
    refetchInterval: (q) =>
      q.state.data?.pages.some((p) => p.items.some((r) => r.status === 'queued' || r.status === 'running'))
        ? 5_000
        : false,
  });
export const runQuery = F.qOpt(runKeys.detail, rpc.runs.detail, { staleTime: 5_000 });
export const useRun = (id: string, poll = true) =>
  useQuery({
    ...runQuery(id),
    refetchInterval: (q) =>
      poll && (q.state.data?.run.status === 'running' || q.state.data?.run.status === 'queued') ? 2_000 : false,
  });
export const useRunApprovals = (runId: string | null, active = true) => {
  const queryKey = useMemo(() => runKeys.approvals(runId), [runId]);
  useRefetchWhenRunEnds(runId ?? '', active, queryKey);
  return F.useQ(queryKey, () => rpc.runs.approvals({ params: { id: runId ?? '' } }), {
    enabled: runId !== null,
    refetchInterval: active ? 2_000 : false,
  });
};
const runApp = <T>(fn: (a: { params: { id: string }; body: { approvalId: string } }) => Promise<T>) =>
  F.mut(
    (v: { runId: string; approvalId: string }) => fn({ params: { id: v.runId }, body: { approvalId: v.approvalId } }),
    (c, _, v) => F.inv(c, runKeys.approvals(v.runId)),
  );
export const useApproveRun = runApp(rpc.runs.approve);
export const useDenyRun = runApp(rpc.runs.deny);
export const useCancelRun = F.mut(
  async (runId: string) => {
    await rpc.chat.cancelRun({ params: { runId } });
  },
  (c, _, id) => F.inv(c, runKeys.detail(id), runKeys.all),
);
export const useRunFeedback = F.idQ(runKeys.feedback, rpc.runs.feedback, { staleTime: 5_000 });
export const useSubmitRunFeedback = F.mut(
  ({ runId, ...body }: { runId: string } & S.SubmitRunFeedback) =>
    rpc.runs.submitFeedback({ params: { id: runId }, body }),
  (c, _, v) => F.inv(c, runKeys.feedback(v.runId)),
);
export const useRunQuestions = (runId: string | null, active = true) => {
  const c = useQueryClient();
  const queryKey = useMemo(() => runQuestionsQueryKey(runId ?? ''), [runId]);
  useRefetchWhenRunEnds(runId ?? '', active, queryKey);
  return F.useQ<RunQuestionList>(
    queryKey,
    async () => ({
      items: mergeRunQuestions(
        c.getQueryData<RunQuestionList>(queryKey)?.items,
        (await rpc.runs.questions({ params: { id: runId ?? '' } })).items,
      ),
    }),
    { enabled: runId !== null, staleTime: 5_000, refetchInterval: active ? 2_000 : false },
  );
};
export const useRespondToQuestion = F.mut(
  (v: { runId: string; requestId: string; response: S.PublicQuestionResponse }) =>
    rpc.runs.respondToQuestion({
      params: { id: v.runId, requestId: v.requestId },
      body: v.response,
    }),
  async (c, q) => {
    const queryKey = runQuestionsQueryKey(q.runId);
    await c.cancelQueries({ queryKey });
    c.setQueryData<RunQuestionList>(queryKey, (p) => ({ items: withRunQuestion(p?.items, q) }));
  },
);
export const useRerun = F.mut((input: S.ChatRequest) => api.sendChat(input), [runKeys.all]);

// --- Servers & Tools ---
export const SERVERS_QUERY_KEY = F.SERVERS_QUERY_KEY;
const sv = rpc.servers;
const SVK = {
  all: SERVERS_QUERY_KEY,
  tools: F.k('tools'),
  impact: F.k('server-impact'),
  token: F.k('server-token'),
};
export const useServers = F.flatQ(SVK.all, sv.list);
export const toolsQuery = F.qOpt(SVK.tools, sv.tools.list, { staleTime: 60_000 });
export const useTools = (id: string | null) => useQuery({ ...toolsQuery(id ?? ''), enabled: id !== null });
export const useServerImpact = F.idQ(SVK.impact, sv.impact, {
  staleTime: 0,
  refetchOnMount: 'always',
});
export const useUpdateServer = () =>
  F.useOptMut<
    S.Server,
    { id: string; input: Partial<S.ServerInput>; expectedUpdatedAt?: string },
    F.CursorPages<S.Server>
  >(
    ({ id, input, expectedUpdatedAt }) =>
      sv.update({
        params: { id },
        body: { ...input, ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}) },
      }),
    SVK.all,
    (o, { id, input }) => F.mapPages(o, (it) => it.map((x) => (x.id === id ? ({ ...x, ...input } as S.Server) : x))),
    { onSettled: [SVK.all, F.OVERVIEW_QUERY_KEY] },
  );
export const useCreateServer = F.bodyM(sv.create, [SVK.all, F.OVERVIEW_QUERY_KEY]);
export const useDeleteServer = () =>
  F.useOptMut<void, string, F.CursorPages<S.Server>>(
    (id) => sv.delete({ params: { id } }),
    SVK.all,
    (o, id) => F.mapPages(o, (it) => it.filter((x) => x.id !== id)),
    { onSettled: [SVK.all, F.AGENTS_QUERY_KEY, F.OVERVIEW_QUERY_KEY] },
  );
export const useTestServer = F.mut(
  ({ id, runtimeEnvironmentId }: { id: string; runtimeEnvironmentId?: string | null }) =>
    sv.test({
      params: { id },
      ...(runtimeEnvironmentId ? { body: { runtimeEnvironmentId } } : {}),
    }),
  [SVK.all],
);
export const useImportMcpFile = F.wrapM('mcpJson', sv.importFile, [SVK.all]);
export const useServerToken = (id: string) =>
  F.useQ(
    SVK.token(id),
    async () => {
      const { maskedToken, endpoint } = await sv.token({ params: { id } });
      return { token: maskedToken, endpoint };
    },
    { staleTime: 0 },
  );
export const useRotateServerToken = (id: string) =>
  F.useMut(
    () => sv.rotateToken({ params: { id } }),
    (c, data) => {
      c.setQueryData(SVK.token(id), data);
      F.inv(c, SVK.all);
    },
  );
export const useBatchSetToolsEnabled = F.sBodyM(sv.tools.batchSetEnabled, (id) => [SVK.tools(id)]);
export const useTestInvokeTool = F.sIdBodyM('toolId', sv.tools.testInvoke);
export const useCreateTool = F.sBodyM(sv.tools.create, (id) => [SVK.tools(id)]);
export const usePreviewOpenApi = F.sFieldM('spec', sv.tools.previewOpenApi);
export const useImportOpenApi = F.sBodyM(sv.tools.importOpenApi, (id) => [SVK.tools(id)]);
const patchTool = (id: string) => (c: Parameters<typeof F.inv>[0], tool: S.ApiTool) => {
  c.setQueryData<S.ApiTool[]>(SVK.tools(id), (o) => o?.map((x) => (x.id === tool.id ? tool : x)));
  F.inv(c, SVK.tools(id));
};
export const useSetToolEnabled = (id: string) =>
  F.useMut(
    (v: { toolId: string; enabled?: boolean; approvalMode?: S.ApiTool['approvalMode'] }) =>
      sv.tools.update({
        params: { id, toolId: v.toolId },
        body: {
          ...(v.enabled === undefined ? {} : { enabled: v.enabled }),
          ...(v.approvalMode === undefined ? {} : { approvalMode: v.approvalMode }),
        },
      }),
    patchTool(id),
  );
export const useUpdateTool = (id: string) =>
  F.useMut(
    (v: { toolId: string; patch: Partial<S.ApiToolInput> & { enabled?: boolean } }) =>
      sv.tools.update({ params: { id, toolId: v.toolId }, body: v.patch }),
    patchTool(id),
  );
export const useDeleteTool = (id: string) =>
  F.useOptMut<void, string, S.ApiTool[]>(
    (toolId) => sv.tools.delete({ params: { id, toolId } }),
    SVK.tools(id),
    (o, toolId) => o?.filter((x) => x.id !== toolId),
    { onSettled: [SVK.tools(id)] },
  );

// --- Skills & Market ---
export const SKILLS_QUERY_KEY = F.SKILLS_QUERY_KEY;
const sk = rpc.skills;
const SKK = {
  all: SKILLS_QUERY_KEY,
  list: (st: string | undefined) => [...SKILLS_QUERY_KEY, st ?? 'all'] as const,
  files: F.k('skill-files'),
  market: (v: S.MarketView, q: string) => ['market-skills', v, q] as const,
};
export const useSkillDraftFromRun = F.idM(rpc.runs.skillDraft, [SKK.all]);
export const useSkills = (o: { status?: S.Skill['status'] | undefined; enabled?: boolean | undefined } = {}) =>
  F.useFlat(
    SKK.list(o.status),
    (c) =>
      sk.list({
        query: { ...(o.status ? { status: o.status } : {}), ...(c ? { cursor: c } : {}) },
      }),
    { enabled: o.enabled ?? true },
  );
export const useCreateSkill = F.bodyM(sk.create, [SKK.all]);
export const useImportSkillFile = F.wrapM('skillMd', sk.importFile, [SKK.all]);
export function useMarketSkills(view: S.MarketView, query: string) {
  const settled = useDebouncedValue(query.trim(), 300);
  const res = F.useQ(
    SKK.market(view, settled),
    ({ signal }) => rpc.market.list({ query: { view, ...(settled ? { q: settled } : {}) } }, F.sig(signal)),
    { enabled: settled.length === 0 || settled.length >= 2, staleTime: 5 * 60_000 },
  );
  return { ...res, isDebouncing: settled !== query.trim() };
}
export const useInstallMarketSkill = F.bodyM(
  rpc.market.install,
  (c, { skill, warnings }) => {
    toastSuccess(`已安装「${skill.name}」`);
    for (const w of warnings) toast.info(w);
    c.setQueriesData<F.CursorPages<S.SkillWithAgentCount>>({ queryKey: SKK.all }, (o) => {
      const [first, ...rest] = o?.pages ?? [];
      return o && first
        ? {
            ...o,
            pages: [{ ...first, items: [{ ...skill, agentCount: 0 }, ...first.items] }, ...rest],
          }
        : o;
    });
    F.inv(c, SKK.all);
  },
  { onError: toastError },
);
export const useUpdateSkill = () => {
  const c = useQueryClient();
  return F.useMut(
    (v: { id: string; input: Partial<S.SkillInput>; expectedUpdatedAt?: string }) =>
      sk.update({
        params: { id: v.id },
        body: {
          ...v.input,
          ...(v.expectedUpdatedAt ? { expectedUpdatedAt: v.expectedUpdatedAt } : {}),
        },
      }),
    [SKK.all],
    {
      onError: (e) => {
        if (e instanceof ApiError && e.code === 'CONFLICT_STALE') F.inv(c, SKK.all);
      },
    },
  );
};
export const useSubmitSkill = F.idM(sk.submit, [SKK.all, F.AGENT_OPTIONS_QUERY_KEY]);
export const useApproveSkill = F.idM(sk.approve, [SKK.all, F.AGENT_OPTIONS_QUERY_KEY]);
export const useRejectSkill = F.pFieldM('id', 'note', sk.reject, [SKK.all, F.AGENT_OPTIONS_QUERY_KEY]);
export const useDeleteSkill = F.idM(sk.delete, [SKK.all, F.AGENTS_QUERY_KEY]);
export const useSkillFiles = (id: string, enabled = true) =>
  F.useQ(SKK.files(id), () => sk.files({ params: { id } }), { enabled });
export const useWriteSkillFile = F.sIdBodyM('path', sk.writeFile, (id) => (c, saved) => {
  const key = SKK.files(id);
  c.setQueryData<S.SkillFile[]>(key, (cur) =>
    cur
      ? cur.some((f) => f.path === saved.path)
        ? cur.map((f) => (f.path === saved.path ? saved : f))
        : [...cur, saved]
      : cur,
  );
  void c.invalidateQueries({ queryKey: key, refetchType: 'none' });
});
export const useDeleteSkillFile = (id: string) =>
  F.useMut(
    (path: string) => sk.deleteFile({ params: { id, path } }),
    (c, _, path) => {
      const key = SKK.files(id);
      c.setQueryData<S.SkillFile[]>(key, (cur) => cur?.filter((f) => f.path !== path));
      void c.invalidateQueries({ queryKey: key, refetchType: 'active' });
    },
  );

// --- Data Domains ---
const ddk = (s: string) => (id: string) => ['data-domains', id, s] as const;
const dataDomainKeys = {
  all: ['data-domains'] as const,
  list: ['data-domains', 'list'] as const,
  detail: F.k('data-domains'),
  versions: ddk('versions'),
  version: (id: string, v: string) => ['data-domains', id, 'versions', v] as const,
  enrichmentProposals: ddk('enrichment-proposals'),
  enrichmentProposal: (id: string, p: string) => ['data-domains', id, 'enrichment-proposals', p] as const,
  identities: ddk('identities'),
  queryLogs: (id: string, q: S.DataDomainQueryLogListQuery) => ['data-domains', id, 'query-logs', q] as const,
  queryLogsAll: ddk('query-logs'),
  approvals: (id: string, q: S.DataDomainQueryApprovalListQuery) => ['data-domains', id, 'approvals', q] as const,
  approvalsAll: ddk('approvals'),
};
const dd = rpc.dataDomains;
const ddAll = [dataDomainKeys.all] as const;
const ddLifecycleKeys = [
  dataDomainKeys.all,
  F.SERVERS_QUERY_KEY,
  F.AGENTS_QUERY_KEY,
  F.AGENT_OPTIONS_QUERY_KEY,
] as const;
export const dataDomainBuildShouldPoll = (v: Array<Pick<S.DataDomainVersion, 'status'>> | undefined) =>
  v?.some((x) => x.status === 'queued' || x.status === 'building') ?? false;
export const useDataDomains = F.flatQ(dataDomainKeys.list, dd.list);
export const useDataDomain = F.idQ(dataDomainKeys.detail, dd.detail);
export const useDataDomainVersions = F.idQ(dataDomainKeys.versions, dd.versions, {
  refetchInterval: (q) => (dataDomainBuildShouldPoll(q.state.data) ? 2_000 : false),
});
export const useDataDomainVersion = (id: string, versionId: string) =>
  F.useQ(dataDomainKeys.version(id, versionId), () => dd.versionDetail({ params: { id, versionId } }), {
    enabled: Boolean(versionId),
    refetchInterval: (q) => (dataDomainBuildShouldPoll(q.state.data ? [q.state.data] : undefined) ? 2_000 : false),
  });
export const useCreateDataDomain = F.bodyM(dd.create, ddLifecycleKeys);
export const useUpdateDataDomain = F.idPatM(dd.update, ddLifecycleKeys);
export const useDeleteDataDomain = F.idM(dd.remove, ddLifecycleKeys);
export const useCreateDataDomainVersion = F.pFieldM('id', 'projectFiles', dd.createVersion, ddAll);
export const useGenerateDataDomainMdl = F.idM(dd.generateMdl, ddAll);
export const useRebuildDataDomainVersion = F.sIdPM('versionId', dd.rebuildVersion, () => ddAll);
export const useDryPlanDataDomain = F.sIdBodyM('versionId', dd.dryPlan);
export const usePreviewDataDomainQuery = F.sIdBodyM('versionId', dd.previewQuery, (id) => [
  dataDomainKeys.queryLogsAll(id),
]);
export const usePublishDataDomain = F.pFieldM('id', 'versionId', dd.publish, ddAll);
export const useTestDataDomainConnection = F.bodyM(dd.testConnection);
export const useTestSavedDataDomainConnection = (id: string) =>
  F.useMut(() => dd.testSavedConnection({ params: { id } }));
export const useDataDomainEnrichmentProposals = F.idQ(dataDomainKeys.enrichmentProposals, dd.proposals, {
  refetchInterval: (q) =>
    q.state.data?.some((p) => p.status === 'queued' || p.status === 'generating') ? 2_000 : false,
});
export const useDataDomainEnrichmentProposal = (id: string, proposalId: string, enabled: boolean) =>
  F.useQ(dataDomainKeys.enrichmentProposal(id, proposalId), () => dd.proposalDetail({ params: { id, proposalId } }), {
    enabled: Boolean(proposalId) && enabled,
  });
export const useEnrichDataDomain = F.idInM(dd.enrich, ddAll);
export const useDecideDataDomainEnrichmentProposal = F.mut(
  (v: { id: string; proposalId: string; decision: 'approve' | 'reject' }) =>
    dd.decideProposal({
      params: { id: v.id, proposalId: v.proposalId },
      body: { decision: v.decision },
    }),
  ddAll,
);
export const useDataDomainIdentities = F.idQ(dataDomainKeys.identities, dd.identities);
export const useUpsertDataDomainIdentity = F.mut(
  (v: { id: string; businessId: string; properties: Record<string, string> }) =>
    dd.upsertIdentity({
      params: { id: v.id, businessId: v.businessId },
      body: { properties: v.properties },
    }),
  (c, _, v) => F.inv(c, dataDomainKeys.identities(v.id)),
);
export const useRemoveDataDomainIdentity = F.mut(
  (v: { id: string; businessId: string }) => dd.removeIdentity({ params: v }),
  (c, _, v) => F.inv(c, dataDomainKeys.identities(v.id)),
);
export const useDataDomainQueryLogs = (id: string, query: S.DataDomainQueryLogListQuery) =>
  useCursorList({
    queryKey: dataDomainKeys.queryLogs(id, query),
    queryFn: (c) => dd.queryLogs({ params: { id }, query: { ...query, ...(c ? { cursor: c } : {}) } }),
  });
export const useDataDomainQueryApprovals = (id: string, query: S.DataDomainQueryApprovalListQuery) =>
  useCursorList({
    queryKey: dataDomainKeys.approvals(id, query),
    queryFn: (c) => dd.approvals({ params: { id }, query: { ...query, ...(c ? { cursor: c } : {}) } }),
    refetchInterval: ({ state }) =>
      query.status === 'pending' || state.data?.pages.some((p) => p.items.some((i) => i.status === 'pending'))
        ? 8_000
        : false,
  });
export const useDecideDataDomainApproval = F.mut(
  (v: { id: string; approvalId: string; decision: 'approve' | 'reject'; note: string }) =>
    dd.decideApproval({
      params: { id: v.id, approvalId: v.approvalId },
      body: { decision: v.decision, note: v.note },
    }),
  (c, _, v) => F.inv(c, dataDomainKeys.approvalsAll(v.id)),
);

// --- Runtime Environments ---
const runtimeEnvironmentKeys = {
  all: ['runtime-environments'] as const,
  detail: F.k('runtime-environments'),
  versions: (id: string) => ['runtime-environments', id, 'versions'] as const,
  version: (id: string, v: string) => ['runtime-environments', id, 'versions', v] as const,
};
const re = rpc.runtimeEnvironments;
const reAll = [runtimeEnvironmentKeys.all] as const;
const rePoll = (v: Array<Pick<S.RuntimeEnvironmentVersionSummary, 'status'>> | undefined) =>
  v?.some((x) => x.status === 'queued' || x.status === 'building') ? 2_000 : false;
export const useRuntimeEnvironments = F.flatQ(runtimeEnvironmentKeys.all, re.list);
export const useRuntimeEnvironment = F.idQ(runtimeEnvironmentKeys.detail, re.detail);
export const useRuntimeEnvironmentVersions = F.idQ(runtimeEnvironmentKeys.versions, re.versions, {
  refetchInterval: (q) => rePoll(q.state.data),
});
export const useRuntimeEnvironmentVersion = (id: string, versionId: string) =>
  F.useQ(runtimeEnvironmentKeys.version(id, versionId), () => re.versionDetail({ params: { id, versionId } }), {
    enabled: Boolean(versionId),
    refetchInterval: (q) => rePoll(q.state.data ? [q.state.data] : undefined),
  });
export const useCreateRuntimeEnvironment = F.bodyM(re.create, reAll);
export const useUpdateRuntimeEnvironment = F.idPatM(re.update, reAll);
export const useDeleteRuntimeEnvironment = F.idM(re.remove, reAll);
export const useBuildRuntimeEnvironment = F.idM(re.build, reAll);
export const usePublishRuntimeEnvironment = F.pFieldM('id', 'versionId', re.publish, reAll);

// --- Eval ---
const ev = rpc.eval;
const EK = {
  cases: (id: string | null) => ['eval-cases', id, 50] as const,
  casesAll: ['eval-cases'] as const,
  casesBy: F.k('eval-cases'),
  samples: F.k('eval-samples'),
  runs: (id: string | null) => ['eval-runs', id, 50] as const,
  runsAll: ['eval-runs'] as const,
  run: F.kn('eval-run'),
  runAll: ['eval-run'] as const,
  cmp: (b: string | null, h: string | null) => ['eval-comparison', b, h] as const,
};
export const useEvalCases = (agentId: string | null) =>
  useCursorList({
    queryKey: EK.cases(agentId),
    queryFn: (c, s) => ev.cases.list({ query: F.pg(50, c, agentId ? { agentId } : {}) }, F.sig(s)),
    enabled: agentId !== null,
    staleTime: 0,
  });
export const useCreateEvalCase = F.bodyM(ev.cases.create, [EK.casesAll]);
export const useCreateEvalCaseFromRun = F.bodyM(ev.cases.fromRun, async (c, created, input) => {
  const key = EK.samples(created.agentId);
  await c.cancelQueries({ queryKey: key });
  c.setQueryData<EvalSampleCandidate[]>(key, (o) => o?.filter((x) => x.runId !== input.runId));
  F.inv(c, key, EK.casesAll, runKeys.feedbackAll);
});
export const useSampleEvalCandidates = (agentId: string) =>
  F.useQ(EK.samples(agentId), () => ev.cases.sampleCandidates({ query: { agentId } }), {
    enabled: Boolean(agentId),
    staleTime: 0,
  });
export const useImportEvalDataset = F.bodyM(ev.cases.import, (c, _, v) => F.inv(c, EK.casesBy(v.agentId)));
export const useUpdateEvalCase = F.idInM(ev.cases.update, [EK.casesAll]);
export const useDeleteEvalCase = F.idM(ev.cases.remove, [EK.casesAll]);
export const useEvalRuns = (agentId: string | null) =>
  useCursorList({
    queryKey: EK.runs(agentId),
    queryFn: (c, s) => ev.runs.list({ query: F.pg(50, c, agentId ? { agentId } : {}) }, F.sig(s)),
    enabled: agentId !== null,
    refetchInterval: (q) =>
      q.state.data?.pages.flatMap((p) => p.items).some((r) => r.status === 'running') ? 3_000 : false,
  });
export const useStartEvalRun = F.mut(
  (v: { agentId: string; target?: EvalTarget }) =>
    ev.runs.create({ body: { agentId: v.agentId, target: v.target ?? 'published' } }),
  [EK.runsAll],
);
export const useCancelEvalRun = F.idM(ev.runs.cancel, [EK.runsAll, EK.runAll]);
export const useEvalRun = F.nPQ('id', EK.run, ev.runs.detail, {
  refetchInterval: (q) => (q.state.data?.evalRun.status === 'running' ? 2_000 : false),
});
export const useEvalComparison = (b: string | null, h: string | null) =>
  F.useQ(EK.cmp(b, h), () => ev.runs.compare({ params: { id: b ?? '' }, query: { head: h ?? '' } }), {
    enabled: b !== null && h !== null && b !== h,
  });
