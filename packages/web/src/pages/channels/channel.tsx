import { type ChannelDetail } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ArrowLeft, Hash } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { AgentAvatar } from '../../components/agent/agent-avatar.js';
import { StaleNote } from '../../components/chat/chat-thread/parts.js';
import { Page, PageBody, PageHeader, PageTopbar } from '../../components/page.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { Badge } from '../../components/ui/badge.js';
import { authenticated, can } from '../../lib/access.js';
import * as CS from '../../lib/channel-state.js';
import { useChannelStreamStore } from '../../lib/channel-stream-store.js';
import type { ChatItem } from '../../lib/chat-state.js';
import { useTriggerFocus } from '../../lib/dialog-guard.js';
import { useDocumentTitle } from '../../lib/document-title.js';
import { shortId } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastError } from '../../lib/toast.js';
import { useChannelStream } from '../../lib/use-channel-stream.js';
import { ChannelComposer } from './channel-composer.js';
import { ChannelRunControls, ChannelRunSheet } from './channel-run-sheet.js';
import { ChannelHandoffDialog, ChannelSettingsButton, ROLE_LABEL } from './channel-settings.js';
import {
  AvatarDot,
  bindingStatus,
  ChannelHeaderMeta,
  ChannelMetaSidebar,
  ChannelSidebar,
  memberInitials,
  memberLabel,
} from './channel-sidebars.js';
import { type StreamRunCtx } from './channel-stream-run.js';
import { ChannelThread } from './channel-thread.js';

const EMPTY_APPROVALS: never[] = [];
const BACK_CLS =
  'inline-flex size-7 shrink-0 items-center justify-center rounded-icon text-muted-foreground transition-colors duration-150 ease-out-soft hover:bg-hover hover:text-fg lg:hidden';
const HDR_ROW = 'flex min-w-0 items-center gap-2 text-xs text-muted-foreground';

export function ChannelPage({ channelId }: { channelId: string }) {
  const d = Q.useChannel(channelId);
  const messagesQuery = Q.useChannelMessages(channelId);
  const runsQuery = Q.useChannelRuns(channelId);
  const approvalsQuery = Q.useChannelApprovals(channelId);
  if (d.isPending || (d.isError && !d.data)) {
    return (
      <Page className="h-full min-h-0 px-6 pb-6">
        <PageTopbar>
          <PageHeader title="频道" />
        </PageTopbar>
        <PageBody>
          {d.isPending ? <LoadingState rows={4} /> : <ErrorState error={d.error} onRetry={() => void d.refetch()} />}
        </PageBody>
      </Page>
    );
  }
  return (
    <ChannelWorkspace
      key={d.data.id}
      channel={d.data}
      messagesQuery={messagesQuery}
      runsQuery={runsQuery}
      approvalsQuery={approvalsQuery}
      refreshError={d.isError ? d.error : null}
      onRetryRefresh={() => void d.refetch()}
    />
  );
}

function ChannelWorkspace(p: {
  channel: ChannelDetail;
  messagesQuery: ReturnType<typeof Q.useChannelMessages>;
  runsQuery: ReturnType<typeof Q.useChannelRuns>;
  approvalsQuery: ReturnType<typeof Q.useChannelApprovals>;
  refreshError: unknown;
  onRetryRefresh: () => void;
}) {
  const { channel: ch, approvalsQuery: approvals } = p;
  useDocumentTitle(ch.name);
  const me = useQuery(Q.meQuery);
  const agents = Q.useAgents();
  const stream = useChannelStream(ch.id, p.messagesQuery, p.runsQuery);
  const hasRunningStream = useChannelStreamStore((s) => s.hasRunningStream);
  const streamMetaByRun = useChannelStreamStore((s) => s.streamMetaByRun);
  const { mutate: markRead } = Q.useMarkChannelRead(ch.id);
  const olderMut = Q.useLoadOlderChannelMessages(ch.id);

  const bizId = authenticated(me.data)?.user.businessId ?? null;
  const self = ch.members.find((m) => m.businessId === bizId);
  const role = self?.role ?? null;
  const canPost =
    ch.archivedAt === null &&
    (role !== null ? role !== 'viewer' : me.isSuccess && can(me.data, 'conversations.create'));

  const lastReadRef = useRef(0);
  const { ref: runSheetTriggerRef, capture: captureRunTrigger } = useTriggerFocus();
  const [olderExhausted, setOlderExhausted] = useState(false);
  const [runSheet, setRunSheet] = useState<{ runId: string; outputPath?: string } | null>(null);
  const [handoff, setHandoff] = useState<{ runId: string; sourceAgentId: string } | null>(null);

  const agById = useMemo(() => new Map((agents.data ?? []).map((a) => [a.id, a])), [agents.data]);
  const memById = useMemo(() => new Map(ch.members.map((m) => [m.businessId, m])), [ch.members]);
  const bound = useMemo(
    () =>
      ch.agentBindings.flatMap((b) => {
        const a = agById.get(b.agentId);
        return b.status === 'active' && a?.enabled !== false
          ? [{ agentId: b.agentId, name: a?.name ?? shortId(b.agentId), autoWakeOnAll: b.autoWakeOnAll }]
          : [];
      }),
    [ch.agentBindings, agById],
  );

  const runInfo = useMemo(() => {
    const map = new Map<string, { agentId: string; initiatedBy: string | null }>();
    for (const r of stream.activeRuns) map.set(r.runId, { agentId: r.agentId, initiatedBy: r.initiatedBy });
    for (const s of Object.values(streamMetaByRun))
      if (!map.has(s.runId)) map.set(s.runId, { agentId: s.agentId, initiatedBy: s.initiatedBy });
    return map;
  }, [stream.activeRuns, streamMetaByRun]);
  const activeAg = useMemo(() => new Set(stream.activeRuns.map((r) => r.agentId)), [stream.activeRuns]);
  const pendingApprovals = approvals.data ?? EMPTY_APPROVALS;
  const waitAg = useMemo(
    () =>
      new Set(
        pendingApprovals.flatMap((a) => {
          const id = runInfo.get(a.runId)?.agentId;
          return id ? [id] : [];
        }),
      ),
    [pendingApprovals, runInfo],
  );

  const historyTimeline = useMemo(
    () => CS.buildHistoryTimeline(ch.id, bizId, stream.messages),
    [ch.id, bizId, stream.messages],
  );
  const hasRunning = stream.activeRuns.length > 0 || hasRunningStream;
  useEffect(() => {
    lastReadRef.current = Math.max(lastReadRef.current, self?.lastReadSeq ?? 0);
  }, [self?.lastReadSeq]);

  const canAnswerFor = useCallback(
    (rid: string) =>
      ch.archivedAt === null &&
      (role === 'owner' || role === 'admin' || (role === 'member' && runInfo.get(rid)?.initiatedBy === bizId)),
    [ch.archivedAt, role, bizId, runInfo],
  );
  const selfSeq = self?.lastReadSeq ?? 0;
  const markVisibleRead = useCallback(
    (ids: string[], items: readonly ChatItem[]) => {
      const seqById = new Map(stream.messages.filter((m) => !m.id.startsWith('local-')).map((m) => [m.id, m.seq]));
      const seq = CS.visibleReadSeq(items, ids, seqById);
      const known = Math.max(lastReadRef.current, selfSeq);
      if (seq <= known) return;
      lastReadRef.current = seq;
      markRead(seq, { onError: () => (lastReadRef.current = known) });
    },
    [stream.messages, selfSeq, markRead],
  );
  const { mutateAsync: loadOlderMutate, isPending: loadOlderPending } = olderMut;
  const loadOlder = useCallback(async () => {
    const first = !loadOlderPending && stream.messages.find((m) => !m.id.startsWith('local-'));
    if (!first) return;
    try {
      if ((await loadOlderMutate(first.seq)).length < Q.CHANNEL_MESSAGES_PAGE_SIZE) setOlderExhausted(true);
    } catch (e) {
      toastError(e);
    }
  }, [loadOlderPending, loadOlderMutate, stream.messages]);

  const renderAgentHeader = useCallback(
    (id: string) => {
      const a = agById.get(id);
      return (
        <div className={HDR_ROW}>
          <AgentAvatar agent={a ?? { name: shortId(id), description: '' }} className="size-5" />
          <span className="min-w-0 truncate font-medium text-fg">{a?.name ?? shortId(id)}</span>
        </div>
      );
    },
    [agById],
  );

  const renderHeader = useCallback(
    (item: ChatItem) => {
      if (item.kind === 'user') {
        if (item.self !== false) return null;
        const m = item.authorBusinessId ? memById.get(item.authorBusinessId) : undefined;
        return (
          <div className={HDR_ROW}>
            {m?.image ? (
              <img src={m.image} alt="" className="size-5 shrink-0 rounded-full object-cover" />
            ) : (
              <AvatarDot text={m ? memberInitials(m) : item.authorBusinessId ? '—' : '成员'} cls="size-5" />
            )}
            <span className="min-w-0 truncate font-medium text-fg">
              {m ? memberLabel(m) : item.authorBusinessId ? '已移除的成员' : '成员'}
            </span>
          </div>
        );
      }
      const id = historyTimeline.meta.get(item)?.headerAgentId;
      return id ? renderAgentHeader(id) : null;
    },
    [memById, renderAgentHeader, historyTimeline.meta],
  );

  const openRunSheet = useCallback(
    (rid: string, el: HTMLElement, outputPath?: string) => (
      captureRunTrigger(el),
      setRunSheet(outputPath ? { runId: rid, outputPath } : { runId: rid })
    ),
    [captureRunTrigger],
  );
  const canHandoffFrom = useCallback(
    (src: string) => Boolean(canPost && bound.some((a) => a.agentId !== src)),
    [canPost, bound],
  );
  const openHandoff = useCallback((runId: string, sourceAgentId: string) => {
    setHandoff({ runId, sourceAgentId });
  }, []);
  const renderFooter = useCallback(
    (item: ChatItem) => {
      const e = historyTimeline.meta.get(item);
      const rid = e?.detailRunId;
      if (!e || !rid) return null;
      const src = e.headerAgentId;
      return (
        <ChannelRunControls
          cid={ch.id}
          rid={rid}
          active={false}
          canAnswer={canAnswerFor(rid)}
          canHandoff={Boolean(src && canHandoffFrom(src))}
          approvals={EMPTY_APPROVALS}
          onOpen={openRunSheet}
          onHandoff={() => src && setHandoff({ runId: rid, sourceAgentId: src })}
        />
      );
    },
    [ch.id, historyTimeline.meta, canAnswerFor, canHandoffFrom, openRunSheet],
  );
  const liveRunIds = useMemo(
    () => Object.keys(streamMetaByRun).filter((rid) => !historyTimeline.persisted.has(rid)),
    [streamMetaByRun, historyTimeline.persisted],
  );
  const streamCtx = useMemo<StreamRunCtx>(
    () => ({
      channelId: ch.id,
      renderAgentHeader,
      canAnswerFor,
      canHandoffFrom,
      pendingApprovals,
      onOpenRun: openRunSheet,
      onHandoff: openHandoff,
    }),
    [ch.id, renderAgentHeader, canAnswerFor, canHandoffFrom, pendingApprovals, openRunSheet, openHandoff],
  );

  const mq = stream.messagesQuery;
  const { refetch: refetchMessages } = mq;
  const retryMessages = useCallback(() => void refetchMessages(), [refetchMessages]);
  const persistedCount = stream.messages.filter((m) => !m.id.startsWith('local-')).length;
  const welcome = useMemo(
    () => (
      <EmptyState
        variant="stage"
        scale="section"
        icon={<Hash className="size-5" aria-hidden="true" />}
        title={`欢迎来到 #${ch.name}`}
        description="发送第一条消息，或输入 @ 召唤已绑定的专家参与协作。"
      />
    ),
    [ch.name],
  );
  const sendDenied = ch.archivedAt
    ? '频道已关闭，不能再发送消息。'
    : role === 'viewer'
      ? '你在该频道是只读成员，不能发送消息。'
      : '当前账户没有发送消息的权限。';
  const boundRows = ch.agentBindings.map((b) => ({
    b,
    a: agById.get(b.agentId),
    name: agById.get(b.agentId)?.name ?? shortId(b.agentId),
    st: bindingStatus(b.status, activeAg.has(b.agentId), waitAg.has(b.agentId)),
  }));

  return (
    <div className="flex h-full min-h-0">
      <ChannelSidebar channelId={ch.id} />
      <section className="flex min-w-0 flex-1 flex-col">
        <header className="flex min-h-14 shrink-0 flex-wrap items-center gap-x-3 gap-y-2 px-6 py-2">
          <Link to="/channels" aria-label="返回频道列表" title="返回频道列表" className={BACK_CLS}>
            <ArrowLeft aria-hidden="true" />
          </Link>
          <h1 title={ch.name} className="min-w-0 max-w-[14em] truncate text-lg font-medium tracking-heading text-fg">
            {ch.name}
          </h1>
          {role && <Badge variant="outline">{ROLE_LABEL[role]}</Badge>}
          {ch.archivedAt && <Badge>已关闭</Badge>}
          <ChannelHeaderMeta channel={ch} boundRows={boundRows} />
          <div className="ml-auto flex shrink-0 items-center">
            <ChannelSettingsButton
              channel={ch}
              businessId={bizId}
              role={role}
              agents={(agents.data ?? []).filter((a) => !a.isDefault)}
            />
          </div>
          {ch.description && (
            <p title={ch.description} className="w-full min-w-0 truncate text-sm text-muted-foreground">
              {ch.description}
            </p>
          )}
        </header>

        {p.refreshError ? (
          <div className="shrink-0 px-6 pt-2">
            <StaleNote title="刷新失败，已保留加载的内容" error={p.refreshError} onRetry={p.onRetryRefresh} />
          </div>
        ) : null}

        <ChannelThread
          historyTimeline={historyTimeline}
          liveRunIds={liveRunIds}
          streamCtx={streamCtx}
          loading={mq.isPending}
          error={mq.isError ? mq.error : null}
          onRetry={retryMessages}
          onLoadOlder={loadOlder}
          hasOlder={!olderExhausted && persistedCount >= Q.CHANNEL_MESSAGES_PAGE_SIZE}
          loadingOlder={olderMut.isPending}
          olderDisabled={olderMut.isPending}
          welcome={welcome}
          running={hasRunning}
          renderHeader={renderHeader}
          renderFooter={renderFooter}
          onVisibleRead={markVisibleRead}
        />

        <ChannelComposer
          channelId={ch.id}
          bizId={bizId}
          canPost={canPost}
          archived={ch.archivedAt !== null}
          historyReady={!mq.isPending}
          sendDenied={sendDenied}
          bound={bound}
          activeAgentIds={activeAg}
        />
      </section>

      <ChannelMetaSidebar channel={ch} boundRows={boundRows} />

      <ChannelRunSheet
        channelId={ch.id}
        runId={runSheet?.runId ?? null}
        initialOutputPath={runSheet?.outputPath ?? null}
        canAnswer={runSheet !== null && canAnswerFor(runSheet.runId)}
        canWrite={role !== 'viewer'}
        triggerRef={runSheetTriggerRef}
        onClose={() => setRunSheet(null)}
      />
      {handoff && (
        <ChannelHandoffDialog
          channelId={ch.id}
          sourceRunId={handoff.runId}
          sourceAgentId={handoff.sourceAgentId}
          agents={bound}
          onClose={() => setHandoff(null)}
        />
      )}
    </div>
  );
}
