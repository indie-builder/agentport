import type { ChannelDetail } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Hash } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MessagePane } from '../../components/chat/chat-thread/message-pane.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { Page, PageBody, PageHeader, PageNote, PageTopbar } from '../../components/page.js';
import { EmptyState } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import { authenticated, can } from '../../lib/access.js';
import { errorMessage } from '../../lib/api.js';
import { visibleReadSeq } from '../../lib/channel-state.js';
import type { ChatItem } from '../../lib/chat-state.js';
import type { RunMetrics } from '../../lib/chat-store.js';
import { shortId } from '../../lib/format.js';
import {
  CHANNEL_MESSAGES_PAGE_SIZE,
  meQuery,
  useAgents,
  useApproveChannelApproval,
  useChannel,
  useChannelApprovals,
  useDenyChannelApproval,
  useLoadOlderChannelMessages,
  useMarkChannelRead,
  useStopChannelRun,
} from '../../lib/queries.js';
import { toastError } from '../../lib/toast.js';
import { useChannelStream } from '../../lib/use-channel-stream.js';
import { ChannelComposerSection } from './channel-composer.js';
import { ChannelHandoffDialog } from './channel-handoff-dialog.js';
import { ChannelRunControls } from './channel-run-controls.js';
import { ChannelRunSheet } from './channel-run-sheet.js';
import { ChannelHeader, ChannelSidebar, ChannelSidebarDetail } from './channel-sidebar.js';
import {
  buildChannelTimeline,
  ChannelAgentHeader,
  ChannelMemberHeader,
} from './channel-timeline.js';

const NO_METRICS: ReadonlyMap<string, RunMetrics> = new Map();

export function ChannelPage({ channelId }: { channelId: string }) {
  const detail = useChannel(channelId);
  if (detail.isPending || (detail.isError && detail.data === undefined)) {
    return (
      <Page className="h-full min-h-0 px-6 pb-6">
        <PageTopbar>
          <PageHeader title="频道" />
        </PageTopbar>
        <PageBody>
          <ListStateBoundary
            isLoading={detail.isPending}
            error={detail.isError ? detail.error : undefined}
            onRetry={() => void detail.refetch()}
            loadingRows={4}
            isEmpty={false}
          >
            {null}
          </ListStateBoundary>
        </PageBody>
      </Page>
    );
  }
  return (
    <ChannelWorkspace
      key={detail.data.id}
      channel={detail.data}
      refreshError={detail.isError ? detail.error : null}
      onRetryRefresh={() => void detail.refetch()}
    />
  );
}

function ChannelWorkspace({
  channel,
  refreshError,
  onRetryRefresh,
}: {
  channel: ChannelDetail;
  refreshError: unknown;
  onRetryRefresh: () => void;
}) {
  const me = useQuery(meQuery);
  const agents = useAgents();
  const stream = useChannelStream(channel.id);
  const approvals = useChannelApprovals(channel.id);
  const stop = useStopChannelRun(channel.id);
  const approve = useApproveChannelApproval(channel.id);
  const deny = useDenyChannelApproval(channel.id);
  const { mutate: markRead } = useMarkChannelRead(channel.id);
  const loadOlderMutation = useLoadOlderChannelMessages(channel.id);
  const user = authenticated(me.data);
  const businessId = user?.user.businessId ?? null;
  const selfMember = channel.members.find((item) => item.businessId === businessId);
  const channelRole = selfMember?.role ?? null;
  const canPost =
    channel.archivedAt === null &&
    (channelRole !== null
      ? channelRole !== 'viewer'
      : me.isSuccess && can(me.data, 'conversations.create'));
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const lastReadRef = useRef(0);
  const [olderExhausted, setOlderExhausted] = useState(false);
  const [runSheetId, setRunSheetId] = useState<string | null>(null);
  const [handoff, setHandoff] = useState<{ runId: string; sourceAgentId: string } | null>(null);

  const agentById = useMemo(
    () => new Map((agents.data ?? []).map((agent) => [agent.id, agent])),
    [agents.data],
  );
  const memberById = useMemo(
    () => new Map(channel.members.map((member) => [member.businessId, member])),
    [channel.members],
  );
  const activeBindings = useMemo(
    () =>
      channel.agentBindings.flatMap((binding) => {
        const agent = agentById.get(binding.agentId);
        return binding.status === 'active' && agent?.enabled !== false
          ? [
              {
                agentId: binding.agentId,
                name: agent?.name ?? shortId(binding.agentId),
                autoWakeOnAll: binding.autoWakeOnAll,
              },
            ]
          : [];
      }),
    [agentById, channel.agentBindings],
  );
  const runMeta = useMemo(() => {
    const agentMap = new Map<string, string>();
    const initiatorMap = new Map<string, string | null>();
    for (const run of [...stream.activeRuns, ...Object.values(stream.streams)]) {
      if (!agentMap.has(run.runId)) agentMap.set(run.runId, run.agentId);
      if (!initiatorMap.has(run.runId)) initiatorMap.set(run.runId, run.initiatedBy);
    }
    return { agentMap, initiatorMap };
  }, [stream.activeRuns, stream.streams]);

  const canAnswerFor = useCallback(
    (runId: string): boolean =>
      channel.archivedAt === null &&
      (channelRole === 'owner' ||
        channelRole === 'admin' ||
        (channelRole === 'member' && runMeta.initiatorMap.get(runId) === businessId)),
    [businessId, channel.archivedAt, channelRole, runMeta.initiatorMap],
  );
  const activeAgentIds = useMemo(
    () => new Set(stream.activeRuns.map((run) => run.agentId)),
    [stream.activeRuns],
  );
  const pendingApprovals = approvals.data ?? [];
  const waitingAgentIds = useMemo(() => {
    const ids = new Set<string>();
    for (const item of pendingApprovals) {
      const agentId = runMeta.agentMap.get(item.runId);
      if (agentId !== undefined) ids.add(agentId);
    }
    return ids;
  }, [pendingApprovals, runMeta.agentMap]);

  const timeline = useMemo(
    () => buildChannelTimeline(channel.id, businessId, stream.messages, stream.streams),
    [businessId, channel.id, stream.messages, stream.streams],
  );
  const hasRunning =
    stream.activeRuns.length > 0 ||
    Object.values(stream.streams).some((item) => item.status === 'running');
  useEffect(() => {
    lastReadRef.current = Math.max(lastReadRef.current, selfMember?.lastReadSeq ?? 0);
  }, [selfMember?.lastReadSeq]);

  const markVisibleRead = useCallback(
    (visibleIds: string[]) => {
      const seqById = new Map(
        stream.messages.filter((m) => !m.id.startsWith('local-')).map((m) => [m.id, m.seq]),
      );
      const seq = visibleReadSeq(timeline.items, visibleIds, seqById);
      const known = Math.max(lastReadRef.current, selfMember?.lastReadSeq ?? 0);
      if (seq <= known) return;
      lastReadRef.current = seq;
      markRead(seq, {
        onError: () => {
          lastReadRef.current = known;
        },
      });
    },
    [markRead, selfMember?.lastReadSeq, stream.messages, timeline.items],
  );

  const persistedCount = stream.messages.filter((m) => !m.id.startsWith('local-')).length;
  const hasOlder = !olderExhausted && persistedCount >= CHANNEL_MESSAGES_PAGE_SIZE;
  const loadOlder = useCallback(async () => {
    if (loadOlderMutation.isPending) return;
    const first = stream.messages.find((m) => !m.id.startsWith('local-'));
    if (!first) return;
    try {
      const page = await loadOlderMutation.mutateAsync(first.seq);
      if (page.length < CHANNEL_MESSAGES_PAGE_SIZE) setOlderExhausted(true);
    } catch (error) {
      toastError(error);
    }
  }, [loadOlderMutation.isPending, loadOlderMutation.mutateAsync, stream.messages]);

  const renderItemHeader = useCallback(
    (item: ChatItem) => {
      if (item.kind === 'user') {
        if (item.self !== false) return null;
        const member = item.authorBusinessId ? memberById.get(item.authorBusinessId) : undefined;
        return <ChannelMemberHeader member={member} authorBusinessId={item.authorBusinessId} />;
      }
      const agentId = timeline.meta.get(item)?.headerAgentId;
      return agentId ? (
        <ChannelAgentHeader agent={agentById.get(agentId)} agentId={agentId} />
      ) : null;
    },
    [agentById, memberById, timeline],
  );

  const renderItemFooter = useCallback(
    (item: ChatItem) => {
      const entry = timeline.meta.get(item);
      const runId = entry?.detailRunId ?? entry?.control?.runId;
      if (!entry || !runId) return null;
      const active = entry.control?.active ?? false;
      const canAnswer = canAnswerFor(runId);
      const sourceAgentId = entry.headerAgentId;
      return (
        <ChannelRunControls
          channelId={channel.id}
          runId={runId}
          active={active}
          canStop={canAnswer}
          canApprove={canAnswer}
          canAnswer={canAnswer}
          canHandoff={
            canPost &&
            !active &&
            sourceAgentId !== undefined &&
            activeBindings.some((a) => a.agentId !== sourceAgentId)
          }
          approvals={entry.control === undefined ? [] : pendingApprovals}
          stop={stop}
          approve={approve}
          deny={deny}
          onOpenRun={setRunSheetId}
          onHandoff={() => {
            if (sourceAgentId !== undefined) setHandoff({ runId, sourceAgentId });
          }}
        />
      );
    },
    [
      activeBindings,
      approve,
      canAnswerFor,
      canPost,
      channel.id,
      deny,
      pendingApprovals,
      stop,
      timeline,
    ],
  );

  return (
    <div className="flex h-full min-h-0">
      <ChannelSidebar channelId={channel.id} />
      <section className="flex min-w-0 flex-1 flex-col">
        <ChannelHeader
          channel={channel}
          channelRole={channelRole}
          businessId={businessId}
          agents={agents.data ?? []}
          agentById={agentById}
          activeAgentIds={activeAgentIds}
          waitingAgentIds={waitingAgentIds}
        />
        {refreshError ? (
          <div className="shrink-0 px-6 pt-2">
            <PageNote
              tone="danger"
              title="刷新失败，已保留加载的内容"
              description={errorMessage(refreshError)}
              action={
                <Button variant="outline" size="sm" onClick={onRetryRefresh}>
                  重试
                </Button>
              }
            />
          </div>
        ) : null}
        <MessagePane
          items={timeline.items}
          loading={stream.messagesQuery.isPending}
          error={stream.messagesQuery.isError ? stream.messagesQuery.error : null}
          onRetry={() => void stream.messagesQuery.refetch()}
          onLoadOlder={loadOlder}
          hasOlder={hasOlder}
          loadingOlder={loadOlderMutation.isPending}
          olderDisabled={loadOlderMutation.isPending}
          welcome={
            <EmptyState
              variant="stage"
              scale="section"
              icon={<Hash className="size-5" aria-hidden="true" />}
              title={`欢迎来到 #${channel.name}`}
              description="发送第一条消息，或输入 @ 召唤已绑定的专家参与协作。"
            />
          }
          approvalItems={[]}
          liveRunId={null}
          lastRun={null}
          historyMetrics={NO_METRICS}
          currentRunId={null}
          branchingMessageId={null}
          running={hasRunning}
          openUi={false}
          streaming={hasRunning}
          renderItemHeader={renderItemHeader}
          renderItemFooter={renderItemFooter}
          onVisibleMessageIdsChange={markVisibleRead}
          scrollPreviousItemPeek={0}
        />
        <ChannelComposerSection
          channel={channel}
          businessId={businessId}
          channelRole={channelRole}
          canPost={canPost}
          historyReady={!stream.messagesQuery.isPending}
          activeBindings={activeBindings}
          activeAgentIds={activeAgentIds}
          textareaRef={textareaRef}
        />
      </section>
      <ChannelSidebarDetail
        channel={channel}
        agents={agents.data ?? []}
        activeAgentIds={activeAgentIds}
        waitingAgentIds={waitingAgentIds}
      />
      <ChannelRunSheet
        channelId={channel.id}
        runId={runSheetId}
        canAnswer={runSheetId !== null && canAnswerFor(runSheetId)}
        canWrite={channelRole !== 'viewer'}
        onClose={() => setRunSheetId(null)}
      />
      {handoff ? (
        <ChannelHandoffDialog
          channelId={channel.id}
          sourceRunId={handoff.runId}
          sourceAgentId={handoff.sourceAgentId}
          agents={activeBindings}
          onClose={() => setHandoff(null)}
        />
      ) : null}
    </div>
  );
}
