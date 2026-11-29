import type { ChannelDetail, ChannelMember, ChannelRole } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ArrowLeft, Hash } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AgentAvatar, type AgentDisplay } from '../../components/agent/agent-avatar.js';
import { MessagePane } from '../../components/chat/chat-thread/message-pane.js';
import {
  ListStateBoundary,
  MappedStatusBadge,
  type StatusMapEntry,
} from '../../components/list-scaffold.js';
import { Page, PageBody, PageHeader, PageNote, PageTopbar } from '../../components/page.js';
import { EmptyState } from '../../components/states.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { authenticated, can } from '../../lib/access.js';
import { errorMessage } from '../../lib/api.js';
import { visibleReadSeq } from '../../lib/channel-state.js';
import type { ChatItem } from '../../lib/chat-state.js';
import type { RunMetrics } from '../../lib/chat-store.js';
import { cn } from '../../lib/cn.js';
import { shortId } from '../../lib/format.js';
import {
  CHANNEL_MESSAGES_PAGE_SIZE,
  meQuery,
  useAgents,
  useApproveChannelApproval,
  useChannel,
  useChannelApprovals,
  useChannels,
  useDenyChannelApproval,
  useDrainPages,
  useLoadOlderChannelMessages,
  useMarkChannelRead,
  useStopChannelRun,
} from '../../lib/queries.js';
import { toastError } from '../../lib/toast.js';
import { useChannelStream } from '../../lib/use-channel-stream.js';
import { ChannelHandoffDialog, ChannelRunControls, ChannelRunSheet } from './channel-runs.js';
import { ChannelSettingsButton, ROLE_LABEL } from './channel-settings.js';
import {
  buildChannelTimeline,
  ChannelAgentHeader,
  ChannelComposerSection,
  ChannelMemberHeader,
  memberInitial,
  memberLabel,
} from './channel-stream.js';

const NO_METRICS: ReadonlyMap<string, RunMetrics> = new Map();
type BindingRuntimeStatus = 'disconnected' | 'waiting' | 'running' | 'idle';
const CHANNEL_BINDING_STATUS_MAP: Record<BindingRuntimeStatus, StatusMapEntry> = {
  disconnected: { label: '已断开', tone: 'outline' },
  waiting: { label: '等待审批', tone: 'warn' },
  running: { label: '运行中', tone: 'brand' },
  idle: { label: '空闲', tone: 'default' },
};
const resolveBindingStatus = (
  status: 'active' | 'disconnected',
  active: boolean,
  waiting: boolean,
): BindingRuntimeStatus =>
  status === 'disconnected' ? 'disconnected' : waiting ? 'waiting' : active ? 'running' : 'idle';

function ChannelHeader({
  channel,
  channelRole,
  businessId,
  agents,
  agentById,
  activeAgentIds,
  waitingAgentIds,
}: {
  channel: ChannelDetail;
  channelRole: ChannelRole | null;
  businessId: string | null;
  agents: (AgentDisplay & { id: string; isDefault: boolean; enabled: boolean })[];
  agentById: ReadonlyMap<string, AgentDisplay>;
  activeAgentIds: ReadonlySet<string>;
  waitingAgentIds: ReadonlySet<string>;
}) {
  const visibleMembers = channel.members.slice(0, 5);
  const hiddenMembers = channel.members.length - visibleMembers.length;
  return (
    <header className="flex min-h-14 shrink-0 flex-wrap items-center gap-x-3 gap-y-2 px-6 py-2">
      <Link
        to="/channels"
        aria-label="返回频道列表"
        title="返回频道列表"
        className="inline-flex size-7 shrink-0 items-center justify-center rounded-icon text-muted-foreground transition-colors duration-150 ease-out-soft hover:bg-hover hover:text-fg lg:hidden"
      >
        <ArrowLeft aria-hidden="true" />
      </Link>
      <h1
        title={channel.name}
        className="min-w-0 max-w-[14em] truncate text-lg font-medium tracking-heading text-fg"
      >
        {channel.name}
      </h1>
      {channelRole ? <Badge variant="outline">{ROLE_LABEL[channelRole]}</Badge> : null}
      {channel.archivedAt ? <Badge>已关闭</Badge> : null}
      <span className="text-xs text-muted-foreground xl:hidden">
        {channel.members.length} 成员 · {channel.agentBindings.length} 智能体
      </span>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 xl:hidden">
        <div className="flex items-center">
          <span className="sr-only">{channel.members.length} 位成员</span>
          <div className="flex -space-x-1">
            {visibleMembers.map((item) => (
              <span
                key={item.businessId}
                title={`${memberLabel(item)} · ${ROLE_LABEL[item.role]}`}
                className="flex size-6 items-center justify-center rounded-full border border-line bg-sunken text-2xs font-medium text-muted-foreground"
              >
                {memberInitial(item)}
              </span>
            ))}
          </div>
          {hiddenMembers > 0 ? (
            <span className="ml-1 text-xs text-muted-foreground">+{hiddenMembers}</span>
          ) : null}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {channel.agentBindings.map((b) => {
            const agent = agentById.get(b.agentId);
            return (
              <span
                key={b.agentId}
                className="flex min-w-0 items-center gap-1.5 rounded-pill bg-sunken px-2 py-1 text-xs text-muted-foreground"
              >
                <AgentAvatar
                  agent={agent ?? { name: shortId(b.agentId), description: '' }}
                  className="size-4"
                />
                <span className="max-w-28 truncate text-fg">
                  {agent?.name ?? shortId(b.agentId)}
                </span>
                <MappedStatusBadge
                  value={resolveBindingStatus(
                    b.status,
                    activeAgentIds.has(b.agentId),
                    waitingAgentIds.has(b.agentId),
                  )}
                  map={CHANNEL_BINDING_STATUS_MAP}
                />
              </span>
            );
          })}
          {channel.agentBindings.length === 0 ? (
            <span className="text-xs text-muted-foreground">尚未绑定智能体</span>
          ) : null}
        </div>
        <span className="text-xs text-muted-foreground">频道内不会写入专家记忆。</span>
      </div>
      <div className="ml-auto flex shrink-0 items-center">
        <ChannelSettingsButton
          channel={channel}
          businessId={businessId}
          role={channelRole}
          agents={agents.filter((a) => !a.isDefault)}
        />
      </div>
      {channel.description ? (
        <p
          title={channel.description}
          className="w-full min-w-0 truncate text-sm text-muted-foreground"
        >
          {channel.description}
        </p>
      ) : null}
    </header>
  );
}

function ChannelSidebar({ channelId }: { channelId: string }) {
  const channels = useChannels();
  useDrainPages(channels);
  const list = channels.data ?? [];
  return (
    <aside className="hidden w-56 shrink-0 flex-col border-r border-line lg:flex">
      <div className="flex h-14 shrink-0 items-center justify-between px-4.5">
        <span className="text-sm font-medium text-fg">频道</span>
        <Link
          to="/channels"
          className="text-xs text-muted-foreground underline-offset-2 hover:text-fg hover:underline"
        >
          全部
        </Link>
      </div>
      <nav aria-label="频道列表" className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        <ListStateBoundary
          isLoading={channels.isPending}
          error={channels.isError && list.length === 0 ? channels.error : undefined}
          onRetry={() => void channels.refetch()}
          loadingRows={4}
          isEmpty={list.length === 0}
          empty={{ scale: 'panel', title: '暂无频道' }}
        >
          <ul className="flex flex-col gap-0.5">
            {list.map((c) => (
              <li key={c.id}>
                <Link
                  to="/channels/$channelId"
                  params={{ channelId: c.id }}
                  aria-current={c.id === channelId ? 'page' : undefined}
                  className={cn(
                    'flex h-8 min-w-0 items-center gap-2 rounded-item px-2.5 text-sm transition-colors duration-150 ease-out-soft',
                    c.id === channelId
                      ? 'bg-selected text-selected-foreground'
                      : 'text-muted-foreground hover:bg-hover hover:text-fg',
                  )}
                >
                  <Hash aria-hidden="true" className="size-3.5 shrink-0" />
                  <span className="min-w-0 truncate">{c.name}</span>
                  {c.unreadCount > 0 && c.id !== channelId ? (
                    <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                      {c.unreadCount}
                    </span>
                  ) : null}
                </Link>
              </li>
            ))}
          </ul>
        </ListStateBoundary>
      </nav>
    </aside>
  );
}

function ChannelSidebarDetail({
  channel,
  agents,
  activeAgentIds,
  waitingAgentIds,
}: {
  channel: ChannelDetail;
  agents: { id: string; name: string }[];
  activeAgentIds: ReadonlySet<string>;
  waitingAgentIds: ReadonlySet<string>;
}) {
  const agentName = new Map(agents.map((a) => [a.id, a.name]));
  return (
    <aside className="hidden w-72 shrink-0 flex-col gap-5 overflow-y-auto border-l border-line px-4 py-4 xl:flex">
      <section className="flex flex-col gap-2">
        <h2 className="text-base font-medium text-fg">
          成员 <span className="font-normal text-muted-foreground">{channel.members.length}</span>
        </h2>
        <ul className="flex flex-col gap-1.5">
          {channel.members.map((item: ChannelMember) => (
            <li key={item.businessId} className="flex min-w-0 items-center gap-2 text-sm">
              <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-sunken text-2xs font-medium text-muted-foreground">
                {memberInitial(item)}
              </span>
              <span className="min-w-0 truncate text-fg">{memberLabel(item)}</span>
              <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                {ROLE_LABEL[item.role]}
              </span>
            </li>
          ))}
        </ul>
      </section>
      <section className="flex flex-col gap-2 border-t border-line pt-4">
        <h2 className="text-base font-medium text-fg">
          智能体{' '}
          <span className="font-normal text-muted-foreground">{channel.agentBindings.length}</span>
        </h2>
        <ul className="flex flex-col gap-1.5">
          {channel.agentBindings.map((b) => (
            <li key={b.agentId} className="flex min-w-0 items-center gap-2 text-sm">
              <span className="min-w-0 flex-1 truncate text-fg">
                {agentName.get(b.agentId) ?? shortId(b.agentId)}
              </span>
              <MappedStatusBadge
                value={resolveBindingStatus(
                  b.status,
                  activeAgentIds.has(b.agentId),
                  waitingAgentIds.has(b.agentId),
                )}
                map={CHANNEL_BINDING_STATUS_MAP}
              />
            </li>
          ))}
        </ul>
        <p className="text-xs text-muted-foreground">频道内不会写入专家记忆。</p>
      </section>
    </aside>
  );
}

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
  const businessId = authenticated(me.data)?.user.businessId ?? null;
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
    () => new Map((agents.data ?? []).map((a) => [a.id, a])),
    [agents.data],
  );
  const memberById = useMemo(
    () => new Map(channel.members.map((m) => [m.businessId, m])),
    [channel.members],
  );
  const activeBindings = useMemo(
    () =>
      channel.agentBindings.flatMap((b) => {
        const a = agentById.get(b.agentId);
        return b.status === 'active' && a?.enabled !== false
          ? [
              {
                agentId: b.agentId,
                name: a?.name ?? shortId(b.agentId),
                autoWakeOnAll: b.autoWakeOnAll,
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
        return (
          <ChannelMemberHeader
            member={item.authorBusinessId ? memberById.get(item.authorBusinessId) : undefined}
            authorBusinessId={item.authorBusinessId}
          />
        );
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
          onHandoff={() => sourceAgentId !== undefined && setHandoff({ runId, sourceAgentId })}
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
