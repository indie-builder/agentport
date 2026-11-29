import type { AgentSummary, ConversationSearchItem } from '@agentport/shared';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { createResizableController, type ResizableSize } from '@ui-sdk/react/resizable';
import { Bot } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { OutputSelection } from '../../components/chat/conversation-outputs.js';
import { Page, PageHeader } from '../../components/page.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import { mergeOlderHistory, titleFromDetail } from '../../lib/chat-state.js';
import { isActivePhase, useChatStore } from '../../lib/chat-store.js';
import {
  useAgents,
  useAgentsTruncated,
  useConversation,
  useConversations,
  useRunApprovals,
  useRunQuestions,
} from '../../lib/queries.js';
import { readStorage } from '../../lib/storage.js';
import { toastError } from '../../lib/toast.js';
import { useChatStream } from '../../lib/use-chat-stream.js';
import { MEDIA_LG, MEDIA_XL, useMediaQuery } from '../../lib/use-media-query.js';
import { ChatColumn, ChatTopBar } from './chat-column.js';
import {
  type ChatAgentPickerProps,
  ChatDesktopShell,
  ChatOverlays,
  HISTORY_WIDTH_KEY,
  HistoryPanel,
  useChatActions,
} from './chat-overlays.js';

const EMPTY_AGENTS: AgentSummary[] = [];
const GENERAL_AGENT_VALUE = '__general__';

function storedHistorySize(): ResizableSize {
  const stored = Number(readStorage(HISTORY_WIDTH_KEY));
  return Number.isFinite(stored) && stored > 0 && stored <= 100 ? `${stored}%` : '240px';
}

export function ChatPage() {
  const search = useSearch({ from: '/_shell/chat' });
  const navigate = useNavigate();
  const agents = useAgents();
  const conversationId = search.conversation ?? null;
  const detail = useConversation(conversationId);

  const serverAgentId = detail.data?.conversation.agentId ?? null;
  const activeAgentId = serverAgentId ?? search.agent ?? null;

  useEffect(() => {
    if (!serverAgentId || serverAgentId === search.agent) return;
    void navigate({
      to: '/chat',
      search: (prev) => ({ ...prev, agent: serverAgentId }),
      replace: true,
    });
  }, [serverAgentId, search.agent, navigate]);

  if (
    !conversationId &&
    search.agent &&
    agents.isSuccess &&
    !agents.data.some((item) => item.id === search.agent)
  ) {
    return (
      <Page className="mx-auto h-full min-h-0 w-full max-w-220 overflow-y-auto p-6">
        <PageHeader title="对话" className="sr-only" />
        <EmptyState
          variant="permission"
          scale="page"
          icon={<Bot className="size-5" aria-hidden="true" />}
          title="找不到这位专家"
          description="链接中的专家可能已删除或不属于当前工作区。"
          action={
            <Button onClick={() => void navigate({ to: '/chat', search: {}, replace: true })}>
              开始新对话
            </Button>
          }
          secondaryAction={
            <Link to="/agents" className={buttonVariants({ variant: 'outline' })}>
              去找专家
            </Link>
          }
        />
      </Page>
    );
  }

  return (
    <ChatWorkspace
      agents={agents.data ?? EMPTY_AGENTS}
      agentId={activeAgentId}
      conversationId={conversationId}
      agentsError={agents.isError ? agents.error : null}
      onRetryAgents={() => void agents.refetch()}
      output={
        search.outputRun && search.outputPath
          ? { runId: search.outputRun, path: search.outputPath, mode: search.outputMode ?? 'read' }
          : null
      }
      onSelectOutput={(sel) =>
        void navigate({
          to: '/chat',
          search: (prev) => ({
            ...prev,
            outputRun: sel.runId,
            outputPath: sel.path,
            outputMode: sel.mode,
          }),
          replace: true,
        })
      }
      onConversationChange={(id, replace = false) =>
        void navigate({
          to: '/chat',
          search: (prev) => ({
            ...(id !== null && id === prev.conversation
              ? {
                  outputRun: prev.outputRun,
                  outputPath: prev.outputPath,
                  outputMode: prev.outputMode,
                }
              : {}),
            ...(activeAgentId && agents.data?.some((i) => i.id === activeAgentId && !i.isDefault)
              ? { agent: activeAgentId }
              : {}),
            ...(id ? { conversation: id } : {}),
          }),
          replace,
        })
      }
      onAgentChange={(id) =>
        void navigate({ to: '/chat', search: id === null ? {} : { agent: id } })
      }
      onSelectSearchResult={(item) =>
        void navigate({ to: '/chat', search: { agent: item.agentId, conversation: item.id } })
      }
    />
  );
}

function ChatWorkspace(p: {
  agents: NonNullable<ReturnType<typeof useAgents>['data']>;
  agentId: string | null;
  conversationId: string | null;
  agentsError: unknown | null;
  onRetryAgents: () => void;
  output: OutputSelection | null;
  onSelectOutput: (selection: OutputSelection) => void;
  onConversationChange: (conversationId: string | null, replace?: boolean) => void;
  onAgentChange: (agentId: string | null) => void;
  onSelectSearchResult: (item: ConversationSearchItem) => void;
}) {
  const {
    agents,
    agentId,
    conversationId,
    output,
    onSelectOutput,
    onConversationChange,
    onAgentChange,
  } = p;
  const agentsTruncated = useAgentsTruncated().data ?? false;
  const agent = agents.find((item) => item.id === agentId) ?? null;
  const defaultAgentId = agents.find((item) => item.isDefault)?.id ?? null;
  const historyAgentId = agentId ?? defaultAgentId;
  const specializedOptions = agents
    .filter((item) => item.enabled && !item.isDefault)
    .map((item) => ({ value: item.id, label: item.name, agent: item }));
  const agentOptions =
    specializedOptions.length > 0 || (agent !== null && !agent.isDefault)
      ? [{ value: GENERAL_AGENT_VALUE, label: '通用助手' }, ...specializedOptions]
      : [];

  const itemCount = useChatStore((s) => s.items.length);
  const phase = useChatStore((s) => s.phase);
  const runId = isActivePhase(phase) ? phase.runId : null;
  const running = phase.kind !== 'idle';
  const lastRunId = useChatStore((s) => s.lastRunId);
  const historyOpen = useChatStore((s) => s.historyOpen);
  const setHistoryOpen = useChatStore((s) => s.setHistoryOpen);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const workspaceToggleRef = useRef<HTMLButtonElement>(null);
  const workspaceFeedbackRef = useRef(false);
  const desktop = useMediaQuery(MEDIA_LG);
  const wide = useMediaQuery(MEDIA_XL);

  const conversations = useConversations(historyAgentId);
  const detail = useConversation(conversationId);
  const runApprovals = useRunApprovals(runId || lastRunId, runId !== null);
  const runQuestions = useRunQuestions(runId || lastRunId, runId !== null);
  const questionsByToolUseId = useMemo(
    () => new Map((runQuestions.data?.items ?? []).map((item) => [item.toolUseId, item])),
    [runQuestions.data],
  );
  const [historyPanels] = useState(createResizableController);
  const [historyCollapsed, setHistoryCollapsed] = useState(true);
  const [initialHistorySize] = useState(storedHistorySize);
  const lastHistorySize = useRef<ResizableSize>(initialHistorySize);
  useEffect(() => {
    if (!desktop || historyCollapsed) return;
    queueMicrotask(() => historyPanels.resize('history', lastHistorySize.current));
  }, [desktop, historyCollapsed, historyPanels]);
  const [workspaceOpen, setWorkspaceOpen] = useState(output !== null);
  const [search, setSearch] = useState<{ trigger: HTMLElement; inSheet: boolean } | null>(null);

  const stream = useChatStream({
    agentId,
    history: detail,
    onAccepted: (accepted) => onConversationChange(accepted.conversationId, true),
  });
  const { hydratedRef, historyPrefix, setHistoryPrefix } = stream;

  useEffect(
    () => () => {
      const store = useChatStore.getState();
      store.resetConversation(null);
      store.setHistoryOpen(false);
    },
    [],
  );
  useEffect(() => {
    if (!running && itemCount === 0) composerRef.current?.focus();
  }, [running, itemCount]);
  useEffect(() => {
    if (useChatStore.getState().conversationId !== conversationId)
      stream.resetWorkspace(conversationId);
  }, [conversationId, stream.resetWorkspace]);
  useEffect(() => {
    const data = detail.data;
    if (!data || running || !historyPrefix) return;
    const merged = mergeOlderHistory(historyPrefix, data, useChatStore.getState().items);
    if (!merged) return;
    setHistoryPrefix(merged.snapshot);
    useChatStore.getState().setItems(merged.items);
  }, [detail.data, running, historyPrefix, setHistoryPrefix]);

  const openConversation = (id: string) => {
    if (id !== conversationId) onConversationChange(id);
    setHistoryOpen(false);
  };
  const newConversation = useCallback(
    (carryDraft = false) => {
      stream.resetWorkspace(null, carryDraft);
      onConversationChange(null);
      setHistoryOpen(false);
      composerRef.current?.focus();
    },
    [stream.resetWorkspace, onConversationChange, setHistoryOpen],
  );
  const actions = useChatActions({
    conversationId,
    runId,
    lastRunId,
    captureRequest: stream.captureRequest,
    onOpenConversation: openConversation,
    onNewConversation: newConversation,
  });

  const agentPicker: ChatAgentPickerProps = {
    agent,
    agentId: agent && !agent.isDefault ? agent.id : GENERAL_AGENT_VALUE,
    agentOptions,
    agentsTruncated,
    onSwitchAgent: (id) => {
      const nextId = id === GENERAL_AGENT_VALUE ? null : id;
      if (nextId === agentId) return;
      stream.resetWorkspace(null, true);
      onAgentChange(nextId);
    },
  };

  const history = useMemo(
    () =>
      (conversations.data ?? []).map((c) => ({
        id: c.id,
        agentId: c.agentId,
        title: c.title || '未命名会话',
        updatedAt: c.updatedAt || c.createdAt,
      })),
    [conversations.data],
  );
  const showWelcome =
    itemCount === 0 &&
    !running &&
    !detail.isError &&
    (conversationId === null || !detail.isPending);
  const title = conversationId && detail.data ? titleFromDetail(detail.data) : '未命名会话';

  const renderHistoryPanel = (inSheet: boolean) => (
    <HistoryPanel
      history={history}
      pending={historyAgentId !== null && conversations.isPending}
      error={conversations.isError ? conversations.error : null}
      onRetry={() => void conversations.refetch()}
      conversationId={conversationId}
      branching={actions.branchPendingId}
      onOpen={openConversation}
      onBranch={actions.branch}
      onOpenSearch={(trigger) => setSearch({ trigger, inSheet })}
      onRename={(c, trigger) => actions.setRenaming({ entry: c, trigger, draft: c.title })}
      hasNextPage={conversations.hasNextPage}
      loadingMore={conversations.isFetchingNextPage}
      onLoadMore={() => void conversations.fetchNextPage()}
    />
  );

  const column = (
    <ChatColumn
      header={
        <ChatTopBar
          title={title}
          conversationId={conversationId}
          deleting={actions.deletePending}
          {...agentPicker}
          showAgentPicker={desktop ? historyCollapsed : !historyOpen}
          historyVisible={desktop ? !historyCollapsed : historyOpen}
          historyPanelId="chat-history"
          onToggleHistory={() => {
            if (desktop) {
              if (historyCollapsed) historyPanels.resize('history', lastHistorySize.current);
              else historyPanels.collapse('history');
              setHistoryCollapsed(!historyCollapsed);
            } else setHistoryOpen(!historyOpen);
          }}
          onOpenSearch={(trigger) => setSearch({ trigger, inSheet: false })}
          workspaceOpen={workspaceOpen}
          workspacePanelId="chat-workspace"
          onToggleWorkspace={() => {
            if (workspaceOpen) workspaceToggleRef.current?.focus();
            setWorkspaceOpen(!workspaceOpen);
          }}
          workspaceToggleRef={workspaceToggleRef}
          onRename={(trigger) => {
            if (conversationId)
              actions.setRenaming({
                entry: { id: conversationId, title, updatedAt: '' },
                trigger,
                draft: title,
              });
          }}
          onFork={() => conversationId && actions.branch(conversationId)}
          onDelete={(trigger) =>
            conversationId && actions.setDeleteTarget({ id: conversationId, title, trigger })
          }
        />
      }
      agent={agent}
      agentId={agentId}
      conversationId={conversationId}
      detail={detail}
      agentsError={p.agentsError}
      onRetryAgents={p.onRetryAgents}
      historyReady={
        conversationId === null || (agentId !== null && hydratedRef.current === conversationId)
      }
      runApprovals={runApprovals}
      onRetryStream={stream.retryStream}
      reconcileRun={stream.reconcileRun}
      approving={actions.approvingId}
      denying={actions.denyingId}
      cancelling={actions.cancelling}
      approvalItems={runApprovals.data?.items ?? []}
      questionsByToolUseId={questionsByToolUseId}
      questionsError={runQuestions.isError ? runQuestions.error : null}
      onRetryQuestions={() => void runQuestions.refetch()}
      liveRunId={runId}
      onApprove={actions.approve}
      onDeny={actions.deny}
      onCancel={actions.cancel}
      onBranchMessage={actions.branch}
      onRegenerate={() => void stream.regenerate()}
      regenerating={stream.regenerating}
      onSelectOutput={(selection) => {
        setWorkspaceOpen(true);
        onSelectOutput(selection);
      }}
      branchingMessageId={actions.branchingMessageId}
      onLoadOlder={() => {
        if (!detail.hasNextPage || detail.isFetching || running) return;
        void detail.fetchNextPage().then((r) => {
          if (r.isFetchNextPageError) toastError(r.error);
        });
      }}
      hasOlder={Boolean(historyPrefix?.conversationId === conversationId && detail.hasNextPage)}
      loadingOlder={detail.isFetchingNextPage}
      showWelcome={showWelcome}
      send={stream.send}
      composerRef={composerRef}
    />
  );

  if (conversationId && detail.isError && itemCount === 0 && !running) {
    return (
      <Page className="mx-auto h-full min-h-0 w-full max-w-220 overflow-y-auto p-6">
        <PageHeader title="对话" className="sr-only" />
        <div className="flex flex-col gap-3">
          <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />
          <Button
            variant="outline"
            size="sm"
            className="self-start"
            onClick={() => onConversationChange(null)}
          >
            开始新对话
          </Button>
        </div>
      </Page>
    );
  }
  if (conversationId && !running && itemCount === 0 && hydratedRef.current !== conversationId) {
    return (
      <Page className="mx-auto h-full min-h-0 w-full max-w-220 overflow-y-auto p-6">
        <PageHeader title="对话" className="sr-only" />
        <LoadingState rows={4} />
      </Page>
    );
  }

  const shared = {
    wide,
    workspaceOpen,
    conversationId,
    output,
    onSelectOutput,
    onNewConversation: newConversation,
    agentPicker,
  };

  return (
    <div className="flex h-full min-h-0 min-w-0">
      {desktop ? (
        <ChatDesktopShell
          {...shared}
          historyPanels={historyPanels}
          historyCollapsed={historyCollapsed}
          setHistoryCollapsed={setHistoryCollapsed}
          lastHistorySize={lastHistorySize}
          historyPanel={renderHistoryPanel(false)}
          column={column}
          onOutputFeedback={(ref) => {
            actions.attachOutputRef(ref);
            composerRef.current?.focus();
          }}
        />
      ) : (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">{column}</div>
      )}
      <ChatOverlays
        {...shared}
        desktop={desktop}
        setWorkspaceOpen={setWorkspaceOpen}
        workspaceToggleRef={workspaceToggleRef}
        workspaceFeedbackRef={workspaceFeedbackRef}
        composerRef={composerRef}
        historyPanel={renderHistoryPanel(true)}
        search={search}
        onCloseSearch={() => setSearch(null)}
        onSelectSearchResult={p.onSelectSearchResult}
        actions={actions}
      />
    </div>
  );
}
