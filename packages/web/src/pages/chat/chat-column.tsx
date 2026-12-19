import { type AgentSummary } from '@agentport/shared';
import { Link } from '@tanstack/react-router';
import type * as RS from '@ui-sdk/react/resizable';
import { Bot } from 'lucide-react';
import { type ComponentProps, memo, type ReactNode, type RefObject } from 'react';
import { useShallow } from 'zustand/react/shallow';

import { Composer } from '../../components/chat/chat-thread/composer.js';
import { type ChatPaneFeatures, MessagePane } from '../../components/chat/chat-thread/message-pane.js';
import { RunFooter, RunReconciliation, runStatusText } from '../../components/chat/chat-thread/parts.js';
import { Page, PageHeader, PageNote } from '../../components/page.js';
import { EmptyState, ErrorState } from '../../components/states.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import { api, type ApprovalRequest } from '../../lib/api.js';
import { type ChatPhase, isActivePhase, useChatStore } from '../../lib/chat-store.js';
import type * as Q from '../../lib/queries.js';
import { readStorage } from '../../lib/storage.js';
import type { useChatStream } from '../../lib/use-chat-stream.js';
import { ChatFollowUpChips } from './chat-follow-ups.js';
import { type AgentSelectCtx, ChatTopBar, saveOpenUiBlockState } from './chat-panels.js';
import { welcomeSuggestionsFor } from './welcome-state.js';

export const EMPTY_AGENTS: AgentSummary[] = [];
export const EMPTY_APPROVAL_ITEMS: ApprovalRequest[] = [];
export const EMPTY_QUESTIONS = new Map<string, never>();
export const GENERAL_AGENT = '__general__';
export const HISTORY_WIDTH_KEY = 'agentport:chat-history-width';
export const OPEN_UI_HANDLERS = {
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

export const storedHistorySize = (): RS.ResizableSize => {
  const n = Number(readStorage(HISTORY_WIDTH_KEY));
  return Number.isFinite(n) && n > 0 && n <= 100 ? `${n}%` : '240px';
};

export const ChatShell = ({ children }: { children: ReactNode }) => (
  <Page className="mx-auto h-full min-h-0 w-full max-w-220 overflow-y-auto p-6">
    <PageHeader title="对话" className="sr-only" />
    {children}
  </Page>
);

export const MissingAgentState = ({ onStartNew }: { onStartNew: () => void }) => (
  <ChatShell>
    <EmptyState
      variant="permission"
      scale="page"
      icon={<Bot className="size-5" aria-hidden="true" />}
      title="找不到这位专家"
      description="链接中的专家可能已删除或不属于当前工作区。"
      action={<Button onClick={onStartNew}>开始新对话</Button>}
      secondaryAction={
        <Link to="/agents" className={buttonVariants({ variant: 'outline' })}>
          去找专家
        </Link>
      }
    />
  </ChatShell>
);

const ChatThread = memo(function ChatThread(p: Omit<ComponentProps<typeof MessagePane>, 'items'>) {
  return <MessagePane {...p} items={useChatStore((s) => s.items)} />;
});

const ChatRunStatus = () => (
  <div aria-live="polite" role="status" className="sr-only">
    {useChatStore((s) => (s.phase.kind !== 'idle' ? runStatusText(s.phase, s.activeToolName) : ''))}
  </div>
);

export function ChatRunFooter({ onRetry }: { onRetry: () => void }) {
  const { phase, statusText } = useChatStore(
    useShallow((s) => ({
      phase: s.phase,
      statusText: s.phase.kind !== 'idle' ? runStatusText(s.phase, s.activeToolName) : '',
    })),
  );
  return phase.kind === 'idle' ? null : <RunFooter phase={phase} statusText={statusText} onRetry={onRetry} />;
}

export function ChatColumn(p: {
  agentCtx: AgentSelectCtx;
  agent: AgentSummary | null;
  prewarmAgentId: string | null;
  title: string;
  conversationId: string | null;
  lastRunId: string | null;
  hasItems: boolean;
  dataDomainRestricted: boolean;
  exportingMarkdown: boolean;
  deleting: boolean;
  showAgentPicker: boolean;
  historyVisible: boolean;
  onToggleHistory: () => void;
  onOpenSearch: (trigger: HTMLElement) => void;
  onOpenSecrets: (trigger: HTMLElement) => void;
  workspaceOpen: boolean;
  onToggleWorkspace: () => void;
  workspaceToggleRef: RefObject<HTMLButtonElement | null>;
  onRename: (trigger: HTMLElement) => void;
  onFork: () => void;
  onCopyMarkdown: () => void;
  onExportMarkdown: () => void;
  onDelete: (trigger: HTMLElement) => void;
  threadLoading: boolean;
  detailError: unknown;
  onRetryDetail: () => void;
  hasOlder: boolean;
  loadingOlder: boolean;
  onLoadOlder: () => void;
  olderDisabled: boolean;
  running: boolean;
  streaming: boolean;
  chatFeatures: ChatPaneFeatures;
  welcomeNode: ReactNode;
  phase: ChatPhase;
  reconcileRun: ReturnType<typeof useChatStream>['reconcileRun'];
  agentsQuery: ReturnType<typeof Q.useAgents>;
  runApprovals: ReturnType<typeof Q.useRunApprovals>;
  runQuestions: ReturnType<typeof Q.useRunQuestions>;
  canShowWelcome: boolean;
  agentUnavailable: boolean;
  onPickSuggestion: (prompt: string) => void;
  onResetAgentConversation: () => void;
  composerEnabled: boolean;
  send: ReturnType<typeof useChatStream>['send'];
  onSteer: () => void;
  steering: boolean;
  composerRef: RefObject<HTMLTextAreaElement | null>;
  showWelcome: boolean;
  historyReady: boolean;
  cancelling: boolean;
  onCancel: () => void;
}) {
  return (
    <Page className="h-full min-h-0 flex-1 gap-0 overflow-hidden bg-surface">
      <div className="flex min-h-0 flex-1 flex-col">
        <ChatTopBar
          agentCtx={p.agentCtx}
          title={p.title}
          conversationId={p.conversationId}
          dataDomainRestricted={p.dataDomainRestricted}
          exportingMarkdown={p.exportingMarkdown}
          deleting={p.deleting}
          showAgentPicker={p.showAgentPicker}
          historyVisible={p.historyVisible}
          onToggleHistory={p.onToggleHistory}
          onOpenSearch={p.onOpenSearch}
          onOpenSecrets={p.onOpenSecrets}
          workspaceOpen={p.workspaceOpen}
          onToggleWorkspace={p.onToggleWorkspace}
          workspaceToggleRef={p.workspaceToggleRef}
          onRename={p.onRename}
          onFork={p.onFork}
          onCopyMarkdown={p.onCopyMarkdown}
          onExportMarkdown={p.onExportMarkdown}
          onDelete={p.onDelete}
        />
        <ChatThread
          loading={p.threadLoading}
          error={p.detailError}
          onRetry={p.onRetryDetail}
          hasOlder={p.hasOlder}
          loadingOlder={p.loadingOlder}
          onLoadOlder={p.onLoadOlder}
          olderDisabled={p.olderDisabled}
          running={p.running}
          streaming={p.streaming}
          chat={p.chatFeatures}
          welcome={p.welcomeNode}
        />
        <ChatRunStatus />
        {isActivePhase(p.phase) && <RunReconciliation phase={p.phase} reconcileRun={p.reconcileRun} />}
        {p.agentsQuery.isError && (
          <ErrorState
            error={p.agentsQuery.error}
            onRetry={() => void p.agentsQuery.refetch()}
            title="专家列表刷新失败，保留当前会话"
          />
        )}
        {p.runApprovals.isError && (
          <ErrorState error={p.runApprovals.error} onRetry={() => void p.runApprovals.refetch()} />
        )}
        {p.runQuestions.isError && (
          <ErrorState
            title="提问状态没有加载出来"
            error={p.runQuestions.error}
            onRetry={() => void p.runQuestions.refetch()}
          />
        )}
        {p.canShowWelcome && (
          <div className="mx-auto flex w-full max-w-220 shrink-0 flex-wrap gap-2 px-6 pb-2">
            {welcomeSuggestionsFor(p.agent).map(([label, Icon, prompt]) => (
              <Button key={label} variant="outline" size="sm" type="button" onClick={() => p.onPickSuggestion(prompt)}>
                <Icon data-icon="inline-start" /> {label}
              </Button>
            ))}
          </div>
        )}
        {p.agentUnavailable && (
          <div className="mx-auto w-full max-w-220 shrink-0 px-6 pb-1">
            <PageNote
              title="当前专家不可用，无法继续发送消息"
              description="该专家可能已归档、删除或不在可用列表中。"
              action={
                <Button type="button" variant="outline" size="sm" onClick={p.onResetAgentConversation}>
                  开始新对话
                </Button>
              }
            />
          </div>
        )}
        <ChatFollowUpChips
          conversationId={p.conversationId}
          lastRunId={p.lastRunId}
          enabled={!p.running && !p.showWelcome && p.hasItems && p.composerEnabled && !p.agentUnavailable}
          onSelect={(question) => void p.send(question)}
        />
        <Composer
          agent={p.agent}
          prewarmAgentId={p.prewarmAgentId}
          enablePreupload
          enableContextMentions
          enableVoiceDictation
          enableRuntimeControls
          enabled={p.composerEnabled}
          {...(p.agentUnavailable ? { placeholder: '所属专家不可用，无法继续发送' } : {})}
          send={p.send}
          allowQueue
          onSteer={p.onSteer}
          steering={p.steering}
          textareaRef={p.composerRef}
          welcome={p.showWelcome}
          historyReady={p.historyReady}
          cancelling={p.cancelling}
          onCancel={p.onCancel}
        />
      </div>
    </Page>
  );
}
