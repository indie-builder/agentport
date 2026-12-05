import type * as S from '@agentport/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import type { z } from 'zod';
import { type ChannelRunOutputContent, type ChannelRunQuestions, nativeRequest } from '../api.js';
import { mergeChannelMessages } from '../channel-state.js';
import { rpc } from '../orpc.js';
import * as F from './_factory.js';
import { mergeRunQuestions, useRefetchWhenRunEnds, withRunQuestion } from './run-questions.js';

export const CHANNEL_MESSAGES_PAGE_SIZE = 200;
export const channelKeys = {
  all: ['channels'] as const,
  detail: F.k('channel'),
  messages: F.k('channel-messages'),
  runs: F.k('channel-runs'),
  approvals: F.k('channel-approvals'),
  runDetail: (c: string, r: string) => ['channel-run-detail', c, r] as const,
  runQuestions: (c: string, r: string) => ['channel-run-questions', c, r] as const,
  runOutputs: (c: string, r: string | null) => ['channel-run-outputs', c, r] as const,
  runOutputContent: (c: string, r: string, p: string | null) =>
    ['channel-run-output-content', c, r, p] as const,
  runOutputBlob: (c: string, r: string, p: string | null) =>
    ['channel-run-output-blob', c, r, p] as const,
};

const ch = rpc.channels;
const chInv = (id: string) => [channelKeys.detail(id), channelKeys.all] as const;
const enc = encodeURIComponent;

export const useChannels = F.flatQ(channelKeys.all, ch.list, undefined, { staleTime: 0 });
export const useChannel = F.idQ(channelKeys.detail, ch.detail, { staleTime: 0 });
export const useChannelMessages = (id: string) => {
  const c = useQueryClient();
  return F.useQ(
    channelKeys.messages(id),
    async ({ signal }) =>
      mergeChannelMessages(
        c.getQueryData<S.ChannelMessage[]>(channelKeys.messages(id)) ?? [],
        await ch.messages(
          {
            params: { id },
            query: { before: Number.MAX_SAFE_INTEGER, limit: CHANNEL_MESSAGES_PAGE_SIZE },
          },
          F.sig(signal),
        ),
      ),
    { staleTime: 0 },
  );
};
export const useChannelRuns = (id: string) =>
  F.useQ(
    channelKeys.runs(id),
    async ({ signal }) =>
      (await ch.activeRuns({ params: { id }, query: { status: 'active' } }, F.sig(signal))).items,
    { refetchInterval: 15_000 },
  );
export const useChannelApprovals = (id: string) =>
  F.useQ(
    channelKeys.approvals(id),
    async ({ signal }) => (await ch.approvals({ params: { id } }, F.sig(signal))).items,
    { refetchInterval: 15_000 },
  );
export const useCreateChannel = F.bodyM(ch.create, [channelKeys.all]);
export const useUpdateChannel = F.sBodyM(ch.update, chInv);
export const useAddChannelMember = F.sBodyM(ch.addMember, chInv);
export const useUpdateChannelMember = F.sIdBodyM('businessId', ch.updateMember, chInv);
export const useRemoveChannelMember = F.sIdPM('businessId', ch.removeMember, chInv, true);
export const useRemoveChannelAgent = F.sIdPM('agentId', ch.removeAgent, chInv, true);
export const useDisconnectChannelAgent = F.sIdPM('agentId', ch.disconnectAgent, chInv, true);
export const useCloseChannel = (id: string) =>
  F.useMut(() => ch.close({ params: { id } }), undefined, { settled: chInv(id) });
export const useBindChannelAgent = F.sBodyM(ch.addAgent, chInv);
export const useUpdateChannelAgent = (id: string) =>
  F.useOptMut<
    Awaited<ReturnType<typeof ch.updateAgent>>,
    { agentId: string; autoWakeOnAll: boolean },
    S.ChannelDetail
  >(
    ({ agentId, autoWakeOnAll }) =>
      ch.updateAgent({ params: { id, agentId }, body: { autoWakeOnAll } }),
    channelKeys.detail(id),
    (old, v) =>
      old && {
        ...old,
        agentBindings: old.agentBindings.map((b) =>
          b.agentId === v.agentId ? { ...b, autoWakeOnAll: v.autoWakeOnAll } : b,
        ),
      },
    { invErr: true, onSuccess: chInv(id) },
  );
export const useChannelHandoff = F.sBodyM(ch.handoff, (id) => [
  channelKeys.all,
  channelKeys.messages(id),
]);
export const useStopChannelRun = F.sIdPM('runId', ch.stopRun, (id) => [channelKeys.runs(id)]);
export const useApproveChannelApproval = F.sIdPM('approvalId', ch.approve, (id) => [
  channelKeys.approvals(id),
]);
export const useDenyChannelApproval = F.sIdPM('approvalId', ch.deny, (id) => [
  channelKeys.approvals(id),
]);
export const useMarkChannelRead = F.sFieldM('seq', ch.markRead, () => [channelKeys.all]);
export const useChannelRunDetail = (id: string, runId: string) =>
  F.useQ(
    channelKeys.runDetail(id, runId),
    ({ signal }) => ch.runDetail({ params: { id, runId } }, F.sig(signal)),
    {
      staleTime: 5_000,
      refetchInterval: (q) =>
        q.state.data?.run.status === 'queued' || q.state.data?.run.status === 'running'
          ? 2_000
          : false,
    },
  );
export const useChannelRunQuestions = (id: string, runId: string, active: boolean) => {
  const c = useQueryClient();
  const queryKey = useMemo(() => channelKeys.runQuestions(id, runId), [id, runId]);
  useRefetchWhenRunEnds(`${id}/${runId}`, active, queryKey);
  return F.useQ(
    queryKey,
    async () => ({
      items: mergeRunQuestions(
        c.getQueryData<ChannelRunQuestions>(queryKey)?.items,
        (await ch.runQuestions({ params: { id, runId } })).items,
      ),
    }),
    { staleTime: 0, refetchInterval: active ? 2_000 : false },
  );
};
export const useRespondToChannelQuestion = (id: string) =>
  F.useMut(
    (v: { runId: string; requestId: string; response: S.PublicQuestionResponse }) =>
      ch.respondToRunQuestion({
        params: { id, runId: v.runId, requestId: v.requestId },
        body: v.response,
      }),
    async (c, q) => {
      const queryKey = channelKeys.runQuestions(id, q.runId);
      await c.cancelQueries({ queryKey });
      c.setQueryData<ChannelRunQuestions>(queryKey, (p) => ({
        items: withRunQuestion(p?.items, q),
      }));
    },
  );
export const useChannelRunOutputs = (id: string, runId: string | null) =>
  F.usePaged(
    channelKeys.runOutputs(id, runId),
    (c, s) => ch.runOutputs({ params: { id, runId: runId ?? '' }, query: F.pg(50, c) }, F.sig(s)),
    { enabled: runId !== null, staleTime: 0 },
  );
export const useChannelRunOutputContent = (id: string, runId: string, path: string | null) =>
  F.useQ(
    channelKeys.runOutputContent(id, runId, path),
    ({ signal }) =>
      nativeRequest<ChannelRunOutputContent>(
        `/channels/${id}/runs/${enc(runId)}/outputs/content?path=${enc(path ?? '')}`,
        { signal },
      ),
    { enabled: path !== null, staleTime: 5 * 60_000 },
  );
export const useChannelRunOutputBlob = (
  id: string,
  runId: string,
  path: string | null,
  enabled: boolean,
) =>
  F.useQ(
    channelKeys.runOutputBlob(id, runId, path),
    ({ signal }) =>
      nativeRequest<Blob>(
        `/channels/${id}/runs/${enc(runId)}/outputs/download?path=${enc(path ?? '')}`,
        { signal, responseType: 'blob' },
      ),
    { enabled: path !== null && enabled, staleTime: 5 * 60_000 },
  );
export const useLoadOlderChannelMessages = (id: string) =>
  F.useMut(
    (before: number) =>
      ch.messages({ params: { id }, query: { before, limit: CHANNEL_MESSAGES_PAGE_SIZE } }),
    (c, page) =>
      c.setQueryData<S.ChannelMessage[]>(channelKeys.messages(id), (p) =>
        mergeChannelMessages(p ?? [], page),
      ),
  );
export const usePostChannelMessage = (id: string) => {
  const c = useQueryClient();
  const key = channelKeys.messages(id);
  return useMutation({
    mutationFn: async (v: {
      createInput: () => Promise<z.input<typeof S.channelMessageInputSchema>>;
      optimistic: S.ChannelMessage;
    }) => (await ch.postMessage({ params: { id }, body: await v.createInput() })).body,
    onMutate: (v) =>
      c.setQueryData<S.ChannelMessage[]>(key, (p) => mergeChannelMessages(p ?? [], [v.optimistic])),
    onSuccess: (saved) => {
      c.setQueryData<S.ChannelMessage[]>(key, (p) => mergeChannelMessages(p ?? [], [saved]));
      F.inv(c, channelKeys.all);
    },
    onError: (_, v) =>
      c.setQueryData<S.ChannelMessage[]>(key, (p) =>
        (p ?? []).filter((x) => x.id !== v.optimistic.id),
      ),
  });
};
