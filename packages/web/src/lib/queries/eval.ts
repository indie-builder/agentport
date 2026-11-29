import { api, type EvalSampleCandidate, type EvalTarget } from '../api.js';
import { idQ, mut, pairMut, useCursor, useQ } from './client.js';
import { runKeys } from './runs.js';

const PAGE = 50;
const k = {
  cases: (agentId: string | null) => ['eval-cases', agentId, PAGE] as const,
  casesAll: ['eval-cases'] as const,
  casesByAgent: (agentId: string) => ['eval-cases', agentId] as const,
  samples: (agentId: string) => ['eval-samples', agentId] as const,
  runs: (agentId: string | null) => ['eval-runs', agentId, PAGE] as const,
  runsAll: ['eval-runs'] as const,
  run: (id: string | null) => ['eval-run', id] as const,
  runAll: ['eval-run'] as const,
  comparison: (baseId: string | null, headId: string | null) =>
    ['eval-comparison', baseId, headId] as const,
};

export const useEvalCases = (agentId: string | null) =>
  useCursor(
    k.cases(agentId),
    (c, s) =>
      api.evalCases(
        {
          ...(agentId === null ? {} : { agentId }),
          limit: PAGE,
          ...(c === undefined ? {} : { cursor: c }),
        },
        s,
      ),
    { enabled: agentId !== null, staleTime: 0 },
  );

export const useCreateEvalCase = mut(api.createEvalCase, [k.casesAll]);
export const useCreateEvalCaseFromRun = mut(api.createEvalCaseFromRun, undefined, {
  onSuccess: async (created, input, _c, client) => {
    const key = k.samples(created.agentId);
    await client.cancelQueries({ queryKey: key });
    client.setQueryData<EvalSampleCandidate[]>(key, (old) =>
      old?.filter((c) => c.runId !== input.runId),
    );
    void client.invalidateQueries({ queryKey: key });
    void client.invalidateQueries({ queryKey: k.casesAll });
    void client.invalidateQueries({ queryKey: runKeys.feedbackAll });
  },
});
export const useSampleEvalCandidates = (agentId: string) =>
  useQ(k.samples(agentId), () => api.sampleEvalCandidates({ agentId }), {
    enabled: Boolean(agentId),
    staleTime: 0,
  });
export const useImportEvalDataset = pairMut(
  'agentId',
  'dataset',
  api.importEvalDataset,
  (_r, i) => [k.casesByAgent(i.agentId)],
);
export const useUpdateEvalCase = pairMut('id', 'input', api.updateEvalCase, [k.casesAll]);
export const useDeleteEvalCase = mut(api.deleteEvalCase, [k.casesAll]);

export const useEvalRuns = (agentId: string | null) =>
  useCursor(
    k.runs(agentId),
    (c, s) =>
      api.evalRuns(
        {
          ...(agentId === null ? {} : { agentId }),
          limit: PAGE,
          ...(c === undefined ? {} : { cursor: c }),
        },
        s,
      ),
    {
      enabled: agentId !== null,
      refetchInterval: (q) =>
        q.state.data?.pages.flatMap((p) => p.items).some((r) => r.status === 'running')
          ? 3_000
          : false,
    },
  );
export const useStartEvalRun = mut(
  (v: { agentId: string; target?: EvalTarget }) => api.startEvalRun(v.agentId, v.target),
  [k.runsAll],
);
export const useCancelEvalRun = mut(api.cancelEvalRun, [k.runsAll, k.runAll]);
export const useEvalRun = idQ(k.run, api.evalRun, {
  refetchInterval: (q) => (q.state.data?.evalRun.status === 'running' ? 2_000 : false),
});
export const useEvalComparison = (baseId: string | null, headId: string | null) =>
  useQ(k.comparison(baseId, headId), () => api.compareEvalRuns(baseId ?? '', headId ?? ''), {
    enabled: baseId !== null && headId !== null && baseId !== headId,
  });
