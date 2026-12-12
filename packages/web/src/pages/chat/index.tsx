import { type AgentSummary, conversationRenameSchema, type OpenUiAction, type OutputRef } from '@agentport/shared';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import * as RS from '@ui-sdk/react/resizable';
import { Bot } from 'lucide-react';
import { type ComponentProps, memo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';

import { Composer } from '../../components/chat/chat-thread/composer.js';
import { type ChatPaneFeatures, MessagePane } from '../../components/chat/chat-thread/message-pane.js';
import { RunFooter, RunReconciliation, runStatusText } from '../../components/chat/chat-thread/parts.js';
import { ConversationOutputs, type OutputSelection } from '../../components/chat/conversation-outputs.js';
import { ConversationSearch } from '../../components/chat/conversation-search.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { FormDialog, FormField } from '../../components/form-dialog.js';
import { Page, PageHeader, PageNote } from '../../components/page.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import { defined } from '../../components/ui/part-class.js';
import { Sheet, SheetContent, SheetTitle } from '../../components/ui/sheet.js';
import { api, type ApprovalRequest } from '../../lib/api.js';
import { mergeOlderHistory, titleFromDetail } from '../../lib/chat-state.js';
import { isActivePhase, useChatStore } from '../../lib/chat-store.js';
import { cn } from '../../lib/cn.js';
import { focusOf } from '../../lib/dialog-guard.js';
import { useFormBlocker } from '../../lib/form.js';
import * as Q from '../../lib/queries.js';
import { readStorage, writeStorage } from '../../lib/storage.js';
import { toast, toastError, toastSuccess } from '../../lib/toast.js';
import { useChatStream } from '../../lib/use-chat-stream.js';
import { MEDIA_LG, MEDIA_XL, useMediaQuery } from '../../lib/use-media-query.js';
import {
  type AgentSelectCtx,
  buildHistoryMetrics,
  buildOutputMaps,
  ChatTopBar,
  type HistoryEntry,
  HistorySidebar,
  saveOpenUiBlockState,
} from './chat-panels.js';
import { WelcomeState, welcomeSuggestionsFor } from './welcome-state.js';

const EMPTY_AGENTS: AgentSummary[] = [];
const EMPTY_APPROVAL_ITEMS: ApprovalRequest[] = [];
const EMPTY_QUESTIONS = new Map<string, never>();
const GENERAL_AGENT = '__general__';
const HISTORY_WIDTH_KEY = 'agentport:chat-history-width';
const OPEN_UI_HANDLERS = {
  onToolCall: (i: {
    conversationId: string;
    toolName: string;
    args: Record<string, unknown>;
    messageId: string;
    blockKey: string;
  }) =>
    api.callOpenUiTool(i.conversationId, i.toolName, {
      args: i.args,
      messageId: i.messageId,
      blockKey: i.blockKey,
    }),
  onSaveState: saveOpenUiBlockState,
  onApprove: (i: { conversationId: string; approvalId: string }) =>
    api.approveOpenUiTool(i.conversationId, i.approvalId),
};

const ChatShell = ({ children }: { children: ReactNode }) => (
  <Page className="mx-auto h-full min-h-0 w-full max-w-220 overflow-y-auto p-6">
    <PageHeader title="对话" className="sr-only" />
    {children}
  </Page>
);

const ChatThread = memo(function ChatThread(p: Omit<ComponentProps<typeof MessagePane>, 'items'>) {
  return <MessagePane {...p} items={useChatStore((s) => s.items)} />;
});

const ChatRunStatus = () => (
  <div aria-live="polite" role="status" className="sr-only">
    {useChatStore((s) => (s.phase.kind !== 'idle' ? runStatusText(s.phase, s.activeToolName) : ''))}
  </div>
);

function ChatRunFooter({ onRetry }: { onRetry: () => void }) {
  const { phase, statusText } = useChatStore(
    useShallow((s) => ({
      phase: s.phase,
      statusText: s.phase.kind !== 'idle' ? runStatusText(s.phase, s.activeToolName) : '',
    })),
  );
  return phase.kind === 'idle' ? null : <RunFooter phase={phase} statusText={statusText} onRetry={onRetry} />;
}

const storedHistorySize = (): RS.ResizableSize => {
  const n = Number(readStorage(HISTORY_WIDTH_KEY));
  return Number.isFinite(n) && n > 0 && n <= 100 ? `${n}%` : '240px';
};

export function ChatPage() {
  const search = useSearch({ from: '/_shell/chat' });
  const navigate = useNavigate();
  const agents = Q.useAgents();
  const conversationId = search.conversation ?? null;
  const detail = Q.useConversation(conversationId);
  const serverAgentId = detail.data?.conversation.agentId ?? null;

  useEffect(() => {
    if (serverAgentId && serverAgentId !== search.agent)
      void navigate({ to: '/chat', search: (p) => ({ ...p, agent: serverAgentId }), replace: true });
  }, [serverAgentId, search.agent, navigate]);

  if (!conversationId && search.agent && agents.isSuccess && !agents.data.some((a) => a.id === search.agent)) {
    return (
      <ChatShell>
        <EmptyState
          variant="permission"
          scale="page"
          icon={<Bot className="size-5" aria-hidden="true" />}
          title="找不到这位专家"
          description="链接中的专家可能已删除或不属于当前工作区。"
          action={<Button onClick={() => void navigate({ to: '/chat', search: {}, replace: true })}>开始新对话</Button>}
          secondaryAction={
            <Link to="/agents" className={buttonVariants({ variant: 'outline' })}>
              去找专家
            </Link>
          }
        />
      </ChatShell>
    );
  }

  return (
    <ChatWorkspace
      agentsQuery={agents}
      agentId={serverAgentId ?? search.agent ?? null}
      conversationId={conversationId}
      detail={detail}
      output={
        search.outputRun && search.outputPath
          ? { runId: search.outputRun, path: search.outputPath, mode: search.outputMode ?? 'read' }
          : null
      }
    />
  );
}

function ChatWorkspace(p: {
  agentsQuery: ReturnType<typeof Q.useAgents>;
  agentId: string | null;
  conversationId: string | null;
  detail: ReturnType<typeof Q.useConversation>;
  output: OutputSelection | null;
}) {
  const { agentsQuery, agentId, conversationId, detail, output } = p;
  const agents = agentsQuery.data ?? EMPTY_AGENTS;
  const navigate = useNavigate();
  const agentsTruncated = Q.useAgentsTruncated().data ?? false;
  const agent = agents.find((a) => a.id === agentId) ?? null;
  const historyAgentId = agentId ?? (conversationId === null ? (agents.find((a) => a.isDefault)?.id ?? null) : null);
  const specialized = agents
    .filter((a) => a.enabled && !a.isDefault)
    .map((a) => ({ value: a.id, label: a.name, agent: a }));
  const agentOptions =
    specialized.length > 0 || (agent !== null && !agent.isDefault)
      ? [{ value: GENERAL_AGENT, label: '通用助手' }, ...specialized]
      : [];

  const { hasItems, phase, lastRun, lastRunId, historyOpen, setInput, setHistoryOpen } = useChatStore(
    useShallow((s) => ({
      hasItems: s.items.length > 0,
      phase: s.phase,
      lastRun: s.lastRun,
      lastRunId: s.lastRunId,
      historyOpen: s.historyOpen,
      setInput: s.setInput,
      setHistoryOpen: s.setHistoryOpen,
    })),
  );
  const runId = isActivePhase(phase) ? phase.runId : null;
  const running = phase.kind !== 'idle';

  const composerRef = useRef<HTMLTextAreaElement>(null);
  const workspaceToggleRef = useRef<HTMLButtonElement>(null);
  const workspaceFeedbackRef = useRef(false);
  const approvalInFlight = useRef(false);
  const [renaming, setRenaming] = useState<{ entry: HistoryEntry; trigger: HTMLElement } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; title: string; trigger: HTMLElement } | null>(null);
  const [deletedId, setDeletedId] = useState<string | null>(null);
  const [searchState, setSearchState] = useState<{ trigger: HTMLElement; inSheet: boolean } | null>(null);
  const desktop = useMediaQuery(MEDIA_LG);
  const wide = useMediaQuery(MEDIA_XL);

  const conversations = Q.useConversations(historyAgentId);
  const outputs = Q.useConversationOutputs(conversationId);
  const runApprovals = Q.useRunApprovals(runId || lastRunId, runId !== null);
  const runQuestions = Q.useRunQuestions(
    runId || lastRunId,
    runId !== null,
    runId !== null && phase.kind !== 'streaming',
  );
  const [historyPanels] = useState(RS.createResizableController);
  const [historyCollapsed, setHistoryCollapsed] = useState(true);
  const lastHistorySize = useRef<RS.ResizableSize>(useState(storedHistorySize)[0]);
  const [workspaceOpen, setWorkspaceOpen] = useState(output !== null);

  useEffect(() => {
    if (desktop && !historyCollapsed) queueMicrotask(() => historyPanels.resize('history', lastHistorySize.current));
  }, [desktop, historyCollapsed, historyPanels]);

  const onConversationChange = useCallback(
    (id: string | null, replace = false) =>
      void navigate({
        to: '/chat',
        search: (prev) => ({
          ...(id !== null && id === prev.conversation
            ? { outputRun: prev.outputRun, outputPath: prev.outputPath, outputMode: prev.outputMode }
            : {}),
          ...(agentId && agents.some((a) => a.id === agentId && !a.isDefault) ? { agent: agentId } : {}),
          ...(id ? { conversation: id } : {}),
        }),
        replace,
      }),
    [navigate, agentId, agents],
  );
  const onSelectOutput = (s: OutputSelection) =>
    void navigate({
      to: '/chat',
      search: (prev) => ({ ...prev, outputRun: s.runId, outputPath: s.path, outputMode: s.mode }),
      replace: true,
    });

  const stream = useChatStream({
    agentId,
    history: detail,
    onAccepted: (a) => onConversationChange(a.conversationId, true),
  });
  const sendRef = useRef(stream.send);
  sendRef.current = stream.send;
  const {
    resetWorkspace,
    historyPrefix,
    setHistoryPrefix,
    captureRequest,
    regenerate: streamRegenerate,
    retryStream,
  } = stream;

  useEffect(() => {
    const s = useChatStore.getState();
    if (s.pendingAttachments.length > 0) s.setPendingAttachments([]);
    return () => {
      useChatStore.getState().resetConversation(null);
      useChatStore.getState().setHistoryOpen(false);
    };
  }, []);
  const composerEnabled = agentId === null || agent !== null;
  useEffect(() => {
    if (running || hasItems || !composerEnabled) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.closest('[role="dialog"], [role="alertdialog"]')) return;
    composerRef.current?.focus();
  }, [running, hasItems, composerEnabled]);
  useEffect(() => {
    if (useChatStore.getState().conversationId !== conversationId) resetWorkspace(conversationId);
  }, [conversationId, resetWorkspace]);
  useEffect(() => {
    if (!detail.data || running || !historyPrefix) return;
    const merged = mergeOlderHistory(historyPrefix, detail.data, useChatStore.getState().items);
    if (!merged) return;
    setHistoryPrefix(merged.snapshot);
    useChatStore.getState().setItems(merged.items);
  }, [detail.data, running, historyPrefix, setHistoryPrefix]);

  const cancelMut = Q.useCancelRun();
  const approveMut = Q.useApproveRun();
  const denyMut = Q.useDenyRun();
  const branchMut = Q.useBranchConversation();
  const renameMut = Q.useRenameConversation();
  const deleteMut = Q.useDeleteConversation();
  const deleteBlocker = useFormBlocker(false, deleteMut.isPending);

  const openConversation = (id: string) => {
    if (id !== conversationId) onConversationChange(id);
    setHistoryOpen(false);
  };
  const newConversation = useCallback(
    (carryDraft = false) => {
      resetWorkspace(null, carryDraft);
      onConversationChange(null);
      setHistoryOpen(false);
      composerRef.current?.focus();
    },
    [resetWorkspace, onConversationChange, setHistoryOpen],
  );
  useEffect(() => {
    if (!deletedId || deleteMut.isPending) return;
    setDeletedId(null);
    if (deleteBlocker.status === 'blocked') deleteBlocker.reset?.();
    newConversation(true);
  }, [deletedId, deleteMut.isPending, deleteBlocker, newConversation]);

  const decideApproval = (kind: 'approve' | 'deny', item: ApprovalRequest) => {
    const activeRunId = runId || lastRunId;
    if (!activeRunId || approvalInFlight.current) return;
    approvalInFlight.current = true;
    (kind === 'approve' ? approveMut : denyMut).mutate(
      { runId: activeRunId, approvalId: item.id },
      {
        onSettled: () => (approvalInFlight.current = false),
        onSuccess: (d) =>
          toastSuccess(
            kind === 'approve'
              ? d.waiting
                ? `已批准 ${item.toolName}；仍在等待的调用可继续，无需重发消息`
                : '已批准工具。'
              : d.waiting
                ? `已拒绝 ${item.toolName}；等待中的调用会立即收到拒绝`
                : '已拒绝工具；本次调用不会执行。',
          ),
        onError: toastError,
      },
    );
  };

  const branch = (id: string, fromMessageId?: string) => {
    const owns = captureRequest();
    branchMut.mutate(
      { id, ...defined({ fromMessageId }) },
      { onSuccess: (c) => owns() && openConversation(c.id), onError: (e) => owns() && toastError(e) },
    );
  };
  const switchAgent = (id: string | null) => {
    const nextId = id === GENERAL_AGENT ? null : id;
    if (nextId === agentId) return;
    resetWorkspace(null, true);
    void navigate({ to: '/chat', search: nextId === null ? {} : { agent: nextId } });
  };
  const loadOlder = () => {
    if (detail.hasNextPage && !detail.isFetching && !running)
      void detail.fetchNextPage().then((r) => r.isFetchNextPageError && toastError(r.error));
  };
  const openUiAction = useCallback((action: OpenUiAction) => {
    if (useChatStore.getState().phase.kind !== 'idle') return void toast.info('当前回复正在生成，请完成后再操作');
    void sendRef.current(action.message, action);
  }, []);
  const openUiSnapshot = useMemo(
    () => ({ ...defined({ conversationId: conversationId ?? undefined }), ...OPEN_UI_HANDLERS }),
    [conversationId],
  );

  const { mutate: cancelRun } = cancelMut;
  const handleCancel = useCallback(() => runId && cancelRun(runId, { onError: toastError }), [runId, cancelRun]);

  const actionsRef = useRef({ decideApproval, onSelectOutput, branch, loadOlder, refetchDetail: detail.refetch });
  actionsRef.current = { decideApproval, onSelectOutput, branch, loadOlder, refetchDetail: detail.refetch };

  const approvePendingId = approveMut.isPending ? (approveMut.variables?.approvalId ?? null) : null;
  const denyPendingId = denyMut.isPending ? (denyMut.variables?.approvalId ?? null) : null;
  const approvalsOps = useMemo(
    () => ({
      pending: approvePendingId,
      denying: denyPendingId,
      onApprove: (item: ApprovalRequest) => actionsRef.current.decideApproval('approve', item),
      onDeny: (item: ApprovalRequest) => actionsRef.current.decideApproval('deny', item),
    }),
    [approvePendingId, denyPendingId],
  );
  const approvalItems = useMemo(() => {
    const items = runApprovals.data?.items;
    if (!items?.length) return EMPTY_APPROVAL_ITEMS;
    const pending = items.filter((a) => a.approvedAt === null && a.deniedAt === null);
    return pending.length ? pending : EMPTY_APPROVAL_ITEMS;
  }, [runApprovals.data?.items]);
  const questionsByToolUseId = useMemo(() => {
    const items = runQuestions.data?.items;
    return items?.length ? new Map(items.map((q) => [q.toolUseId, q])) : EMPTY_QUESTIONS;
  }, [runQuestions.data?.items]);
  const historyMetrics = useMemo(() => buildHistoryMetrics(detail.data), [detail.data]);
  const runFooter = useMemo(
    () => (phase.kind !== 'idle' ? <ChatRunFooter onRetry={retryStream} /> : null),
    [phase.kind, retryStream],
  );
  const { fetchNextPage: fetchMoreOutputs } = outputs;
  const runOutputs = useMemo(
    () => ({
      ...buildOutputMaps(outputs.data?.items),
      hasNextPage: outputs.hasNextPage,
      loadingMore: outputs.isFetchingNextPage,
      onLoadMore: () => void fetchMoreOutputs(),
    }),
    [outputs.data?.items, outputs.hasNextPage, outputs.isFetchingNextPage, fetchMoreOutputs],
  );
  const handleSelectOutput = useCallback((s: OutputSelection) => {
    setWorkspaceOpen(true);
    actionsRef.current.onSelectOutput(s);
  }, []);
  const handleBranchMessage = useCallback(
    (msgId: string) => conversationId && actionsRef.current.branch(conversationId, msgId),
    [conversationId],
  );
  const handleRegenerate = useCallback(() => void streamRegenerate(), [streamRegenerate]);
  const handleRetryDetail = useCallback(() => void actionsRef.current.refetchDetail(), []);
  const handleLoadOlder = useCallback(() => actionsRef.current.loadOlder(), []);
  const branchingMessageId = branchMut.isPending ? (branchMut.variables?.fromMessageId ?? null) : null;
  const openUiEnabled = agent?.uiFormat === 'openui';
  const currentRunId = runId ?? lastRunId;

  const chatFeatures = useMemo<ChatPaneFeatures>(
    () => ({
      approvals: approvalsOps,
      approvalItems,
      questionsByToolUseId,
      liveRunId: runId,
      lastRun,
      historyMetrics,
      runFooter,
      currentRunId,
      runOutputs,
      onSelectOutput: handleSelectOutput,
      onBranchMessage: handleBranchMessage,
      branchingMessageId,
      onRegenerate: handleRegenerate,
      regenerating: stream.regenerating,
      openUi: openUiEnabled,
      onAction: openUiAction,
      openUiSnapshot,
    }),
    [
      approvalsOps,
      approvalItems,
      questionsByToolUseId,
      runId,
      lastRun,
      historyMetrics,
      runFooter,
      currentRunId,
      runOutputs,
      handleSelectOutput,
      handleBranchMessage,
      branchingMessageId,
      handleRegenerate,
      stream.regenerating,
      openUiEnabled,
      openUiAction,
      openUiSnapshot,
    ],
  );

  const hydrated = stream.hydratedRef.current === conversationId;
  const agentUnavailable = Boolean(conversationId && agentId && !agent && agentsQuery.isSuccess);
  const showWelcome = !hasItems && !running && !detail.isError && (conversationId === null || hydrated);
  const canShowWelcome = showWelcome && (agentId === null || agent !== null);
  const welcomeNode = useMemo(() => (canShowWelcome ? <WelcomeState agent={agent} /> : null), [canShowWelcome, agent]);
  const agentCtx: AgentSelectCtx = {
    agent,
    agentId: agent && !agent.isDefault ? agent.id : GENERAL_AGENT,
    options: agentOptions,
    truncated: agentsTruncated,
    onSwitch: switchAgent,
  };
  const title = conversationId && detail.data ? titleFromDetail(detail.data) : '未命名会话';

  if (conversationId && !hasItems && !running && (detail.isError || detail.isPending)) {
    return (
      <ChatShell>
        {detail.isError ? (
          <div className="flex flex-col gap-3">
            <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />
            <Button variant="outline" size="sm" className="self-start" onClick={() => onConversationChange(null)}>
              开始新对话
            </Button>
          </div>
        ) : (
          <LoadingState rows={4} />
        )}
      </ChatShell>
    );
  }

  const renderHistory = (inSheet: boolean) => (
    <HistorySidebar
      agentCtx={agentCtx}
      conversations={conversations}
      pending={
        (historyAgentId !== null && conversations.isPending) ||
        (conversationId !== null && historyAgentId === null && detail.isPending)
      }
      conversationId={conversationId}
      branching={branchMut.isPending ? (branchMut.variables?.id ?? null) : null}
      onOpen={openConversation}
      onBranch={branch}
      onOpenSearch={(trigger) => setSearchState({ trigger, inSheet })}
      onRename={(entry, trigger) => setRenaming({ entry, trigger })}
      onNew={() => newConversation()}
      {...(inSheet ? { onClose: () => setHistoryOpen(false) } : {})}
    />
  );

  const outputsView = (inline: boolean, onFeedback: (ref: OutputRef) => void) => (
    <ConversationOutputs
      inline={inline}
      conversationId={conversationId}
      selection={output}
      onSelect={onSelectOutput}
      onFeedback={onFeedback}
    />
  );

  const searchDialog = searchState && (
    <ConversationSearch
      open
      onOpenChange={(open) => !open && setSearchState(null)}
      finalFocus={focusOf(searchState.trigger)}
      onSelect={(item) => {
        setSearchState(null);
        setHistoryOpen(false);
        void navigate({ to: '/chat', search: { agent: item.agentId, conversation: item.id } });
      }}
    />
  );
  const renameDialog = renaming && (
    <FormDialog
      onClose={() => setRenaming(null)}
      title="重命名会话"
      schema={conversationRenameSchema}
      defaultValues={{ title: renaming.entry.title }}
      draft="这次修改的标题会丢失。"
      pending={renameMut.isPending}
      finalFocus={focusOf(renaming.trigger)}
      onSubmit={async ({ title: nextTitle }) => {
        await renameMut.mutateAsync({ id: renaming.entry.id, title: nextTitle });
      }}
    >
      {(form, { pending }) => (
        <FormField control={form.control} name="title" label="标题" required disabled={pending} />
      )}
    </FormDialog>
  );

  const column = (
    <Page className="h-full min-h-0 flex-1 gap-0 overflow-hidden bg-surface">
      <div className="flex min-h-0 flex-1 flex-col">
        <ChatTopBar
          agentCtx={agentCtx}
          title={title}
          conversationId={conversationId}
          deleting={deleteMut.isPending}
          showAgentPicker={desktop ? historyCollapsed : !historyOpen}
          historyVisible={desktop ? !historyCollapsed : historyOpen}
          onToggleHistory={() => {
            if (desktop) {
              if (historyCollapsed) historyPanels.resize('history', lastHistorySize.current);
              else historyPanels.collapse('history');
              setHistoryCollapsed(!historyCollapsed);
            } else setHistoryOpen(!historyOpen);
          }}
          onOpenSearch={(trigger) => setSearchState({ trigger, inSheet: false })}
          workspaceOpen={workspaceOpen}
          onToggleWorkspace={() => {
            if (workspaceOpen) workspaceToggleRef.current?.focus();
            setWorkspaceOpen(!workspaceOpen);
          }}
          workspaceToggleRef={workspaceToggleRef}
          onRename={(trigger) =>
            conversationId && setRenaming({ entry: { id: conversationId, title, updatedAt: '' }, trigger })
          }
          onFork={() => conversationId && branch(conversationId)}
          onDelete={(trigger) => conversationId && setDeleteTarget({ id: conversationId, title, trigger })}
        />
        <ChatThread
          loading={conversationId !== null && !running && !hasItems && !hydrated}
          error={detail.isError ? detail.error : null}
          onRetry={handleRetryDetail}
          hasOlder={Boolean(stream.historyPrefix?.conversationId === conversationId && detail.hasNextPage)}
          loadingOlder={detail.isFetchingNextPage}
          onLoadOlder={handleLoadOlder}
          olderDisabled={detail.isFetching || running}
          running={running}
          streaming={running && phase.kind !== 'detached'}
          chat={chatFeatures}
          welcome={welcomeNode}
        />
        <ChatRunStatus />
        {isActivePhase(phase) && <RunReconciliation phase={phase} reconcileRun={stream.reconcileRun} />}
        {agentsQuery.isError && (
          <ErrorState
            error={agentsQuery.error}
            onRetry={() => void agentsQuery.refetch()}
            title="专家列表刷新失败，保留当前会话"
          />
        )}
        {runApprovals.isError && <ErrorState error={runApprovals.error} onRetry={() => void runApprovals.refetch()} />}
        {runQuestions.isError && (
          <ErrorState
            title="提问状态没有加载出来"
            error={runQuestions.error}
            onRetry={() => void runQuestions.refetch()}
          />
        )}
        {canShowWelcome && (
          <div className="mx-auto flex w-full max-w-220 shrink-0 flex-wrap gap-2 px-6 pb-2">
            {welcomeSuggestionsFor(agent).map(([label, Icon, prompt]) => (
              <Button
                key={label}
                variant="outline"
                size="sm"
                type="button"
                onClick={() => (setInput(prompt), composerRef.current?.focus())}
              >
                <Icon data-icon="inline-start" /> {label}
              </Button>
            ))}
          </div>
        )}
        {agentUnavailable && (
          <div className="mx-auto w-full max-w-220 shrink-0 px-6 pb-1">
            <PageNote
              title="当前专家不可用，无法继续发送消息"
              description="该专家可能已归档、删除或不在可用列表中。"
              action={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => (resetWorkspace(null), void navigate({ to: '/chat', search: {}, replace: true }))}
                >
                  开始新对话
                </Button>
              }
            />
          </div>
        )}
        <Composer
          agent={agent}
          enabled={composerEnabled}
          {...(agentUnavailable ? { placeholder: '所属专家不可用，无法继续发送' } : {})}
          send={stream.send}
          textareaRef={composerRef}
          welcome={showWelcome}
          historyReady={conversationId === null || (agentId !== null && hydrated)}
          cancelling={cancelMut.isPending}
          onCancel={handleCancel}
        />
      </div>
    </Page>
  );

  return (
    <div className="flex h-full min-h-0 min-w-0">
      <Sheet side="left" open={historyOpen && !desktop} onOpenChange={setHistoryOpen}>
        <SheetContent showCloseButton={false} aria-describedby={undefined} className="w-73.5! max-w-full! gap-5 p-0">
          <SheetTitle className="sr-only">会话历史</SheetTitle>
          {renderHistory(true)}
          {!desktop && renameDialog}
          {searchState?.inSheet && searchDialog}
        </SheetContent>
      </Sheet>
      <Sheet
        side="right"
        open={workspaceOpen && !wide}
        onOpenChange={(open) => {
          workspaceFeedbackRef.current = false;
          if (!open) workspaceToggleRef.current?.focus();
          setWorkspaceOpen(open);
        }}
      >
        <SheetContent
          aria-describedby={undefined}
          finalFocus={() => (workspaceFeedbackRef.current ? composerRef.current : workspaceToggleRef.current)}
          className="w-100! max-w-full! gap-0 p-0"
        >
          <SheetTitle className="sr-only">会话成果</SheetTitle>
          {outputsView(false, (ref) => {
            useChatStore.getState().setOutputRef(ref);
            workspaceFeedbackRef.current = true;
            setWorkspaceOpen(false);
          })}
        </SheetContent>
      </Sheet>
      {desktop ? (
        <RS.Resizable
          orientation="horizontal"
          controller={historyPanels}
          className="min-h-0 w-full"
          onLayoutCommit={(next, details) => {
            if ((details.reason === 'drag' || details.reason === 'step-key') && next[0])
              writeStorage(HISTORY_WIDTH_KEY, String(next[0]));
          }}
          onLayoutChange={(next) => {
            if (next[0]) lastHistorySize.current = `${next[0]}%`;
            setHistoryCollapsed(next[0] === 0);
          }}
        >
          <RS.ResizablePanel
            id="history"
            defaultSize={historyCollapsed ? 0 : lastHistorySize.current}
            minSize="200px"
            maxSize="360px"
            collapsible
          >
            {!historyCollapsed && (
              <aside
                id="chat-history"
                className="flex h-full min-w-0 flex-col gap-3 overflow-hidden bg-surface"
                aria-label="会话历史"
              >
                {renderHistory(false)}
              </aside>
            )}
          </RS.ResizablePanel>
          <RS.ResizableHandle
            disabled={historyCollapsed}
            className={historyCollapsed ? 'hidden' : 'w-px border-r'}
            aria-label="调整会话列表宽度"
          />
          <RS.ResizablePanel id="chat" minSize={wide && workspaceOpen ? '800px' : '400px'}>
            <div className="flex h-full min-h-0">
              <div className="relative min-w-0 flex-1">{column}</div>
              {wide && (
                <div
                  inert={!workspaceOpen}
                  aria-hidden={!workspaceOpen}
                  className={cn(
                    'h-full shrink-0 overflow-hidden transition-[width] duration-[160ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none',
                    workspaceOpen ? 'w-[400px]' : 'w-0',
                  )}
                >
                  {outputsView(true, (ref) => {
                    useChatStore.getState().setOutputRef(ref);
                    composerRef.current?.focus();
                  })}
                </div>
              )}
            </div>
          </RS.ResizablePanel>
        </RS.Resizable>
      ) : (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">{column}</div>
      )}
      {(desktop || !historyOpen) && renameDialog}
      {deleteTarget && (
        <ConfirmDialog
          open
          onClose={() => setDeleteTarget(null)}
          title="删除会话？"
          description={`「${deleteTarget.title}」及其消息、运行记录会被永久删除，无法恢复。`}
          confirmLabel="删除会话"
          onConfirm={async () => {
            await deleteMut.mutateAsync(deleteTarget.id);
            if (deleteTarget.id === conversationId) setDeletedId(deleteTarget.id);
            toastSuccess('会话已删除');
          }}
          finalFocus={() =>
            deleteTarget.trigger.isConnected && !deleteTarget.trigger.matches(':disabled')
              ? deleteTarget.trigger
              : composerRef.current
          }
        />
      )}
      <ConfirmDialog
        open={deleteBlocker.status === 'blocked'}
        onClose={() => deleteBlocker.reset?.()}
        title="会话正在删除"
        description="正在删除会话，请等待请求完成。"
        confirmLabel="放弃并离开"
        confirmDisabled={deleteMut.isPending}
        onConfirm={async () => deleteBlocker.proceed()}
      />
      {searchState && !searchState.inSheet && searchDialog}
    </div>
  );
}
