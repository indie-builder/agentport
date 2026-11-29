import type { AgentSummary, ConversationSearchItem } from '@agentport/shared';
import {
  Resizable,
  type ResizableController,
  ResizableHandle,
  ResizablePanel,
  type ResizableSize,
} from '@ui-sdk/react/resizable';
import { motion, useReducedMotion } from 'motion/react';
import type { ReactNode, RefObject } from 'react';
import {
  ConversationOutputs,
  type OutputSelection,
} from '../../components/chat/conversation-outputs.js';
import { ConversationSearch } from '../../components/chat/conversation-search.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { Sheet, SheetContent, SheetTitle } from '../../components/ui/sheet.js';
import { useChatStore } from '../../lib/chat-store.js';
import { writeStorage } from '../../lib/storage.js';
import { HistoryHeader } from './history-header.js';
import { RenameDialog } from './rename-dialog.js';
import type { useChatActions } from './use-chat-actions.js';

export const HISTORY_WIDTH_KEY = 'agentport:chat-history-width';
const WORKSPACE = {
  duration: 0.16,
  ease: [0.22, 1, 0.36, 1] as [number, number, number, number],
};

export interface ChatAgentPickerProps {
  agent: AgentSummary | null;
  agentId: string;
  agentOptions: Array<{ value: string; label: string; agent?: AgentSummary }>;
  agentsTruncated: boolean;
  onSwitchAgent: (id: string | null) => void;
}

export function ChatDesktopShell({
  wide,
  historyPanels,
  historyCollapsed,
  setHistoryCollapsed,
  lastHistorySize,
  workspaceOpen,
  conversationId,
  output,
  onSelectOutput,
  onNewConversation,
  agentPicker,
  historyPanel,
  column,
  onOutputFeedback,
}: {
  wide: boolean;
  historyPanels: ResizableController;
  historyCollapsed: boolean;
  setHistoryCollapsed: (collapsed: boolean) => void;
  lastHistorySize: RefObject<ResizableSize>;
  workspaceOpen: boolean;
  conversationId: string | null;
  output: OutputSelection | null;
  onSelectOutput: (selection: OutputSelection) => void;
  onNewConversation: () => void;
  agentPicker: ChatAgentPickerProps;
  historyPanel: ReactNode;
  column: ReactNode;
  onOutputFeedback: (
    ref: NonNullable<ReturnType<typeof useChatStore.getState>['outputRef']>,
  ) => void;
}) {
  const reduce = useReducedMotion();
  return (
    <div className="flex min-h-0 w-full">
      <Resizable
        orientation="horizontal"
        controller={historyPanels}
        className="min-h-0 w-full"
        onLayoutCommit={(next, details) => {
          if (details.reason !== 'drag' && details.reason !== 'step-key') return;
          const width = next[0];
          if (width !== undefined && width > 0) writeStorage(HISTORY_WIDTH_KEY, String(width));
        }}
        onLayoutChange={(next) => {
          const width = next[0];
          if (width !== undefined && width > 0) lastHistorySize.current = `${width}%`;
          setHistoryCollapsed(width === 0);
        }}
      >
        <ResizablePanel
          id="history"
          defaultSize={historyCollapsed ? 0 : lastHistorySize.current}
          minSize="200px"
          maxSize="360px"
          collapsible
        >
          {historyCollapsed ? null : (
            <aside
              id="chat-history"
              className="flex h-full min-w-0 flex-col gap-3 overflow-hidden bg-surface"
              aria-label="会话历史"
            >
              <HistoryHeader onNew={onNewConversation} {...agentPicker} />
              {historyPanel}
            </aside>
          )}
        </ResizablePanel>
        <ResizableHandle
          disabled={historyCollapsed}
          className={historyCollapsed ? 'hidden' : 'w-px border-r'}
          aria-label="调整会话列表宽度"
        />
        <ResizablePanel id="chat" minSize={wide && workspaceOpen ? '800px' : '400px'}>
          <div className="flex h-full min-h-0">
            <div className="relative min-w-0 flex-1">{column}</div>
            {wide ? (
              <motion.div
                initial={false}
                animate={{ width: workspaceOpen ? 400 : 0 }}
                transition={reduce ? { duration: 0 } : WORKSPACE}
                inert={!workspaceOpen}
                aria-hidden={!workspaceOpen}
                className="h-full shrink-0 overflow-hidden"
              >
                <ConversationOutputs
                  inline
                  conversationId={conversationId}
                  selection={output}
                  onSelect={onSelectOutput}
                  onFeedback={onOutputFeedback}
                />
              </motion.div>
            ) : null}
          </div>
        </ResizablePanel>
      </Resizable>
    </div>
  );
}

export function ChatOverlays({
  desktop,
  wide,
  workspaceOpen,
  setWorkspaceOpen,
  workspaceToggleRef,
  workspaceFeedbackRef,
  composerRef,
  conversationId,
  output,
  onSelectOutput,
  onNewConversation,
  agentPicker,
  historyPanel,
  search,
  onCloseSearch,
  onSelectSearchResult,
  actions,
}: {
  desktop: boolean;
  wide: boolean;
  workspaceOpen: boolean;
  setWorkspaceOpen: (open: boolean) => void;
  workspaceToggleRef: RefObject<HTMLButtonElement | null>;
  workspaceFeedbackRef: RefObject<boolean>;
  composerRef: RefObject<HTMLTextAreaElement | null>;
  conversationId: string | null;
  output: OutputSelection | null;
  onSelectOutput: (selection: OutputSelection) => void;
  onNewConversation: () => void;
  agentPicker: ChatAgentPickerProps;
  historyPanel: ReactNode;
  search: { trigger: HTMLElement; inSheet: boolean } | null;
  onCloseSearch: () => void;
  onSelectSearchResult: (item: ConversationSearchItem) => void;
  actions: ReturnType<typeof useChatActions>;
}) {
  const historyOpen = useChatStore((state) => state.historyOpen);
  const setHistoryOpen = useChatStore((state) => state.setHistoryOpen);
  const setOutputRef = useChatStore((state) => state.setOutputRef);
  const { renaming, deleteTarget, deleteBlocker, deletePending } = actions;

  const searchDialog = search ? (
    <ConversationSearch
      open
      onOpenChange={(open) => {
        if (!open) onCloseSearch();
      }}
      finalFocus={() => (search.trigger.isConnected ? search.trigger : null)}
      onSelect={(item) => {
        onCloseSearch();
        setHistoryOpen(false);
        onSelectSearchResult(item);
      }}
    />
  ) : null;

  const renameDialog = renaming ? (
    <RenameDialog
      title={renaming.draft}
      dirty={actions.renameDirty}
      pending={actions.renamePending}
      blocker={actions.renameBlocker}
      onTitleChange={(draft) => actions.setRenaming((prev) => (prev ? { ...prev, draft } : null))}
      onClose={() => actions.setRenaming(null)}
      onRename={(nextTitle) => actions.renameConversation(renaming.entry.id, nextTitle)}
      finalFocus={() => (renaming.trigger.isConnected ? renaming.trigger : null)}
    />
  ) : null;

  return (
    <>
      <Sheet side="left" open={historyOpen && !desktop} onOpenChange={setHistoryOpen}>
        <SheetContent
          showCloseButton={false}
          aria-describedby={undefined}
          className="w-73.5! max-w-full! gap-5 p-0"
        >
          <SheetTitle className="sr-only">会话历史</SheetTitle>
          <HistoryHeader
            onNew={onNewConversation}
            onClose={() => setHistoryOpen(false)}
            {...agentPicker}
          />
          {historyPanel}
          {desktop ? null : renameDialog}
          {search?.inSheet ? searchDialog : null}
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
          finalFocus={() =>
            workspaceFeedbackRef.current ? composerRef.current : workspaceToggleRef.current
          }
          className="w-100! max-w-full! gap-0 p-0"
        >
          <SheetTitle className="sr-only">会话成果</SheetTitle>
          <ConversationOutputs
            conversationId={conversationId}
            selection={output}
            onSelect={onSelectOutput}
            onFeedback={(ref) => {
              setOutputRef(ref);
              workspaceFeedbackRef.current = true;
              setWorkspaceOpen(false);
            }}
          />
        </SheetContent>
      </Sheet>

      {desktop || !historyOpen ? renameDialog : null}
      {search && !search.inSheet ? searchDialog : null}

      {deleteTarget ? (
        <ConfirmDialog
          open
          onClose={() => actions.setDeleteTarget(null)}
          title="删除会话？"
          description={`「${deleteTarget.title}」及其消息、运行记录会被永久删除，无法恢复。`}
          confirmLabel="删除会话"
          onConfirm={() => actions.deleteConversation(deleteTarget.id)}
          finalFocus={() =>
            deleteTarget.trigger.isConnected && !deleteTarget.trigger.matches(':disabled')
              ? deleteTarget.trigger
              : composerRef.current
          }
        />
      ) : null}

      <ConfirmDialog
        open={deleteBlocker.status === 'blocked'}
        onClose={() => deleteBlocker.reset?.()}
        title="会话正在删除"
        description="正在删除会话，请等待请求完成。"
        confirmLabel="放弃并离开"
        confirmDisabled={deletePending}
        onConfirm={async () => deleteBlocker.proceed()}
      />
    </>
  );
}
