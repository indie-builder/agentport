import type { PublicQuestionResponse, PublicRunQuestion } from '@agentport/shared';
import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import {
  api,
  type RunDetail,
  type RunList,
  type RunQuery,
  type SubmitRunFeedback,
} from '../api.js';
import { mut, pairMut, useCursor, useIdQ, useQ } from './client.js';
import { applyRunQuestion, mergeRunQuestions, useRefetchWhenRunEnds } from './run-questions.js';

export const runKeys = {
  all: ['runs'] as const,
  list: (q: RunQuery = {}) =>
    [
      'runs',
      q.agentId ?? null,
      q.status ?? null,
      q.trigger ?? null,
      q.since ?? null,
      q.limit ?? 50,
    ] as const,
  detail: (runId: string) => ['run', runId] as const,
  approvals: (runId: string | null) => ['run-approvals', runId] as const,
  feedback: (runId: string) => ['run-feedback', runId] as const,
  feedbackAll: ['run-feedback'] as const,
  questions: (runId: string) => ['run-questions', runId] as const,
};
const k = runKeys;

export interface RunQuestionList {
  items: PublicRunQuestion[];
}

export const runQuestionsQueryKey = (runId: string) => k.questions(runId);

export const useRuns = (query: RunQuery = {}, enabled = true) =>
  useCursor<RunList>(
    k.list(query),
    (c, s) => api.runs({ ...query, ...(c === undefined ? {} : { cursor: c }) }, s),
    {
      enabled,
      staleTime: 5_000,
      refetchInterval: (q) =>
        q.state.data?.pages.some((p) =>
          p.items.some((r) => r.status === 'queued' || r.status === 'running'),
        )
          ? 5_000
          : false,
    },
  );

export const runQuery = (runId: string) =>
  queryOptions<RunDetail>({
    queryKey: k.detail(runId),
    queryFn: ({ signal }) => api.run(runId, signal),
    staleTime: 5_000,
  });

export const useRun = (runId: string, poll = true) =>
  useQuery({
    ...runQuery(runId),
    refetchInterval: (q) =>
      poll && (q.state.data?.run.status === 'running' || q.state.data?.run.status === 'queued')
        ? 2_000
        : false,
  });

export function useRunApprovals(runId: string | null, active = true) {
  const queryKey = useMemo(() => k.approvals(runId), [runId]);
  useRefetchWhenRunEnds(runId ?? '', active, queryKey);
  return useIdQ(queryKey, runId, api.runApprovals, { refetchInterval: active ? 2_000 : false });
}

export const useApproveRun = pairMut('runId', 'approvalId', api.approveRun, (_d, i) => [
  k.approvals(i.runId),
]);
export const useDenyRun = pairMut('runId', 'approvalId', api.denyRun, (_d, i) => [
  k.approvals(i.runId),
]);
export const useCancelRun = mut(api.cancelRun, (_d, id) => [k.detail(id), k.all]);
export const useRunFeedback = (runId: string) =>
  useQ(k.feedback(runId), () => api.runFeedback(runId), { staleTime: 5_000 });
export const useSubmitRunFeedback = mut(
  ({ runId, ...body }: { runId: string } & SubmitRunFeedback) => api.submitRunFeedback(runId, body),
  (_f, i) => [k.feedback(i.runId)],
);

export function useRunQuestions(runId: string | null, active = true) {
  const client = useQueryClient();
  const queryKey = useMemo(() => k.questions(runId ?? ''), [runId]);
  useRefetchWhenRunEnds(runId ?? '', active, queryKey);
  return useIdQ(
    queryKey,
    runId,
    async (id) => ({
      items: mergeRunQuestions(
        client.getQueryData<RunQuestionList>(queryKey)?.items,
        (await api.runQuestions(id)).items,
      ),
    }),
    { staleTime: 5_000, refetchInterval: active ? 2_000 : false },
  );
}

export const useRespondToQuestion = mut(
  (i: { runId: string; requestId: string; response: PublicQuestionResponse }) =>
    api.respondToQuestion(i.runId, i.requestId, i.response),
  undefined,
  { onSuccess: (q, _v, _c, client) => applyRunQuestion(client, k.questions(q.runId), q) },
);

export const useRerun = mut(api.sendChat, [k.all]);
