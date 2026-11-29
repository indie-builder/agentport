import type { ConversationSearchItem } from '@agentport/shared';
import { createResizableController, type ResizableSize } from '@ui-sdk/react/resizable';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { OutputSelection } from '../../components/chat/conversation-outputs.js';
import { Page, PageHeader } from '../../components/page.js';
import { ErrorState, LoadingState } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import { mergeOlderHistory, titleFromDetail } from '../../lib/chat-state.js';
import { isActivePhase, useChatStore } from '../../lib/chat-store.js';
import {
  type useAgents,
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
import { ChatColumn } from './chat-column.js';
import {
  type ChatAgentPickerProps,
  ChatDesktopShell,
  ChatOverlays,
  HISTORY_WIDTH_KEY,
} from './chat-overlays.js';
import { ChatTopBar } from './chat-top-bar.js';
import { HistoryPanel } from './history-panel.js';
import { useChatActions } from './use-chat-actions.js';

const GENERAL_AGENT_VALUE = '__general__';

function storedHistorySize(): ResizableSize {
  const stored = Number(readStorage(HISTORY_WIDTH_KEY));
  return Number.isFinite(stored) && stored > 0 && stored <= 100 ? `${stored}%` : '240px';
}

export function ChatWorkspace({
  agents,
  agentId,
  conversationId,
  agentsError,
  onRetryAgents,
  output,
  onSelectOutput,
  onConversationChange,
  onAgentChange,
  onSelectSearchResult,
}: {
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

  const itemCount = useChatStore((state) => state.items.length);
  const phase = useChatStore((state) => state.phase);
  const runId = isActivePhase(phase) ? phase.runId : null;
  const running = phase.kind !== 'idle';
  const lastRunId = useChatStore((state) => state.lastRunId);
  const historyOpen = useChatStore((state) => state.historyOpen);
  const setHistoryOpen = useChatStore((state) => state.setHistoryOpen);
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
            if (conversationId) {
              actions.setRenaming({
                entry: { id: conversationId, title, updatedAt: '' },
                trigger,
                draft: title,
              });
            }
          }}
          onFork={() => {
            if (conversationId) actions.branch(conversationId);
          }}
          onDelete={(trigger) => {
            if (conversationId) actions.setDeleteTarget({ id: conversationId, title, trigger });
          }}
        />
      }
      agent={agent}
      agentId={agentId}
      conversationId={conversationId}
      detail={detail}
      agentsError={agentsError}
      onRetryAgents={onRetryAgents}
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

  return (
    <div className="flex h-full min-h-0 min-w-0">
      {desktop ? (
        <ChatDesktopShell
          wide={wide}
          historyPanels={historyPanels}
          historyCollapsed={historyCollapsed}
          setHistoryCollapsed={setHistoryCollapsed}
          lastHistorySize={lastHistorySize}
          workspaceOpen={workspaceOpen}
          conversationId={conversationId}
          output={output}
          onSelectOutput={onSelectOutput}
          onNewConversation={newConversation}
          agentPicker={agentPicker}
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
        desktop={desktop}
        wide={wide}
        workspaceOpen={workspaceOpen}
        setWorkspaceOpen={setWorkspaceOpen}
        workspaceToggleRef={workspaceToggleRef}
        workspaceFeedbackRef={workspaceFeedbackRef}
        composerRef={composerRef}
        conversationId={conversationId}
        output={output}
        onSelectOutput={onSelectOutput}
        onNewConversation={newConversation}
        agentPicker={agentPicker}
        historyPanel={renderHistoryPanel(true)}
        search={search}
        onCloseSearch={() => setSearch(null)}
        onSelectSearchResult={onSelectSearchResult}
        actions={actions}
      />
    </div>
  );
}
