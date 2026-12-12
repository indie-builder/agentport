import type * as S from '@agentport/shared';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';

import { api, ApiError, type EvalSampleCandidate, type EvalTarget } from '../api.js';
import { type ApiClient, rpc } from '../orpc.js';
import { toast, toastError, toastSuccess } from '../toast.js';
import { useDebouncedValue } from '../use-debounced-value.js';
import * as F from './_factory.js';
import {
  dataDomainsInfiniteQuery,
  evalCasesInfiniteQuery,
  evalRunsInfiniteQuery,
  runQuery,
  runsInfiniteQuery,
  runtimeEnvironmentsInfiniteQuery,
  serversInfiniteQuery,
  skillsInfiniteQuery,
} from './preload.js';

export { runQuery };

export type RunQuestionList = F.RunQuestionList;

// --- Runs ---
type RunQuery = Omit<Parameters<ApiClient['runs']['list']>[0]['query'], 'limit'> & { limit?: number };
const k = F.k;
const RK = {
  all: F.RUNS_QUERY_KEY,
  detail: k('run'),
  approvals: F.kn('run-approvals'),
  feedback: k('run-feedback'),
  feedbackAll: ['run-feedback'] as const,
};
export const runQuestionsQueryKey = k('run-questions');
export const useRuns = (q: RunQuery = {}, enabled = true) =>
  useInfiniteQuery({
    ...runsInfiniteQuery(q),
    enabled,
    refetchInterval: F.pollPages(5_000, F.isActive),
  });
export const useRun = (id: string, poll = true) =>
  useQuery({ ...runQuery(id), refetchInterval: F.poll(2_000, (d) => poll && F.isActive(d.run)) });
export const useRunApprovals = (runId: string | null, active = true) => {
  const key = useMemo(() => RK.approvals(runId), [runId]);
  F.useRefetchWhenRunEnds(runId ?? '', active, key);
  return F.useQ(key, ({ signal }) => rpc.runs.approvals({ params: { id: runId ?? '' } }, F.sig(signal)), {
    enabled: runId !== null,
    refetchInterval: active ? 2_000 : false,
  });
};
export const useApproveRun = F.asIdBodyM('runId', rpc.runs.approve, (c, _, v) => F.inv(c, RK.approvals(v.runId)));
export const useDenyRun = F.asIdBodyM('runId', rpc.runs.deny, (c, _, v) => F.inv(c, RK.approvals(v.runId)));
export const useCancelRun = F.pM('runId', rpc.chat.cancelRun, (c, _, id) => F.inv(c, RK.detail(id), RK.all));
export const useRunFeedback = F.idQ(RK.feedback, rpc.runs.feedback, { staleTime: 5_000 });
export const useSubmitRunFeedback = F.asIdBodyM('runId', rpc.runs.submitFeedback, (c, _, v) =>
  F.inv(c, RK.feedback(v.runId)),
);
export const useRunQuestions = (runId: string | null, active = true, poll = active) => {
  const key = useMemo(() => runQuestionsQueryKey(runId ?? ''), [runId]);
  return F.useRunQuestionsBase(
    runId ?? '',
    active,
    key,
    (signal) => rpc.runs.questions({ params: { id: runId ?? '' } }, F.sig(signal)),
    {
      enabled: runId !== null,
      staleTime: 5_000,
      poll,
    },
  );
};
export const useRespondToQuestion = () =>
  F.useRespondQuestionBase(
    ({ runId: id, requestId, response }) => rpc.runs.respondToQuestion({ params: { id, requestId }, body: response }),
    runQuestionsQueryKey,
  );
export const useRerun = F.mut((input: S.ChatRequest) => api.sendChat(input), [RK.all]);

// --- Servers & Tools ---
export const SERVERS_QUERY_KEY = F.SERVERS_QUERY_KEY;
const sv = rpc.servers;
const SV_TOOLS = k('tools');
const SV_TOK = k('server-token');
export const useServers = (enabled = true) => useInfiniteQuery({ ...serversInfiniteQuery, enabled, select: F.flat });
export const toolsQuery = F.qOpt(SV_TOOLS, sv.tools.list, F.M1);
export const useTools = (id: string | null) => useQuery({ ...toolsQuery(id ?? ''), enabled: id !== null });
export const useServerImpact = F.idQ(k('server-impact'), sv.impact, { staleTime: 0, refetchOnMount: 'always' });
export const useUpdateServer = F.optPagesM<
  S.Server,
  { id: string; input: Partial<S.ServerInput>; expectedUpdatedAt?: string },
  S.Server
>(
  (v) => sv.update(F.verBody(v)),
  SERVERS_QUERY_KEY,
  (it, { id, input }) => it.map((x) => (x.id === id ? ({ ...x, ...input } as S.Server) : x)),
  [SERVERS_QUERY_KEY, F.OVERVIEW_QUERY_KEY],
);
export const useCreateServer = F.bodyM(sv.create, [SERVERS_QUERY_KEY, F.OVERVIEW_QUERY_KEY]);
export const useDeleteServer = F.optPagesM<void, string, S.Server>(
  (id) => sv.delete({ params: { id } }),
  SERVERS_QUERY_KEY,
  (it, id) => it.filter((x) => x.id !== id),
  [SERVERS_QUERY_KEY, F.AGENTS_QUERY_KEY, F.OVERVIEW_QUERY_KEY],
);
export const useTestServer = F.mut(
  ({ id, runtimeEnvironmentId }: { id: string; runtimeEnvironmentId?: string | null }) =>
    sv.test({ params: { id }, ...(runtimeEnvironmentId ? { body: { runtimeEnvironmentId } } : {}) }),
  [SERVERS_QUERY_KEY],
);
export const useImportMcpFile = F.wrapM('mcpJson', sv.importFile, [SERVERS_QUERY_KEY]);
export const useServerToken = (id: string) =>
  F.useQ(
    SV_TOK(id),
    async ({ signal }) => {
      const { maskedToken: token, endpoint } = await sv.token({ params: { id } }, F.sig(signal));
      return { token, endpoint };
    },
    F.ST0,
  );
export const useRotateServerToken = (id: string) =>
  F.useMut(
    () => sv.rotateToken({ params: { id } }),
    (c, data) => {
      c.setQueryData(SV_TOK(id), data);
      F.inv(c, SERVERS_QUERY_KEY);
    },
  );
export const useBatchSetToolsEnabled = F.sBodyM(sv.tools.batchSetEnabled, (id) => [SV_TOOLS(id)]);
export const useTestInvokeTool = F.sIdBodyM('toolId', sv.tools.testInvoke);
export const useCreateTool = F.sBodyM(sv.tools.create, (id) => [SV_TOOLS(id)]);
export const usePreviewOpenApi = F.sFieldM('spec', sv.tools.previewOpenApi);
export const useImportOpenApi = F.sBodyM(sv.tools.importOpenApi, (id) => [SV_TOOLS(id)]);
const patchTool = (id: string) => (c: Parameters<typeof F.inv>[0], tool: S.ApiTool) => {
  c.setQueryData<S.ApiTool[]>(SV_TOOLS(id), (o) => o?.map((x) => (x.id === tool.id ? tool : x)));
  F.inv(c, SV_TOOLS(id));
};
export const useSetToolEnabled = (id: string) =>
  F.useMut(
    ({ toolId, ...rest }: { toolId: string; enabled?: boolean; approvalMode?: S.ApiTool['approvalMode'] }) =>
      sv.tools.update({ params: { id, toolId }, body: F.def(rest) }),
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
    SV_TOOLS(id),
    (o, tid) => o?.filter((x) => x.id !== tid),
    {
      onSettled: [SV_TOOLS(id)],
    },
  );

// --- Skills & Market ---
export const SKILLS_QUERY_KEY = F.SKILLS_QUERY_KEY;
const sk = rpc.skills;
const SK_FILES = k('skill-files');
const skOpt = [SKILLS_QUERY_KEY, F.AGENT_OPTIONS_QUERY_KEY] as const;
export const useSkillDraftFromRun = F.idM(rpc.runs.skillDraft, [SKILLS_QUERY_KEY]);
export const useSkills = (o: { status?: S.Skill['status'] | undefined; enabled?: boolean | undefined } = {}) =>
  useInfiniteQuery({ ...skillsInfiniteQuery(o.status), enabled: o.enabled ?? true, select: F.flat });
export const useCreateSkill = F.bodyM(sk.create, [SKILLS_QUERY_KEY]);
export const useImportSkillFile = F.wrapM('skillMd', sk.importFile, [SKILLS_QUERY_KEY]);
export function useMarketSkills(view: S.MarketView, query: string) {
  const settled = useDebouncedValue(query.trim(), 300);
  const res = F.useQ(
    ['market-skills', view, settled],
    ({ signal }) => rpc.market.list({ query: { view, ...(settled ? { q: settled } : {}) } }, F.sig(signal)),
    { enabled: settled.length === 0 || settled.length >= 2, ...F.M5 },
  );
  return { ...res, isDebouncing: settled !== query.trim() };
}
export const useInstallMarketSkill = F.bodyM(
  rpc.market.install,
  (c, { skill, warnings }) => {
    toastSuccess(`已安装「${skill.name}」`);
    for (const w of warnings) toast.info(w);
    c.setQueriesData<F.CursorPages<S.SkillWithAgentCount>>({ queryKey: SKILLS_QUERY_KEY }, (o) => {
      const [first, ...rest] = o?.pages ?? [];
      return o && first
        ? { ...o, pages: [{ ...first, items: [{ ...skill, agentCount: 0 }, ...first.items] }, ...rest] }
        : o;
    });
    F.inv(c, SKILLS_QUERY_KEY);
  },
  { onError: toastError },
);
export const useUpdateSkill = () => {
  const c = useQueryClient();
  return F.useMut(
    (v: { id: string; input: Partial<S.SkillInput>; expectedUpdatedAt?: string }) => sk.update(F.verBody(v)),
    [SKILLS_QUERY_KEY],
    {
      onError: (e) => {
        if (e instanceof ApiError && e.code === 'CONFLICT_STALE') F.inv(c, SKILLS_QUERY_KEY);
      },
    },
  );
};
export const useSubmitSkill = F.idM(sk.submit, skOpt);
export const useApproveSkill = F.idM(sk.approve, skOpt);
export const useRejectSkill = F.pFieldM('id', 'note', sk.reject, skOpt);
export const useDeleteSkill = F.idM(sk.delete, [SKILLS_QUERY_KEY, F.AGENTS_QUERY_KEY]);
export const useSkillFiles = (id: string, enabled = true) =>
  F.useQ(SK_FILES(id), ({ signal }) => sk.files({ params: { id } }, F.sig(signal)), { enabled });
export const useWriteSkillFile = F.sIdBodyM('path', sk.writeFile, (id) => (c, saved) => {
  const key = SK_FILES(id);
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
      const key = SK_FILES(id);
      c.setQueryData<S.SkillFile[]>(key, (cur) => cur?.filter((f) => f.path !== path));
      void c.invalidateQueries({ queryKey: key, refetchType: 'active' });
    },
  );

// --- Data Domains & Runtime Environments ---
const ddk = (s: string) => (id: string) => ['data-domains', id, s] as const;
const DD_ALL = ['data-domains'] as const;
const DD_ID = ddk('identities');
const dd = rpc.dataDomains;
const ddAll = [DD_ALL] as const;
const ddLife = [DD_ALL, F.SERVERS_QUERY_KEY, F.AGENTS_QUERY_KEY, F.AGENT_OPTIONS_QUERY_KEY] as const;
export const dataDomainBuildShouldPoll = (v: Array<Pick<S.DataDomainVersion, 'status'>> | undefined) =>
  v?.some((x) => x.status === 'queued' || x.status === 'building') ?? false;
const verDetailQ =
  <T extends { status: S.DataDomainVersion['status'] }>(
    ns: string,
    fn: (a: { params: { id: string; versionId: string } }, o?: { signal?: AbortSignal }) => Promise<T>,
  ) =>
  (id: string, versionId: string) =>
    F.useQ([ns, id, 'versions', versionId], ({ signal }) => fn({ params: { id, versionId } }, F.sig(signal)), {
      enabled: Boolean(versionId),
      refetchInterval: F.poll(2_000, (d) => dataDomainBuildShouldPoll([d])),
    });
export const useDataDomains = (enabled = true) =>
  useInfiniteQuery({ ...dataDomainsInfiniteQuery, enabled, select: F.flat });
export const useDataDomain = F.idQ(k('data-domains'), dd.detail);
export const useDataDomainVersions = F.idQ(ddk('versions'), dd.versions, {
  refetchInterval: F.poll(2_000, dataDomainBuildShouldPoll),
});
export const useDataDomainVersion = verDetailQ('data-domains', dd.versionDetail);
export const useCreateDataDomain = F.bodyM(dd.create, ddLife);
export const useUpdateDataDomain = F.idPatM(dd.update, ddLife);
export const useDeleteDataDomain = F.idM(dd.remove, ddLife);
export const useCreateDataDomainVersion = F.pFieldM('id', 'projectFiles', dd.createVersion, ddAll);
export const useGenerateDataDomainMdl = F.idM(dd.generateMdl, ddAll);
export const useRebuildDataDomainVersion = F.sIdPM('versionId', dd.rebuildVersion, () => ddAll);
export const useDryPlanDataDomain = F.sIdBodyM('versionId', dd.dryPlan);
export const usePreviewDataDomainQuery = F.sIdBodyM('versionId', dd.previewQuery, (id) => [ddk('query-logs')(id)]);
export const usePublishDataDomain = F.pFieldM('id', 'versionId', dd.publish, ddAll);
export const useTestDataDomainConnection = F.bodyM(dd.testConnection);
export const useTestSavedDataDomainConnection = (id: string) =>
  F.useMut(() => dd.testSavedConnection({ params: { id } }));
export const useDataDomainEnrichmentProposals = F.idQ(ddk('enrichment-proposals'), dd.proposals, {
  refetchInterval: F.poll(2_000, (d) => d.some((p) => p.status === 'queued' || p.status === 'generating')),
});
export const useDataDomainEnrichmentProposal = (id: string, proposalId: string, enabled: boolean) =>
  F.useQ(
    ['data-domains', id, 'enrichment-proposals', proposalId],
    ({ signal }) => dd.proposalDetail({ params: { id, proposalId } }, F.sig(signal)),
    {
      enabled: Boolean(proposalId) && enabled,
    },
  );
export const useEnrichDataDomain = F.idInM(dd.enrich, ddAll);
export const useDecideDataDomainEnrichmentProposal = F.p2BodyM('id', 'proposalId', dd.decideProposal, ddAll);
export const useDataDomainIdentities = F.idQ(DD_ID, dd.identities);
export const useUpsertDataDomainIdentity = F.p2BodyM('id', 'businessId', dd.upsertIdentity, (c, _, v) =>
  F.inv(c, DD_ID(v.id)),
);
export const useRemoveDataDomainIdentity = F.paramsM(dd.removeIdentity, (c, _, v) => F.inv(c, DD_ID(v.id)));
export const useDataDomainQueryLogs = (id: string, query: S.DataDomainQueryLogListQuery) =>
  F.useIdPage(['data-domains', id, 'query-logs', query], id, dd.queryLogs, 0, query);
export const useDataDomainQueryApprovals = (id: string, query: S.DataDomainQueryApprovalListQuery) =>
  F.useIdPage(['data-domains', id, 'approvals', query], id, dd.approvals, 0, query, {
    refetchInterval: ({ state }) =>
      query.status === 'pending' || state.data?.pages.some((p) => p.items.some((i) => i.status === 'pending'))
        ? 8_000
        : false,
  });
export const useDecideDataDomainApproval = F.p2BodyM('id', 'approvalId', dd.decideApproval, (c, _, v) =>
  F.inv(c, ddk('approvals')(v.id)),
);

const RE_ALL = ['runtime-environments'] as const;
const re = rpc.runtimeEnvironments;
const reAll = [RE_ALL] as const;
export const useRuntimeEnvironments = (enabled = true) =>
  useInfiniteQuery({ ...runtimeEnvironmentsInfiniteQuery, enabled, select: F.flat });
export const useRuntimeEnvironment = F.idQ(k('runtime-environments'), re.detail);
export const useRuntimeEnvironmentVersions = F.idQ((id) => ['runtime-environments', id, 'versions'], re.versions, {
  refetchInterval: F.poll(2_000, dataDomainBuildShouldPoll),
});
export const useRuntimeEnvironmentVersion = verDetailQ('runtime-environments', re.versionDetail);
export const useCreateRuntimeEnvironment = F.bodyM(re.create, reAll);
export const useUpdateRuntimeEnvironment = F.idPatM(re.update, reAll);
export const useDeleteRuntimeEnvironment = F.idM(re.remove, reAll);
export const useBuildRuntimeEnvironment = F.idM(re.build, reAll);
export const usePublishRuntimeEnvironment = F.pFieldM('id', 'versionId', re.publish, reAll);

// --- Eval ---
const ev = rpc.eval;
const EV_CASES = ['eval-cases'] as const;
const EV_RUNS = ['eval-runs'] as const;
const EV_SAMPLES = k('eval-samples');
export const useEvalCases = (agentId: string | null) =>
  useInfiniteQuery({ ...evalCasesInfiniteQuery(agentId), enabled: agentId !== null });
export const useCreateEvalCase = F.bodyM(ev.cases.create, [EV_CASES]);
export const useCreateEvalCaseFromRun = F.bodyM(ev.cases.fromRun, async (c, created, input) => {
  const key = EV_SAMPLES(created.agentId);
  await c.cancelQueries({ queryKey: key });
  c.setQueryData<EvalSampleCandidate[]>(key, (o) => o?.filter((x) => x.runId !== input.runId));
  F.inv(c, key, EV_CASES, RK.feedbackAll);
});
export const useSampleEvalCandidates = (agentId: string) =>
  F.useQ(EV_SAMPLES(agentId), ({ signal }) => ev.cases.sampleCandidates({ query: { agentId } }, F.sig(signal)), {
    enabled: Boolean(agentId),
    staleTime: 0,
  });
export const useImportEvalDataset = F.bodyM(ev.cases.import, (c, _, v) => F.inv(c, ['eval-cases', v.agentId]));
export const useUpdateEvalCase = F.idInM(ev.cases.update, [EV_CASES]);
export const useDeleteEvalCase = F.idM(ev.cases.remove, [EV_CASES]);
export const useEvalRuns = (agentId: string | null) =>
  useInfiniteQuery({
    ...evalRunsInfiniteQuery(agentId),
    enabled: agentId !== null,
    refetchInterval: F.pollPages(3_000, (r) => r.status === 'running'),
  });
export const useStartEvalRun = F.mut(
  ({ agentId, target = 'published' }: { agentId: string; target?: EvalTarget }) =>
    ev.runs.create({ body: { agentId, target } }),
  [EV_RUNS],
);
export const useCancelEvalRun = F.idM(ev.runs.cancel, [EV_RUNS, ['eval-run']]);
export const useEvalRun = F.nPQ('id', k('eval-run'), ev.runs.detail, {
  refetchInterval: F.poll(2_000, (d) => d.evalRun.status === 'running'),
});
export const useEvalComparison = (b: string | null, h: string | null) =>
  F.useQ(
    ['eval-comparison', b, h],
    ({ signal }) => ev.runs.compare({ params: { id: b ?? '' }, query: { head: h ?? '' } }, F.sig(signal)),
    {
      enabled: b !== null && h !== null && b !== h,
    },
  );
