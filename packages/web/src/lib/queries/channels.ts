import type * as S from '@agentport/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import type { z } from 'zod';

import { mergeChannelMessages } from '../channel-state.js';
import { type ApiClient, rpc } from '../orpc.js';
import * as F from './_factory.js';

export const CHANNEL_MESSAGES_PAGE_SIZE = 200;
export const channelKeys = {
  all: ['channels'] as const,
  detail: F.k('channel'),
  messages: F.k('channel-messages'),
  runs: F.k('channel-runs'),
  approvals: F.k('channel-approvals'),
  runQuestions: (c: string, r: string) => ['channel-run-questions', c, r] as const,
  runOutputs: (c: string, r: string | null) => ['channel-run-outputs', c, r] as const,
};

type RunOutputContent = Awaited<ReturnType<ApiClient['channels']['runOutputContent']>>;
const ch = rpc.channels;
const chInv = (id: string) => [channelKeys.detail(id), channelKeys.all] as const;
const enc = encodeURIComponent;
const outPath = (id: string, r: string, p: string | null, kind: 'content' | 'download') =>
  `/channels/${id}/runs/${enc(r)}/outputs/${kind}?path=${enc(p ?? '')}`;

export const useChannels = F.flatQ(channelKeys.all, ch.list, undefined, F.ST0);
export const useChannel = F.idQ(channelKeys.detail, ch.detail, F.ST0);
export const useChannelMessages = (id: string) => {
  const c = useQueryClient();
  const key = channelKeys.messages(id);
  const query = { before: Number.MAX_SAFE_INTEGER, limit: CHANNEL_MESSAGES_PAGE_SIZE };
  return F.useQ(
    key,
    async ({ signal }) =>
      mergeChannelMessages(
        c.getQueryData<S.ChannelMessage[]>(key) ?? [],
        await ch.messages({ params: { id }, query }, F.sig(signal)),
      ),
    F.ST0,
  );
};
export const useChannelRuns = (id: string) =>
  F.useQ(
    channelKeys.runs(id),
    async ({ signal }) => (await ch.activeRuns({ params: { id }, query: { status: 'active' } }, F.sig(signal))).items,
    {
      refetchInterval: 15_000,
    },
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
  F.useOptMut<Awaited<ReturnType<typeof ch.updateAgent>>, { agentId: string; autoWakeOnAll: boolean }, S.ChannelDetail>(
    ({ agentId, autoWakeOnAll }) => ch.updateAgent({ params: { id, agentId }, body: { autoWakeOnAll } }),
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
export const useChannelHandoff = F.sBodyM(ch.handoff, (id) => [channelKeys.all, channelKeys.messages(id)]);
export const useStopChannelRun = F.sIdPM('runId', ch.stopRun, (id) => [channelKeys.runs(id)]);
export const useApproveChannelApproval = F.sIdPM('approvalId', ch.approve, (id) => [channelKeys.approvals(id)]);
export const useDenyChannelApproval = F.sIdPM('approvalId', ch.deny, (id) => [channelKeys.approvals(id)]);
export const useMarkChannelRead = F.sFieldM('seq', ch.markRead, () => [channelKeys.all]);
export const useChannelRunDetail = (id: string, runId: string) =>
  F.useQ(['channel-run-detail', id, runId], ({ signal }) => ch.runDetail({ params: { id, runId } }, F.sig(signal)), {
    staleTime: 5_000,
    refetchInterval: F.poll(2_000, (d) => F.isActive(d.run)),
  });
export const useChannelRunQuestions = (id: string, runId: string, active: boolean) => {
  const key = useMemo(() => channelKeys.runQuestions(id, runId), [id, runId]);
  return F.useRunQuestionsBase(`${id}/${runId}`, active, key, () => ch.runQuestions({ params: { id, runId } }), F.ST0);
};
export const useRespondToChannelQuestion = (id: string) =>
  F.useRespondQuestionBase(
    ({ runId, requestId, response }) => ch.respondToRunQuestion({ params: { id, runId, requestId }, body: response }),
    (runId) => channelKeys.runQuestions(id, runId),
  );
export const useChannelRunOutputs = (id: string, runId: string | null) =>
  F.usePaged(
    channelKeys.runOutputs(id, runId),
    (c, s) => ch.runOutputs({ params: { id, runId: runId ?? '' }, query: F.pg(50, c) }, F.sig(s)),
    {
      enabled: runId !== null,
      staleTime: 0,
    },
  );
export const useChannelRunOutputContent = (id: string, r: string, p: string | null) =>
  F.useNat<RunOutputContent>(['channel-run-output-content', id, r, p], outPath(id, r, p, 'content'), {
    enabled: p !== null,
    ...F.M5,
  });
export const useChannelRunOutputBlob = (id: string, r: string, p: string | null, enabled: boolean) =>
  F.useNat<Blob>(['channel-run-output-blob', id, r, p], outPath(id, r, p, 'download'), {
    enabled: p !== null && enabled,
    ...F.M5,
    responseType: 'blob',
  });
export const useLoadOlderChannelMessages = (id: string) =>
  F.useMut(
    (before: number) => ch.messages({ params: { id }, query: { before, limit: CHANNEL_MESSAGES_PAGE_SIZE } }),
    (c, page) =>
      c.setQueryData<S.ChannelMessage[]>(channelKeys.messages(id), (p) => mergeChannelMessages(p ?? [], page)),
  );
export const usePostChannelMessage = (id: string) => {
  const c = useQueryClient();
  const key = channelKeys.messages(id);
  const put = (m: S.ChannelMessage) =>
    c.setQueryData<S.ChannelMessage[]>(key, (p) => mergeChannelMessages(p ?? [], [m]));
  return useMutation({
    mutationFn: async (v: {
      createInput: () => Promise<z.input<typeof S.channelMessageInputSchema>>;
      optimistic: S.ChannelMessage;
    }) => (await ch.postMessage({ params: { id }, body: await v.createInput() })).body,
    onMutate: (v) => put(v.optimistic),
    onSuccess: (saved) => {
      put(saved);
      F.inv(c, channelKeys.all);
    },
    onError: (_, v) =>
      c.setQueryData<S.ChannelMessage[]>(key, (p) => (p ?? []).filter((x) => x.id !== v.optimistic.id)),
  });
};
