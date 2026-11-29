import type { PublicQuestionResponse, RunListItem, RunStatus, RunTrigger } from '@agentport/shared';
import type { ApiClient } from '../orpc.js';
import { rpc } from '../orpc.js';
import {
  type ApiOutput,
  byId,
  byIdBody,
  byIdSig,
  byOptQuery,
  nativeRequest,
  querySearch,
} from './shared.js';

export type {
  RunDetail,
  RunListItem,
  RunStatus,
  RunStep,
  SubmitRunFeedback,
} from '@agentport/shared';

export type RunList = ApiOutput<ApiClient['runs']['list']>;
type ApprovalRequestList = ApiOutput<ApiClient['runs']['approvals']>;
export type ApprovalRequest = ApprovalRequestList['items'][number];
export type RunQuery = Omit<Parameters<ApiClient['runs']['list']>[0]['query'], 'limit'> & {
  limit?: number;
};

const r = rpc.runs;

export default {
  runApprovals: byId(r.approvals),
  approveRun: (id: string, approvalId: string) =>
    r.approve({ params: { id }, body: { approvalId } }),
  denyRun: (id: string, approvalId: string) => r.deny({ params: { id }, body: { approvalId } }),
  runs: byOptQuery<RunQuery, RunList>(r.list),
  exportRuns: (query: {
    agentId?: string;
    status?: RunStatus;
    trigger?: RunTrigger;
    since?: string;
  }) =>
    nativeRequest<{ format: string; exportedAt: string; items: RunListItem[] }>(
      `/runs/export${querySearch(query)}`,
    ),
  exportRun: (id: string) => nativeRequest<Record<string, unknown>>(`/runs/${id}/export`),
  run: byIdSig(r.detail),
  runQuestions: byId(r.questions),
  runFeedback: byId(r.feedback),
  submitRunFeedback: byIdBody(r.submitFeedback),
  respondToQuestion: (id: string, requestId: string, body: PublicQuestionResponse) =>
    r.respondToQuestion({ params: { id, requestId }, body }),
  skillDraftFromRun: byId(r.skillDraft),
};
