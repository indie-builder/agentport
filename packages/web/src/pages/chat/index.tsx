import { type OpenUiAction } from '@agentport/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import * as RS from '@ui-sdk/react/resizable';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';

import { type ChatPaneFeatures } from '../../components/chat/chat-thread/message-pane.js';
import { type SaveToKnowledgeTarget } from '../../components/chat/chat-thread/save-to-knowledge-dialog.js';
import { type OutputSelection } from '../../components/chat/conversation-outputs.js';
import { ErrorState, LoadingState } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import { defined } from '../../components/ui/part-class.js';
import { can } from '../../lib/access.js';
import { type ApprovalRequest } from '../../lib/api.js';
import { downloadBlob } from '../../lib/browser-files.js';
import { mergeOlderHistory, titleFromDetail } from '../../lib/chat-state.js';
import { copyTextToClipboard } from '../../lib/chat-steering.js';
import { isActivePhase, useChatStore } from '../../lib/chat-store.js';
import { useFormBlocker } from '../../lib/form.js';
import { rpc } from '../../lib/orpc.js';
import * as Q from '../../lib/queries.js';
import { writeStorage } from '../../lib/storage.js';
import { toast, toastError, toastSuccess } from '../../lib/toast.js';
import { useChatStream } from '../../lib/use-chat-stream.js';
import { MEDIA_LG, MEDIA_XL, useMediaQuery } from '../../lib/use-media-query.js';
import { useBackgroundRunsStore } from '../../lib/user-events.js';
import {
  ChatColumn,
  ChatRunFooter,
  ChatShell,
  EMPTY_AGENTS,
  EMPTY_APPROVAL_ITEMS,
  EMPTY_QUESTIONS,
  GENERAL_AGENT,
  HISTORY_WIDTH_KEY,
  MissingAgentState,
  OPEN_UI_HANDLERS,
  storedHistorySize,
} from './chat-column.js';
import { ChatDialogs, type ChatEditResendTarget, type ChatEvalTarget, type ChatRewindTarget } from './chat-dialogs.js';
import { ChatWorkspaceLayout } from './chat-layout.js';
import {
  type AgentSelectCtx,
  buildHistoryMetrics,
  buildOutputMaps,
  type HistoryEntry,
  HistorySidebar,
} from './chat-panels.js';
import { WelcomeState } from './welcome-state.js';

let chatChunksPrefetched = false;

export function ChatPage() {
  const search = useSearch({ from: '/_shell/chat' });
  const navigate = useNavigate();
  const agents = Q.useAgents();
  const conversationId = search.conversation ?? null;
  const detail = Q.useConversation(conversationId);
  const serverAgentId = detail.data?.conversation.agentId ?? null;

  useEffect(() => {
    if (chatChunksPrefetched) return;
    const warm = () => {
      chatChunksPrefetched = true;
      void import('../../components/markdown.js');
      void import('../../openui/renderer.js');
    };
    if (typeof requestIdleCallback === 'function') {
      const id = requestIdleCallback(warm, { timeout: 1_500 });
      return () => cancelIdleCallback(id);
    }
    const id = setTimeout(warm, 300);
    return () => clearTimeout(id);
  }, []);

  useEffect(() => {
    if (serverAgentId && serverAgentId !== search.agent)
      void navigate({ to: '/chat', search: (p) => ({ ...p, agent: serverAgentId }), replace: true });
  }, [serverAgentId, search.agent, navigate]);

  if (!conversationId && search.agent && agents.isSuccess && !agents.data.some((a) => a.id === search.agent)) {
    return <MissingAgentState onStartNew={() => void navigate({ to: '/chat', search: {}, replace: true })} />;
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
  const qc = useQueryClient();
  const me = useQuery(Q.meQuery);
  const agents = agentsQuery.data ?? EMPTY_AGENTS;
  const navigate = useNavigate();
  const dataDomainRestricted = Boolean(detail.data?.conversation.dataDomainRestricted);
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
  const approvalInFlight = useRef(false);
  const pendingDeleteRedirectRef = useRef(false);
  const [renaming, setRenaming] = useState<{ entry: HistoryEntry; trigger: HTMLElement } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; title: string; trigger: HTMLElement } | null>(null);
  const [evalTarget, setEvalTarget] = useState<ChatEvalTarget | null>(null);
  const [saveKbTarget, setSaveKbTarget] = useState<SaveToKnowledgeTarget | null>(null);
  const [exportingMarkdown, setExportingMarkdown] = useState(false);
  const [searchTrigger, setSearchTrigger] = useState<HTMLElement | null>(null);
  const [secretsTrigger, setSecretsTrigger] = useState<HTMLElement | null>(null);
  const [editResendTarget, setEditResendTarget] = useState<ChatEditResendTarget | null>(null);
  const [rewindTarget, setRewindTarget] = useState<ChatRewindTarget | null>(null);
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
  const [savedHistorySize, setSavedHistorySize] = useState<RS.ResizableSize>(storedHistorySize);
  const [workspaceOpen, setWorkspaceOpen] = useState(output !== null);

  useEffect(() => {
    if (desktop && !historyCollapsed) queueMicrotask(() => historyPanels.resize('history', savedHistorySize));
  }, [desktop, historyCollapsed, historyPanels, savedHistorySize]);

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
  useEffect(() => {
    sendRef.current = stream.send;
  }, [stream.send]);
  const {
    resetWorkspace,
    historyPrefix,
    setHistoryPrefix,
    captureRequest,
    regenerate: streamRegenerate,
    steer: streamSteer,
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
  const rewindMut = useMutation({
    mutationFn: ({ cid, messageId }: { cid: string; messageId: string }) =>
      rpc.chat.rewindConversation({ params: { conversationId: cid }, body: { messageId } }),
  });
  const skillDraftMut = Q.useSkillDraftFromRun();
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
    if (!pendingDeleteRedirectRef.current || deleteMut.isPending) return;
    pendingDeleteRedirectRef.current = false;
    if (!deleteMut.isSuccess) return;
    if (deleteBlocker.status === 'blocked') deleteBlocker.reset?.();
    newConversation(true);
  }, [deleteMut.isPending, deleteMut.isSuccess, deleteBlocker, newConversation]);

  const decideApproval = (kind: 'approve' | 'deny', item: ApprovalRequest) => {
    const activeRunId = runId || lastRunId;
    if (!activeRunId || approvalInFlight.current) return;
    approvalInFlight.current = true;
    (kind === 'approve' ? approveMut : denyMut).mutate(
      { runId: activeRunId, approvalId: item.id },
      {
        onSettled: () => (approvalInFlight.current = false),
        onSuccess: (d) => {
          if (conversationId) useBackgroundRunsStore.getState().clearPendingAction(conversationId);
          toastSuccess(
            kind === 'approve'
              ? d.waiting
                ? `已批准 ${item.toolName}；仍在等待的调用可继续，无需重发消息`
                : '已批准工具。'
              : d.waiting
                ? `已拒绝 ${item.toolName}；等待中的调用会立即收到拒绝`
                : '已拒绝工具；本次调用不会执行。',
          );
        },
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
  const handleSteer = useCallback(() => void streamSteer(), [streamSteer]);
  const { mutate: createSkillDraft } = skillDraftMut;
  const title = conversationId && detail.data ? titleFromDetail(detail.data) : '未命名会话';
  const canCreateSkillDraft = !dataDomainRestricted && can(me.data, 'skills.create');
  const canCreateEvalCase = !dataDomainRestricted && can(me.data, 'eval.manage');
  const canSaveToKnowledge = !dataDomainRestricted && can(me.data, 'knowledge.content.manage');
  const canUpdateConversation = can(me.data, 'conversations.update');
  const runRewind = useCallback(
    async (messageId: string, editedText?: string) => {
      if (!conversationId) return;
      const items = useChatStore.getState().items;
      const userIdx = items.findIndex((it) => it.kind === 'user' && it.messageId === messageId);
      let targetMsgId = messageId;
      let nextItems = userIdx >= 0 ? items.slice(0, userIdx + 1) : items;
      if (editedText !== undefined && userIdx > 0) {
        for (let i = userIdx - 1; i >= 0; i -= 1) {
          const it = items[i];
          const prevId =
            it && it.kind !== 'notice'
              ? it.kind === 'tool'
                ? (it.resultMessageId ?? it.id?.split(':')[0])
                : (it.messageId ?? it.id?.split(':')[0])
              : undefined;
          if (prevId) {
            targetMsgId = prevId;
            nextItems = items.slice(0, userIdx);
            break;
          }
        }
      }
      const res = await rewindMut.mutateAsync({ cid: conversationId, messageId: targetMsgId });
      const st = useChatStore.getState();
      st.setItems(nextItems);
      st.setLastRun(null);
      setHistoryPrefix(null);
      void qc.invalidateQueries({ queryKey: Q.chatKeys.conversation(conversationId) });
      void qc.invalidateQueries({ queryKey: Q.chatKeys.conversations() });
      if (editedText !== undefined) {
        setEditResendTarget(null);
        await sendRef.current(editedText);
      } else {
        setRewindTarget(null);
        toastSuccess(res.removedCount > 0 ? `已回退到此处（移除 ${res.removedCount} 条后续消息）` : '已回退到此处');
        composerRef.current?.focus();
      }
    },
    [conversationId, qc, rewindMut, setHistoryPrefix],
  );
  const handleSaveToKnowledge = useCallback(
    (info: { answer: string; messageId: string | null; runId: string | undefined; trigger: HTMLElement | null }) => {
      const items = useChatStore.getState().items;
      let question = '';
      if (info.runId) {
        const direct = items.find((i) => i.kind === 'user' && i.runId === info.runId);
        if (direct?.kind === 'user') question = direct.text;
        else {
          const idx = items.findIndex((i) => i.kind !== 'user' && i.kind !== 'notice' && i.runId === info.runId);
          for (let j = (idx < 0 ? items.length : idx) - 1; j >= 0; j -= 1) {
            const it = items[j];
            if (it?.kind === 'user') {
              question = it.text;
              break;
            }
          }
        }
      }
      setSaveKbTarget({
        title: question ? (question.split('\n')[0]?.slice(0, 80) ?? title) : title,
        question,
        answer: info.answer,
        conversationId,
        messageId: info.messageId,
        trigger: info.trigger,
      });
    },
    [conversationId, title],
  );
  const exportMarkdown = useCallback(
    async (mode: 'copy' | 'download') => {
      if (!conversationId || exportingMarkdown) return;
      if (dataDomainRestricted) {
        toastError(new Error('该会话包含受限数据域内容，禁止复制或导出。'));
        return;
      }
      setExportingMarkdown(true);
      try {
        const res = await rpc.chat.exportConversation({ params: { conversationId } });
        if (mode === 'copy') {
          const ok = await copyTextToClipboard(res.markdown);
          if (ok) toastSuccess('已复制会话 Markdown');
          else toastError(new Error('无法访问剪贴板，请使用「导出 Markdown」下载文件。'));
        } else {
          downloadBlob(new Blob([res.markdown], { type: 'text/markdown;charset=utf-8' }), res.filename);
          toastSuccess('已导出会话 Markdown');
        }
      } catch (err) {
        toastError(err);
      } finally {
        setExportingMarkdown(false);
      }
    },
    [conversationId, dataDomainRestricted, exportingMarkdown],
  );
  const handleCreateSkillDraft = useCallback(
    (targetRunId: string) =>
      createSkillDraft(targetRunId, {
        onSuccess: (skill) =>
          toast.success(`已提炼技能草稿「${skill.name}」`, {
            duration: 6000,
            action: {
              label: '查看草稿',
              onAction: () => void navigate({ to: '/skills', search: { status: 'draft' } }),
            },
          }),
        onError: toastError,
      }),
    [createSkillDraft, navigate],
  );
  const handleCreateEvalCase = useCallback(
    (targetRunId: string, trigger: HTMLElement | null) => {
      const items = useChatStore.getState().items;
      const direct = items.find((i) => i.kind === 'user' && i.runId === targetRunId);
      let prompt = direct?.kind === 'user' ? direct.text : '';
      if (!prompt) {
        const asstIdx = items.findIndex((i) => i.kind !== 'user' && i.kind !== 'notice' && i.runId === targetRunId);
        for (let idx = (asstIdx < 0 ? items.length : asstIdx) - 1; idx >= 0; idx -= 1) {
          const item = items[idx];
          if (item?.kind === 'user') {
            prompt = item.text;
            break;
          }
        }
      }
      setEvalTarget({ runId: targetRunId, title, prompt, trigger });
    },
    [title],
  );
  const creatingSkillDraftRunId = skillDraftMut.isPending ? (skillDraftMut.variables ?? null) : null;

  const actionsRef = useRef({ decideApproval, onSelectOutput, branch, loadOlder, refetchDetail: detail.refetch });
  useEffect(() => {
    actionsRef.current = { decideApproval, onSelectOutput, branch, loadOlder, refetchDetail: detail.refetch };
  });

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
  const rewindingMessageId = rewindMut.isPending ? (rewindMut.variables?.messageId ?? null) : null;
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
      onEditResendMessage: canUpdateConversation && conversationId ? setEditResendTarget : undefined,
      onRewindMessage: canUpdateConversation && conversationId ? setRewindTarget : undefined,
      rewindingMessageId,
      onRegenerate: handleRegenerate,
      regenerating: stream.regenerating,
      onCreateSkillDraft: canCreateSkillDraft ? handleCreateSkillDraft : undefined,
      creatingSkillDraftRunId,
      onCreateEvalCase: canCreateEvalCase ? handleCreateEvalCase : undefined,
      onSaveToKnowledge: canSaveToKnowledge ? handleSaveToKnowledge : undefined,
      conversationTitle: title,
      canEvaluate: canCreateEvalCase,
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
      canUpdateConversation,
      conversationId,
      rewindingMessageId,
      handleRegenerate,
      stream.regenerating,
      canCreateSkillDraft,
      handleCreateSkillDraft,
      creatingSkillDraftRunId,
      canCreateEvalCase,
      handleCreateEvalCase,
      canSaveToKnowledge,
      handleSaveToKnowledge,
      title,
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
      onOpenSearch={setSearchTrigger}
      onRename={(entry, trigger) => setRenaming({ entry, trigger })}
      onConversationsDeleted={(ids) => {
        if (conversationId && ids.includes(conversationId)) newConversation(true);
      }}
      onNew={() => newConversation()}
      {...(inSheet ? { onClose: () => setHistoryOpen(false) } : {})}
    />
  );

  const column = (
    <ChatColumn
      agentCtx={agentCtx}
      agent={agent}
      prewarmAgentId={historyAgentId}
      title={title}
      conversationId={conversationId}
      lastRunId={lastRunId}
      hasItems={hasItems}
      dataDomainRestricted={dataDomainRestricted}
      exportingMarkdown={exportingMarkdown}
      deleting={deleteMut.isPending}
      showAgentPicker={desktop ? historyCollapsed : !historyOpen}
      historyVisible={desktop ? !historyCollapsed : historyOpen}
      onToggleHistory={() => {
        if (desktop) {
          if (historyCollapsed) historyPanels.resize('history', savedHistorySize);
          else historyPanels.collapse('history');
          setHistoryCollapsed(!historyCollapsed);
        } else setHistoryOpen(!historyOpen);
      }}
      onOpenSearch={setSearchTrigger}
      onOpenSecrets={setSecretsTrigger}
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
      onCopyMarkdown={() => void exportMarkdown('copy')}
      onExportMarkdown={() => void exportMarkdown('download')}
      onDelete={(trigger) => conversationId && setDeleteTarget({ id: conversationId, title, trigger })}
      threadLoading={conversationId !== null && !running && !hasItems && !hydrated}
      detailError={detail.isError ? detail.error : null}
      onRetryDetail={handleRetryDetail}
      hasOlder={Boolean(stream.historyPrefix?.conversationId === conversationId && detail.hasNextPage)}
      loadingOlder={detail.isFetchingNextPage}
      onLoadOlder={handleLoadOlder}
      olderDisabled={detail.isFetching || running}
      running={running}
      streaming={running && phase.kind !== 'detached'}
      chatFeatures={chatFeatures}
      welcomeNode={welcomeNode}
      phase={phase}
      reconcileRun={stream.reconcileRun}
      agentsQuery={agentsQuery}
      runApprovals={runApprovals}
      runQuestions={runQuestions}
      canShowWelcome={canShowWelcome}
      agentUnavailable={agentUnavailable}
      onPickSuggestion={(prompt) => (setInput(prompt), composerRef.current?.focus())}
      onResetAgentConversation={() => (resetWorkspace(null), void navigate({ to: '/chat', search: {}, replace: true }))}
      composerEnabled={composerEnabled}
      send={stream.send}
      onSteer={handleSteer}
      steering={stream.steering}
      composerRef={composerRef}
      showWelcome={showWelcome}
      historyReady={conversationId === null || (agentId !== null && hydrated)}
      cancelling={cancelMut.isPending}
      onCancel={handleCancel}
    />
  );

  return (
    <div className="flex h-full min-h-0 min-w-0">
      <ChatWorkspaceLayout
        desktop={desktop}
        wide={wide}
        historyOpen={historyOpen}
        setHistoryOpen={setHistoryOpen}
        historyCollapsed={historyCollapsed}
        savedHistorySize={savedHistorySize}
        historyPanels={historyPanels}
        onHistoryLayoutCommit={(size) => {
          writeStorage(HISTORY_WIDTH_KEY, String(size));
          setSavedHistorySize(`${size}%`);
        }}
        onHistoryCollapsedChange={setHistoryCollapsed}
        workspaceOpen={workspaceOpen}
        setWorkspaceOpen={setWorkspaceOpen}
        workspaceToggleRef={workspaceToggleRef}
        composerRef={composerRef}
        conversationId={conversationId}
        dataDomainRestricted={dataDomainRestricted}
        output={output}
        onSelectOutput={onSelectOutput}
        renderHistory={renderHistory}
        column={column}
      />
      <ChatDialogs
        searchTrigger={searchTrigger}
        onCloseSearch={() => setSearchTrigger(null)}
        onSelectSearchItem={(item) => {
          setSearchTrigger(null);
          setHistoryOpen(false);
          void navigate({ to: '/chat', search: { agent: item.agentId, conversation: item.id } });
        }}
        secretsTrigger={secretsTrigger}
        conversationId={conversationId}
        canManageSecrets={canUpdateConversation}
        onCloseSecrets={() => setSecretsTrigger(null)}
        editResendTarget={editResendTarget}
        rewindPending={rewindMut.isPending}
        onCloseEditResend={() => setEditResendTarget(null)}
        onSubmitEditResend={(messageId, nextText) => runRewind(messageId, nextText)}
        rewindTarget={rewindTarget}
        onCloseRewind={() => setRewindTarget(null)}
        onConfirmRewind={(messageId) => runRewind(messageId)}
        renaming={renaming}
        renamePending={renameMut.isPending}
        onCloseRename={() => setRenaming(null)}
        onSubmitRename={async (id, nextTitle) => {
          await renameMut.mutateAsync({ id, title: nextTitle });
        }}
        deleteTarget={deleteTarget}
        onCloseDelete={() => setDeleteTarget(null)}
        onConfirmDelete={async (id) => {
          pendingDeleteRedirectRef.current = id === conversationId;
          await deleteMut.mutateAsync(id);
          toastSuccess('会话已删除');
        }}
        deletePending={deleteMut.isPending}
        deleteBlocker={deleteBlocker}
        evalTarget={evalTarget}
        onCloseEval={() => setEvalTarget(null)}
        onCreatedEvalCase={(created) =>
          toast.success(`已加入评估用例「${created.name}」`, {
            duration: 6000,
            action: {
              label: '查看评估',
              onAction: () => void navigate({ to: '/eval', search: { agent: created.agentId } }),
            },
          })
        }
        saveKbTarget={saveKbTarget}
        onCloseSaveKb={() => setSaveKbTarget(null)}
        fallbackFocus={() => composerRef.current}
      />
    </div>
  );
}
