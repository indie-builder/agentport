import {
  attachmentMimeForFilename,
  CHANNEL_MAX_WAKE_AGENTS,
  type ChannelDetail,
  type ChannelMember,
  type ChannelMessage,
} from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ArrowLeft, Hash, Megaphone } from 'lucide-react';
import {
  type KeyboardEvent as ReactKeyboardEvent,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { AgentAvatar } from '../../components/agent/agent-avatar.js';
import { Composer } from '../../components/chat/chat-thread/composer.js';
import { MessagePane } from '../../components/chat/chat-thread/message-pane.js';
import { StaleNote } from '../../components/chat/chat-thread/parts.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { Page, PageBody, PageHeader, PageTopbar } from '../../components/page.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { MentionList, useMentionList } from '../../components/ui/mention-list.js';
import { authenticated, can } from '../../lib/access.js';
import { readFileBase64 } from '../../lib/browser-files.js';
import * as CS from '../../lib/channel-state.js';
import { useChannelStreamStore } from '../../lib/channel-stream-store.js';
import type { ChatItem } from '../../lib/chat-state.js';
import { useChatStore } from '../../lib/chat-store.js';
import { cn } from '../../lib/cn.js';
import { useTriggerFocus } from '../../lib/dialog-guard.js';
import { useDocumentTitle } from '../../lib/document-title.js';
import { shortId } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastError } from '../../lib/toast.js';
import { useChannelStream } from '../../lib/use-channel-stream.js';
import { ChannelRunControls, ChannelRunSheet } from './channel-run-sheet.js';
import { ChannelHandoffDialog, ChannelSettingsButton, ROLE_LABEL } from './channel-settings.js';
import { ChannelStreamRun, type StreamRunCtx } from './channel-stream-run.js';

type MentionTarget = { agentId: string; name: string };
const EMPTY_APPROVALS: never[] = [];
const BACK_CLS =
  'inline-flex size-7 shrink-0 items-center justify-center rounded-icon text-muted-foreground transition-colors duration-150 ease-out-soft hover:bg-hover hover:text-fg lg:hidden';
const NAV_ITEM =
  'flex h-8 min-w-0 items-center gap-2 rounded-item px-2.5 text-sm transition-colors duration-150 ease-out-soft';
const HDR_ROW = 'flex min-w-0 items-center gap-2 text-xs text-muted-foreground';

const mLabel = (m: ChannelMember) => m.name ?? shortId(m.businessId);
const mInit = (m: ChannelMember) => (m.name ? m.name.slice(0, 1) : shortId(m.businessId).slice(0, 2)).toUpperCase();
const bindSt = (status: 'active' | 'disconnected', active: boolean, waiting: boolean) =>
  status === 'disconnected'
    ? { label: '已断开', dot: 'bg-subtle' }
    : waiting
      ? { label: '等待审批', dot: 'bg-warning' }
      : active
        ? { label: '运行中', dot: 'bg-fg' }
        : { label: '空闲', dot: 'bg-subtle' };

const AvatarDot = (p: { text: string; title?: string; cls?: string }) => (
  <span
    title={p.title}
    className={cn(
      'flex shrink-0 items-center justify-center rounded-full bg-sunken text-2xs font-medium text-muted-foreground',
      p.cls ?? 'size-6',
    )}
  >
    {p.text}
  </span>
);

const makeOptimistic = (
  cid: string,
  bizId: string | null,
  id: string,
  body: string,
  files: File[],
): ChannelMessage => ({
  id: `local-${id}`,
  channelId: cid,
  seq: Number.MAX_SAFE_INTEGER,
  kind: 'human',
  authorBusinessId: bizId,
  agentId: null,
  runId: null,
  body,
  clientMessageId: id,
  sourceMessageId: null,
  createdAt: new Date().toISOString(),
  attachments: files.flatMap((f) => {
    const mimeType = attachmentMimeForFilename(f.name);
    return mimeType ? [{ id: '', sha256: '', filename: f.name, mimeType, size: f.size }] : [];
  }),
});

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

const ChannelThread = memo(function ChannelThread(p: {
  historyTimeline: CS.HistoryTimeline;
  liveRunIds: readonly string[];
  streamCtx: StreamRunCtx;
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  onLoadOlder: () => void;
  hasOlder: boolean;
  loadingOlder: boolean;
  olderDisabled: boolean;
  welcome: ReactNode;
  running: boolean;
  renderHeader: (item: ChatItem) => ReactNode;
  renderFooter: (item: ChatItem) => ReactNode;
  onVisibleRead: (ids: string[], items: readonly ChatItem[]) => void;
}) {
  const historyRef = useRef(p.historyTimeline.items);
  historyRef.current = p.historyTimeline.items;
  const { onVisibleRead } = p;
  const onVisibleMessageIdsChange = useCallback(
    (ids: string[]) => onVisibleRead(ids, historyRef.current),
    [onVisibleRead],
  );
  const hasHistory = p.historyTimeline.items.length > 0;
  const liveTail =
    p.liveRunIds.length > 0 ? (
      <>
        {p.liveRunIds.map((rid, idx) => (
          <ChannelStreamRun key={rid} runId={rid} ctx={p.streamCtx} hasPriorItems={hasHistory || idx > 0} />
        ))}
      </>
    ) : null;
  return (
    <MessagePane
      items={p.historyTimeline.items}
      tail={liveTail}
      hasTail={p.liveRunIds.length > 0}
      loading={p.loading}
      error={p.error}
      onRetry={p.onRetry}
      onLoadOlder={p.onLoadOlder}
      hasOlder={p.hasOlder}
      loadingOlder={p.loadingOlder}
      olderDisabled={p.olderDisabled}
      welcome={p.welcome}
      running={p.running}
      streaming={p.running}
      scrollPreviousItemPeek={0}
      renderItemHeader={p.renderHeader}
      renderItemFooter={p.renderFooter}
      onVisibleMessageIdsChange={onVisibleMessageIdsChange}
    />
  );
});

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
  const postMsg = Q.usePostChannelMessage(ch.id);

  const bizId = authenticated(me.data)?.user.businessId ?? null;
  const self = ch.members.find((m) => m.businessId === bizId);
  const role = self?.role ?? null;
  const canPost =
    ch.archivedAt === null &&
    (role !== null ? role !== 'viewer' : me.isSuccess && can(me.data, 'conversations.create'));

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const lastReadRef = useRef(0);
  const inputRef = useRef('');
  const pendingSend = useRef<{ id: string; key: string } | null>(null);
  const sendingRef = useRef(false);
  const { ref: runSheetTriggerRef, capture: captureRunTrigger } = useTriggerFocus();
  const [input, setInput] = useState('');
  const [caret, setCaret] = useState(0);
  const [mentions, setMentions] = useState<MentionTarget[]>([]);
  const [notifyAll, setNotifyAll] = useState(false);
  const [confirmNotify, setConfirmNotify] = useState(false);
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
  const [olderExhausted, setOlderExhausted] = useState(false);
  const [runSheetId, setRunSheetId] = useState<string | null>(null);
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
  const autoWake = bound.filter((a) => a.autoWakeOnAll);
  const wakeOver = autoWake.length > CHANNEL_MAX_WAKE_AGENTS;
  const notifyTargets = [...new Map([...autoWake, ...mentions].map((a) => [a.agentId, a.name])).values()];
  const notifyOver = notifyAll && notifyTargets.length > CHANNEL_MAX_WAKE_AGENTS;
  useEffect(() => {
    if (notifyAll && (autoWake.length === 0 || wakeOver)) setNotifyAll(false);
  }, [autoWake.length, notifyAll, wakeOver]);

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
  useEffect(() => {
    const clear = () =>
      useChatStore.getState().pendingAttachments.length > 0 && useChatStore.getState().setPendingAttachments([]);
    clear();
    return () => {
      clear();
    };
  }, [ch.id]);

  const sendMessage = async (mentionAll: boolean) => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    const body = input.trim();
    const files = useChatStore.getState().pendingAttachments;
    const mentionIds = CS.pruneMentions(input, mentions);
    const key = JSON.stringify([body, mentionAll, mentionIds, files.map((f) => [f.name, f.size])]);
    const cid = pendingSend.current?.key === key ? pendingSend.current.id : crypto.randomUUID();
    const prevMentions = mentions;
    pendingSend.current = { id: cid, key };
    setInput('');
    inputRef.current = '';
    setMentions([]);
    setMention(null);
    setNotifyAll(false);
    try {
      await postMsg.mutateAsync({
        optimistic: makeOptimistic(ch.id, bizId, cid, body, files),
        createInput: async () => {
          const attachments = await Promise.all(
            files.map(async (f) => ({ filename: f.name, dataBase64: await readFileBase64(f) })),
          );
          return {
            ...(body ? { body } : {}),
            clientMessageId: cid,
            ...(attachments.length ? { attachments } : {}),
            ...(mentionIds.length ? { mentions: mentionIds } : {}),
            ...(mentionAll ? { mentionAll: true } : {}),
          };
        },
      });
      if (pendingSend.current?.id === cid) pendingSend.current = null;
      if (files.length && useChatStore.getState().pendingAttachments === files)
        useChatStore.getState().setPendingAttachments([]);
    } catch (e) {
      if (inputRef.current === '') {
        setInput(body);
        inputRef.current = body;
        setMentions(prevMentions);
        setNotifyAll(mentionAll);
      }
      toastError(e);
    } finally {
      sendingRef.current = false;
    }
  };

  const send = async () => {
    if (
      !canPost ||
      postMsg.isPending ||
      sendingRef.current ||
      (!input.trim() && !useChatStore.getState().pendingAttachments.length)
    )
      return;
    if (!notifyAll) return sendMessage(false);
    if (notifyOver)
      return toastError(new Error(`一次最多唤醒 ${CHANNEL_MAX_WAKE_AGENTS} 个智能体，请减少 @ 或关闭通知全部。`));
    setConfirmNotify(true);
  };

  const mentionOpts = mention ? bound.filter((a) => a.name.toLowerCase().includes(mention.query.toLowerCase())) : [];
  const mentionMenu = useMentionList(
    {
      open: mention !== null && mentionOpts.length > 0,
      options: mentionOpts,
      onSelect: (id) => {
        const t = mentionOpts.find((o) => o.agentId === id);
        if (!t) return;
        const r = CS.applyMention(input, caret, t.name);
        inputRef.current = r.text;
        setInput(r.text);
        setCaret(r.caret);
        setMentions((prev) =>
          prev.some((m) => m.agentId === t.agentId) ? prev : [...prev, { agentId: t.agentId, name: t.name }],
        );
        setMention(null);
        requestAnimationFrame(() => {
          textareaRef.current?.focus();
          textareaRef.current?.setSelectionRange(r.caret, r.caret);
        });
      },
      onClose: () => setMention(null),
    },
    textareaRef,
  );

  const live = {
    runInfo,
    historyMeta: historyTimeline.meta,
    messages: stream.messages,
    seq: self?.lastReadSeq ?? 0,
    send,
    mentions,
    mentionApi: mentionMenu.api,
  };
  const liveRef = useRef(live);
  liveRef.current = live;

  const canAnswerFor = useCallback(
    (rid: string) =>
      ch.archivedAt === null &&
      (role === 'owner' ||
        role === 'admin' ||
        (role === 'member' && liveRef.current.runInfo.get(rid)?.initiatedBy === bizId)),
    [ch.archivedAt, role, bizId],
  );
  const markVisibleRead = useCallback(
    (ids: string[], items: readonly ChatItem[]) => {
      const c = liveRef.current;
      const seqById = new Map(c.messages.filter((m) => !m.id.startsWith('local-')).map((m) => [m.id, m.seq]));
      const seq = CS.visibleReadSeq(items, ids, seqById);
      const known = Math.max(lastReadRef.current, c.seq);
      if (seq <= known) return;
      lastReadRef.current = seq;
      markRead(seq, { onError: () => (lastReadRef.current = known) });
    },
    [markRead],
  );
  const { mutateAsync: loadOlderMutate, isPending: loadOlderPending } = olderMut;
  const loadOlder = useCallback(async () => {
    const first = !loadOlderPending && liveRef.current.messages.find((m) => !m.id.startsWith('local-'));
    if (!first) return;
    try {
      if ((await loadOlderMutate(first.seq)).length < Q.CHANNEL_MESSAGES_PAGE_SIZE) setOlderExhausted(true);
    } catch (e) {
      toastError(e);
    }
  }, [loadOlderPending, loadOlderMutate]);
  const sendComposer = useCallback(() => liveRef.current.send(), []);
  const changeInput = useCallback((next: string, pos: number | null) => {
    const at = pos ?? next.length;
    inputRef.current = next;
    setInput(next);
    setCaret(at);
    setMention(CS.mentionQueryAt(next, at));
    const kept = CS.pruneMentions(next, liveRef.current.mentions);
    if (kept.length !== liveRef.current.mentions.length)
      setMentions((prev) => prev.filter((m) => kept.includes(m.agentId)));
  }, []);
  const handleComposerKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLTextAreaElement>) => liveRef.current.mentionApi.keydown(e.nativeEvent),
    [],
  );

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
              <AvatarDot text={m ? mInit(m) : item.authorBusinessId ? '—' : '成员'} cls="size-5" />
            )}
            <span className="min-w-0 truncate font-medium text-fg">
              {m ? mLabel(m) : item.authorBusinessId ? '已移除的成员' : '成员'}
            </span>
          </div>
        );
      }
      const id = liveRef.current.historyMeta.get(item)?.headerAgentId;
      return id ? renderAgentHeader(id) : null;
    },
    [memById, renderAgentHeader],
  );

  const openRunSheet = useCallback(
    (rid: string, el: HTMLElement) => (captureRunTrigger(el), setRunSheetId(rid)),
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
      const e = liveRef.current.historyMeta.get(item);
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
    [ch.id, canAnswerFor, canHandoffFrom, openRunSheet],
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
  const wakeText = wakeOver
    ? `超过单次上限 ${CHANNEL_MAX_WAKE_AGENTS} 个，请在频道设置中调整`
    : notifyOver
      ? `将唤醒 ${notifyTargets.length} 个，超过单次上限 ${CHANNEL_MAX_WAKE_AGENTS} 个`
      : `将唤醒 ${notifyTargets.length} 个智能体`;
  const boundRows = ch.agentBindings.map((b) => ({
    b,
    a: agById.get(b.agentId),
    name: agById.get(b.agentId)?.name ?? shortId(b.agentId),
    st: bindSt(b.status, activeAg.has(b.agentId), waitAg.has(b.agentId)),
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
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 xl:hidden">
            <span className="text-xs text-muted-foreground">
              {ch.members.length} 成员 · {ch.agentBindings.length} 智能体
            </span>
            <div className="flex -space-x-1">
              {ch.members.slice(0, 5).map((m) => (
                <AvatarDot
                  key={m.businessId}
                  text={mInit(m)}
                  title={`${mLabel(m)} · ${ROLE_LABEL[m.role]}`}
                  cls="size-6 border border-line"
                />
              ))}
              {ch.members.length > 5 && (
                <span className="ml-2 text-xs text-muted-foreground">+{ch.members.length - 5}</span>
              )}
            </div>
            {boundRows.length === 0 ? (
              <span className="text-xs text-muted-foreground">尚未绑定智能体</span>
            ) : (
              boundRows.map(({ b, a, name, st }) => (
                <span
                  key={b.agentId}
                  className="flex min-w-0 items-center gap-1.5 rounded-pill bg-sunken px-2 py-1 text-xs text-muted-foreground"
                >
                  <AgentAvatar agent={a ?? { name, description: '' }} className="size-4" />
                  <span className="max-w-28 truncate text-fg">{name}</span>
                  <span className={cn('size-1.5 rounded-full', st.dot)} aria-hidden="true" /> {st.label}
                </span>
              ))
            )}
            <span className="text-xs text-muted-foreground">频道内不会写入专家记忆。</span>
          </div>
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

        {mention !== null && mentionOpts.length > 0 && (
          <MentionList handle={mentionMenu} options={mentionOpts} activeAgentIds={activeAg} />
        )}
        {ch.archivedAt && (
          <p className="mx-auto w-full max-w-220 px-6 pb-2 text-sm text-muted-foreground">
            频道已关闭，历史消息仍可查看。
          </p>
        )}
        {canPost && autoWake.length > 0 && (
          <div className="mx-auto flex w-full max-w-220 shrink-0 flex-wrap items-center gap-2 px-6">
            <Button
              variant={notifyAll ? 'secondary' : 'outline'}
              size="sm"
              aria-pressed={notifyAll}
              disabled={wakeOver}
              onClick={() => setNotifyAll((v) => !v)}
            >
              <Megaphone aria-hidden="true" /> 通知全部（{autoWake.length}）
            </Button>
            {(wakeOver || notifyAll) && (
              <span className={cn('text-xs', wakeOver || notifyOver ? 'text-warning' : 'text-muted-foreground')}>
                {wakeText}
              </span>
            )}
          </div>
        )}

        <Composer
          locked={postMsg.isPending}
          send={sendComposer}
          textareaRef={textareaRef}
          historyReady={!mq.isPending}
          enabled={canPost}
          canAttach={canPost && ch.archivedAt === null}
          canSend={canPost}
          sendDenied={sendDenied}
          value={input}
          onValueChange={changeInput}
          onKeyDown={handleComposerKeyDown}
          placeholder={canPost ? '输入消息，@ 智能体…' : '频道只读'}
        />
        <ConfirmDialog
          open={confirmNotify}
          onClose={() => setConfirmNotify(false)}
          title="发送通知全部？"
          description={`将唤醒 ${notifyTargets.length} 个智能体：${notifyTargets.join('、')}。`}
          confirmLabel="发送"
          tone="default"
          onConfirm={() => sendMessage(true)}
        />
      </section>

      <aside className="hidden w-72 shrink-0 flex-col gap-5 overflow-y-auto border-l border-line px-4 py-4 xl:flex">
        <section className="flex flex-col gap-2">
          <h2 className="text-base font-medium text-fg">
            成员 <span className="font-normal text-muted-foreground">{ch.members.length}</span>
          </h2>
          <ul className="flex flex-col gap-1.5">
            {ch.members.map((m) => (
              <li key={m.businessId} className="flex min-w-0 items-center gap-2 text-sm">
                <AvatarDot text={mInit(m)} />
                <span className="min-w-0 truncate text-fg">{mLabel(m)}</span>
                <span className="ml-auto shrink-0 text-xs text-muted-foreground">{ROLE_LABEL[m.role]}</span>
              </li>
            ))}
          </ul>
        </section>
        <section className="flex flex-col gap-2 border-t border-line pt-4">
          <h2 className="text-base font-medium text-fg">
            智能体 <span className="font-normal text-muted-foreground">{ch.agentBindings.length}</span>
          </h2>
          <ul className="flex flex-col gap-1.5">
            {boundRows.map(({ b, name, st }) => (
              <li key={b.agentId} className="flex min-w-0 items-center gap-2 text-sm">
                <span className="min-w-0 truncate text-fg">{name}</span>
                <span className="ml-auto flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                  <span className={cn('size-1.5 rounded-full', st.dot)} aria-hidden="true" /> {st.label}
                </span>
              </li>
            ))}
          </ul>
          <p className="text-xs text-muted-foreground">频道内不会写入专家记忆。</p>
        </section>
      </aside>

      <ChannelRunSheet
        channelId={ch.id}
        runId={runSheetId}
        canAnswer={runSheetId !== null && canAnswerFor(runSheetId)}
        canWrite={role !== 'viewer'}
        triggerRef={runSheetTriggerRef}
        onClose={() => setRunSheetId(null)}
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

function ChannelSidebar({ channelId }: { channelId: string }) {
  const chs = Q.useChannels();
  Q.useDrainPages(chs);
  return (
    <aside className="hidden w-56 shrink-0 flex-col border-r border-line lg:flex">
      <div className="flex h-14 shrink-0 items-center justify-between px-4.5">
        <span className="text-sm font-medium text-fg">频道</span>
        <Link to="/channels" className="text-xs text-muted-foreground underline-offset-2 hover:text-fg hover:underline">
          全部
        </Link>
      </div>
      <nav aria-label="频道列表" className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        <ul className="flex flex-col gap-0.5">
          {(chs.data ?? []).map((c) => (
            <li key={c.id}>
              <Link
                to="/channels/$channelId"
                params={{ channelId: c.id }}
                aria-current={c.id === channelId ? 'page' : undefined}
                className={cn(
                  NAV_ITEM,
                  c.id === channelId
                    ? 'bg-selected text-selected-foreground'
                    : 'text-muted-foreground hover:bg-hover hover:text-fg',
                )}
              >
                <Hash aria-hidden="true" className="size-3.5 shrink-0" />
                <span className="min-w-0 truncate">{c.name}</span>
                {c.unreadCount > 0 && c.id !== channelId && (
                  <span className="ml-auto shrink-0 text-xs text-muted-foreground">{c.unreadCount}</span>
                )}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
    </aside>
  );
}
