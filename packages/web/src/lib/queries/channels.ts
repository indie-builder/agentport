import type {
  ChannelDetail,
  ChannelMessage,
  ChannelRole,
  PublicQuestionResponse,
} from '@agentport/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import { api, type ChannelRunQuestions } from '../api.js';
import { mergeChannelMessages } from '../channel-state.js';
import { flatQ, mut, optimistic, scopedMut, useCursor, useIdQ, useMut, useQ } from './client.js';
import { applyRunQuestion, mergeRunQuestions, useRefetchWhenRunEnds } from './run-questions.js';

export const channelKeys = {
  all: ['channels'] as const,
  detail: (id: string) => ['channel', id] as const,
  messages: (id: string) => ['channel-messages', id] as const,
  runs: (id: string) => ['channel-runs', id] as const,
  approvals: (id: string) => ['channel-approvals', id] as const,
  runDetail: (channelId: string, runId: string) =>
    ['channel-run-detail', channelId, runId] as const,
  runQuestions: (channelId: string, runId: string) =>
    ['channel-run-questions', channelId, runId] as const,
  runOutputs: (channelId: string, runId: string | null) =>
    ['channel-run-outputs', channelId, runId] as const,
  runOutputContent: (channelId: string, runId: string, path: string | null) =>
    ['channel-run-output-content', channelId, runId, path] as const,
  runOutputBlob: (channelId: string, runId: string, path: string | null) =>
    ['channel-run-output-blob', channelId, runId, path] as const,
};

const k = channelKeys;
export const CHANNEL_MESSAGES_PAGE_SIZE = 200;
const pair = (id: string) => [k.detail(id), k.all];

export const useChannels = () => flatQ(k.all, api.channels, { staleTime: 0 })();
export const useChannel = (id: string) =>
  useQ(k.detail(id), ({ signal }) => api.channel(id, signal), { staleTime: 0 });
export const useChannelRuns = (id: string) =>
  useQ(k.runs(id), async ({ signal }) => (await api.channelRuns(id, signal)).items, {
    refetchInterval: 15_000,
  });
export const useChannelApprovals = (id: string) =>
  useQ(k.approvals(id), async ({ signal }) => (await api.channelApprovals(id, signal)).items, {
    refetchInterval: 15_000,
  });

export function useChannelMessages(id: string) {
  const client = useQueryClient();
  return useQ(
    k.messages(id),
    async ({ signal }) =>
      mergeChannelMessages(
        client.getQueryData<ChannelMessage[]>(k.messages(id)) ?? [],
        await api.channelMessages(
          id,
          { before: Number.MAX_SAFE_INTEGER, limit: CHANNEL_MESSAGES_PAGE_SIZE },
          signal,
        ),
      ),
    { staleTime: 0 },
  );
}

export const useCreateChannel = mut(api.createChannel, [k.all]);
export const useUpdateChannel = scopedMut(api.updateChannel, pair);
export const useAddChannelMember = (id: string) =>
  useMut((i: { businessId: string; role: ChannelRole }) => api.addChannelMember(id, i), pair(id));
export const useUpdateChannelMember = (id: string) =>
  useMut(
    (v: { businessId: string; role: ChannelRole }) =>
      api.updateChannelMember(id, v.businessId, v.role),
    pair(id),
  );
export const useRemoveChannelMember = scopedMut(api.removeChannelMember, undefined, (id) => ({
  settle: pair(id),
}));
export const useRemoveChannelAgent = scopedMut(api.removeChannelAgent, undefined, (id) => ({
  settle: pair(id),
}));
export const useDisconnectChannelAgent = scopedMut(api.disconnectChannelAgent, undefined, (id) => ({
  settle: pair(id),
}));
export const useCloseChannel = (id: string) =>
  useMut(() => api.closeChannel(id), undefined, { settle: pair(id) });
export const useBindChannelAgent = scopedMut(api.bindChannelAgent, pair);

export const useUpdateChannelAgent = (id: string) =>
  useMut(
    (v: { agentId: string; autoWakeOnAll: boolean }) =>
      api.updateChannelAgent(id, v.agentId, { autoWakeOnAll: v.autoWakeOnAll }),
    pair(id),
    optimistic<ChannelDetail, { agentId: string; autoWakeOnAll: boolean }>(
      k.detail(id),
      (old, v) =>
        old && {
          ...old,
          agentBindings: old.agentBindings.map((b) =>
            b.agentId === v.agentId ? { ...b, autoWakeOnAll: v.autoWakeOnAll } : b,
          ),
        },
      { invalidateOnError: true },
    ),
  );

export const useChannelHandoff = scopedMut(api.handoffChannel, (id) => [k.all, k.messages(id)]);
export const useStopChannelRun = scopedMut(api.stopChannelRun, (id) => [k.runs(id)]);
export const useApproveChannelApproval = scopedMut(api.approveChannelApproval, (id) => [
  k.approvals(id),
]);
export const useDenyChannelApproval = scopedMut(api.denyChannelApproval, (id) => [k.approvals(id)]);
export const useMarkChannelRead = scopedMut(api.markChannelRead, () => [k.all]);

export const useChannelRunDetail = (channelId: string, runId: string) =>
  useQ(
    k.runDetail(channelId, runId),
    ({ signal }) => api.channelRunDetail(channelId, runId, signal),
    {
      staleTime: 5_000,
      refetchInterval: (q) =>
        q.state.data?.run.status === 'queued' || q.state.data?.run.status === 'running'
          ? 2_000
          : false,
    },
  );

export function useChannelRunQuestions(channelId: string, runId: string, active: boolean) {
  const client = useQueryClient();
  const queryKey = useMemo(() => k.runQuestions(channelId, runId), [channelId, runId]);
  useRefetchWhenRunEnds(`${channelId}/${runId}`, active, queryKey);
  return useQ(
    queryKey,
    async () => ({
      items: mergeRunQuestions(
        client.getQueryData<ChannelRunQuestions>(queryKey)?.items,
        (await api.channelRunQuestions(channelId, runId)).items,
      ),
    }),
    { staleTime: 0, refetchInterval: active ? 2_000 : false },
  );
}

export const useRespondToChannelQuestion = (channelId: string) =>
  useMut(
    (i: { runId: string; requestId: string; response: PublicQuestionResponse }) =>
      api.respondToChannelQuestion(channelId, i.runId, i.requestId, i.response),
    undefined,
    {
      onSuccess: (q, _v, _c, client) =>
        applyRunQuestion(client, k.runQuestions(channelId, q.runId), q),
    },
  );

export const useChannelRunOutputs = (channelId: string, runId: string | null) =>
  useCursor(
    k.runOutputs(channelId, runId),
    (c, s) =>
      api.channelRunOutputs(
        channelId,
        runId ?? '',
        { limit: 50, ...(c === undefined ? {} : { cursor: c }) },
        s,
      ),
    {
      enabled: runId !== null,
      staleTime: 0,
      select: (data) => ({
        items: data.pages.flatMap((page) => page.items),
        nextCursor: data.pages.at(-1)?.nextCursor ?? null,
      }),
    },
  );

export const useChannelRunOutputContent = (cId: string, rId: string, path: string | null) =>
  useIdQ(
    k.runOutputContent(cId, rId, path),
    path,
    (p, s) => api.channelRunOutputContent(cId, rId, p, s),
    {
      staleTime: 5 * 60_000,
    },
  );

export const useChannelRunOutputBlob = (
  cId: string,
  rId: string,
  path: string | null,
  enabled: boolean,
) =>
  useIdQ(
    k.runOutputBlob(cId, rId, path),
    path,
    (p, s) => api.channelRunOutputBlob(cId, rId, p, s),
    {
      enabled,
      staleTime: 5 * 60_000,
    },
  );

export const useLoadOlderChannelMessages = (id: string) =>
  useMut(
    (before: number) => api.channelMessages(id, { before, limit: CHANNEL_MESSAGES_PAGE_SIZE }),
    undefined,
    {
      onSuccess: (page, _v, _c, client) =>
        client.setQueryData<ChannelMessage[]>(k.messages(id), (prev) =>
          mergeChannelMessages(prev ?? [], page),
        ),
    },
  );

export const usePostChannelMessage = (id: string) =>
  useMut(
    async (vars: {
      createInput: () => Promise<Parameters<typeof api.postChannelMessage>[1]>;
      optimistic: ChannelMessage;
    }) => api.postChannelMessage(id, await vars.createInput()),
    [k.all],
    {
      onMutate: (vars, client) =>
        client.setQueryData<ChannelMessage[]>(k.messages(id), (prev) =>
          mergeChannelMessages(prev ?? [], [vars.optimistic]),
        ),
      onSuccess: (saved, _v, _c, client) =>
        client.setQueryData<ChannelMessage[]>(k.messages(id), (prev) =>
          mergeChannelMessages(prev ?? [], [saved]),
        ),
      onError: (_err, vars, _c, client) =>
        client.setQueryData<ChannelMessage[]>(k.messages(id), (prev) =>
          (prev ?? []).filter((item) => item.id !== vars.optimistic.id),
        ),
    },
  );
