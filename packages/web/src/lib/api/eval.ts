import type { EvalDataset, EvalRunExport } from '@agentport/shared';
import type { ApiClient } from '../orpc.js';
import { rpc } from '../orpc.js';
import { type ApiOutput, byBody, byId, byIdBody, byOptQuery, nativeRequest } from './shared.js';

export type { EvalComparison, EvalRun, EvalRunStatus } from '@agentport/shared';
export type EvalTarget = NonNullable<
  Parameters<ApiClient['eval']['runs']['create']>[0]['body']['target']
>;
type EvalCasePage = ApiOutput<ApiClient['eval']['cases']['list']>;
export type EvalCase = EvalCasePage['items'][number];
export type EvalSampleCandidate = ApiOutput<ApiClient['eval']['cases']['sampleCandidates']>[number];
type EvalRunDetail = ApiOutput<ApiClient['eval']['runs']['detail']>;
export type EvalResult = EvalRunDetail['results'][number];

export default {
  evalCases: byOptQuery(rpc.eval.cases.list),
  createEvalCase: byBody(rpc.eval.cases.create),
  createEvalCaseFromRun: byBody(rpc.eval.cases.fromRun),
  sampleEvalCandidates: (input: { agentId: string; limit?: number }) =>
    rpc.eval.cases.sampleCandidates({
      query: {
        agentId: input.agentId,
        ...(input.limit === undefined ? {} : { limit: input.limit }),
      },
    }),
  updateEvalCase: byIdBody(rpc.eval.cases.update),
  deleteEvalCase: byId(rpc.eval.cases.remove),
  exportEvalDataset: (agentId: string) =>
    nativeRequest<EvalDataset>(`/eval/cases/export?agentId=${encodeURIComponent(agentId)}`),
  importEvalDataset: (agentId: string, dataset: EvalDataset) =>
    rpc.eval.cases.import({ body: { agentId, dataset } }),
  evalRuns: byOptQuery(rpc.eval.runs.list),
  startEvalRun: (agentId: string, target: EvalTarget = 'published') =>
    rpc.eval.runs.create({ body: { agentId, target } }),
  cancelEvalRun: byId(rpc.eval.runs.cancel),
  evalRun: byId(rpc.eval.runs.detail),
  exportEvalRun: (id: string) =>
    nativeRequest<EvalRunExport>(`/eval/runs/${encodeURIComponent(id)}/export`),
  compareEvalRuns: (baseId: string, headId: string) =>
    rpc.eval.runs.compare({ params: { id: baseId }, query: { head: headId } }),
};
