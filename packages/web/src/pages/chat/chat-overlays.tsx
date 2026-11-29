import {
  type AgentSummary,
  type ConversationSearchItem,
  conversationRenameSchema,
} from '@agentport/shared';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { createMenuController } from '@ui-sdk/react/menu';
import {
  Resizable,
  type ResizableController,
  ResizableHandle,
  ResizablePanel,
  type ResizableSize,
} from '@ui-sdk/react/resizable';
import {
  EllipsisVertical,
  GitBranch,
  LoaderCircle,
  MessageSquare,
  Pencil,
  Plus,
  Search,
  X,
} from 'lucide-react';
import { motion, useReducedMotion } from 'motion/react';
import {
  type ComponentProps,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { AgentPicker } from '../../components/agent/agent-picker.js';
import {
  ConversationOutputs,
  type OutputSelection,
} from '../../components/chat/conversation-outputs.js';
import { ConversationSearch } from '../../components/chat/conversation-search.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import type { DialogShell } from '../../components/dialog-shell.js';
import { FormDialog, FormField } from '../../components/form-fields.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { Button } from '../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { Input } from '../../components/ui/input.js';
import { Sheet, SheetContent, SheetTitle } from '../../components/ui/sheet.js';
import type { ApprovalRequest } from '../../lib/api.js';
import { useChatStore } from '../../lib/chat-store.js';
import { cn } from '../../lib/cn.js';
import { fieldErrors, useFormBlocker } from '../../lib/form.js';
import { formatRelative } from '../../lib/format.js';
import {
  useApproveRun,
  useBranchConversation,
  useCancelRun,
  useDeleteConversation,
  useDenyRun,
  useRenameConversation,
} from '../../lib/queries.js';
import { writeStorage } from '../../lib/storage.js';
import { toastError, toastSuccess } from '../../lib/toast.js';

export const HISTORY_WIDTH_KEY = 'agentport:chat-history-width';
const WORKSPACE_ANIM = {
  duration: 0.16,
  ease: [0.22, 1, 0.36, 1] as [number, number, number, number],
};

export interface HistoryEntry {
  id: string;
  title: string;
  updatedAt: string;
}

export interface ChatAgentPickerProps {
  agent: AgentSummary | null;
  agentId: string;
  agentOptions: Array<{ value: string; label: string; agent?: AgentSummary }>;
  agentsTruncated: boolean;
  onSwitchAgent: (id: string | null) => void;
}

function HistoryHeader({
  onNew,
  onClose,
  agent,
  agentId,
  agentOptions,
  agentsTruncated,
  onSwitchAgent,
}: {
  onNew: () => void;
  onClose?: () => void;
  agent?: AgentSummary | null;
  agentId?: string | null;
  agentOptions?: Array<{ value: string; label: string; agent?: AgentSummary }>;
  agentsTruncated?: boolean;
  onSwitchAgent?: (id: string | null) => void;
}) {
  return (
    <div className="flex h-14 shrink-0 items-center gap-1 px-3 [&>:last-child[data-variant=ghost][data-size=icon]]:-mr-2">
      {agentOptions && onSwitchAgent ? (
        <div className="min-w-0 flex-1">
          <AgentPicker
            agent={agent?.isDefault ? null : (agent ?? null)}
            agentId={agentId ?? null}
            agentOptions={agentOptions}
            truncated={agentsTruncated}
            onSwitchAgent={onSwitchAgent}
            placeholder="通用助手"
            triggerAriaLabel={agent && !agent.isDefault ? `切换专家：${agent.name}` : '召唤专家'}
            disabled={agentOptions.length === 0}
          />
        </div>
      ) : (
        <div className="flex-1" />
      )}
      <Button
        variant="ghost"
        size="icon"
        aria-label="新建会话"
        title="新建会话"
        onClick={() => onNew()}
      >
        <Plus />
      </Button>
      {onClose ? (
        <Button variant="ghost" size="icon" aria-label="关闭会话列表" onClick={onClose}>
          <X className="size-3" />
        </Button>
      ) : null}
    </div>
  );
}

export function HistoryPanel({
  history,
  pending,
  error,
  onRetry,
  conversationId,
  branching,
  onOpen,
  onBranch,
  onOpenSearch,
  onRename,
  hasNextPage,
  loadingMore,
  onLoadMore,
}: {
  history: HistoryEntry[];
  pending: boolean;
  error: unknown;
  onRetry: () => void;
  conversationId: string | null;
  branching: string | null;
  onOpen: (id: string) => void;
  onBranch: (id: string) => void;
  onOpenSearch: (trigger: HTMLElement) => void;
  onRename: (conversation: HistoryEntry, trigger: HTMLElement) => void;
  hasNextPage: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
}) {
  const menuTriggerRef = useRef<HTMLElement | null>(null);
  const [menu] = useState(() => createMenuController<HistoryEntry>());
  const captureTrigger = (e: { currentTarget: HTMLElement }) => {
    menuTriggerRef.current = e.currentTarget;
  };

  return (
    <>
      <div className="shrink-0 px-3">
        <Button
          variant="outline"
          onClick={(e) => onOpenSearch(e.currentTarget)}
          className="w-full justify-start"
        >
          <span className="flex min-w-0 flex-1 items-center gap-2 font-normal text-muted-foreground group-hover/button:text-foreground">
            <Search aria-hidden="true" className="size-4" />
            <span className="min-w-0 flex-1 truncate text-left text-sm">搜索全部会话</span>
          </span>
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        <ListStateBoundary
          isLoading={pending}
          error={error}
          onRetry={onRetry}
          loadingRows={4}
          isEmpty={history.length === 0}
          empty={{
            scale: 'panel',
            icon: <MessageSquare className="size-5" aria-hidden="true" />,
            title: '还没有历史对话',
            description: '发出第一条消息后，会话会自动保存在这里。',
          }}
        >
          <ul className="flex flex-col gap-0.5">
            {history.map((conversation) => (
              <li key={conversation.id} className="group relative">
                <ButtonPrimitive
                  type="button"
                  aria-current={conversation.id === conversationId ? 'true' : undefined}
                  onClick={() => onOpen(conversation.id)}
                  className={cn(
                    'flex w-full min-w-0 flex-col items-start gap-0 rounded-item px-2.5 py-2 pr-8 text-left text-sm font-normal whitespace-normal outline-none transition-colors duration-150 ease-out-soft focus-visible:ring-2 focus-visible:ring-ring',
                    conversation.id === conversationId
                      ? 'bg-selected text-selected-foreground hover:bg-selected hover:text-selected-foreground'
                      : 'text-muted-foreground hover:bg-hover hover:text-foreground',
                  )}
                >
                  <span className="block w-full truncate text-sm">{conversation.title}</span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">
                    {formatRelative(conversation.updatedAt)}
                  </span>
                </ButtonPrimitive>
                <span className="absolute right-1 top-2.5 inline-flex [@media(hover:hover)_and_(pointer:fine)]:opacity-0 [@media(hover:hover)_and_(pointer:fine)]:transition-opacity [@media(hover:hover)_and_(pointer:fine)]:duration-150 ease-out-soft has-focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100 has-data-open:opacity-100">
                  <DropdownMenuTrigger
                    controller={menu}
                    payload={conversation}
                    render={
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`操作「${conversation.title}」`}
                        disabled={branching !== null}
                        onFocus={captureTrigger}
                        onPointerDown={captureTrigger}
                        onClick={captureTrigger}
                      >
                        {branching === conversation.id ? (
                          <LoaderCircle className="size-3.5 animate-spin" />
                        ) : (
                          <EllipsisVertical className="size-3.5" />
                        )}
                      </Button>
                    }
                  />
                </span>
              </li>
            ))}
          </ul>
          {hasNextPage ? (
            <div className="flex justify-center px-2 pt-2">
              <Button
                variant="outline"
                size="sm"
                disabled={loadingMore}
                aria-busy={loadingMore}
                onClick={onLoadMore}
              >
                {loadingMore ? '加载中…' : '加载更多'}
              </Button>
            </div>
          ) : null}
        </ListStateBoundary>
      </div>
      <DropdownMenu controller={menu}>
        <DropdownMenuContent align="end" sideOffset={4} className="w-40">
          {(state) => {
            const conversation = state.payload as HistoryEntry | undefined;
            if (!conversation) return null;
            return (
              <DropdownMenuGroup>
                <DropdownMenuItem
                  onSelect={() =>
                    menuTriggerRef.current && onRename(conversation, menuTriggerRef.current)
                  }
                >
                  <Pencil /> 重命名
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={branching !== null}
                  onSelect={() => onBranch(conversation.id)}
                >
                  {branching === conversation.id ? (
                    <LoaderCircle className="animate-spin" />
                  ) : (
                    <GitBranch />
                  )}
                  分支
                </DropdownMenuItem>
              </DropdownMenuGroup>
            );
          }}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}

export function useChatActions({
  conversationId,
  runId,
  lastRunId,
  captureRequest,
  onOpenConversation,
  onNewConversation,
}: {
  conversationId: string | null;
  runId: string | null;
  lastRunId: string | null;
  captureRequest: () => () => boolean;
  onOpenConversation: (id: string) => void;
  onNewConversation: (carryDraft?: boolean) => void;
}) {
  const approvalInFlight = useRef(false);
  const [renaming, setRenaming] = useState<{
    entry: HistoryEntry;
    trigger: HTMLElement;
    draft: string;
  } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{
    id: string;
    title: string;
    trigger: HTMLElement;
  } | null>(null);
  const [deletedConversation, setDeletedConversation] = useState<string | null>(null);

  const cancelMutation = useCancelRun();
  const approveMutation = useApproveRun();
  const denyMutation = useDenyRun();
  const branchMutation = useBranchConversation();
  const renameMutation = useRenameConversation();
  const deleteMutation = useDeleteConversation();

  const renameDirty = renaming ? renaming.draft.trim() !== renaming.entry.title : false;
  const deleteBlocker = useFormBlocker(false, deleteMutation.isPending);
  useEffect(() => {
    if (!deletedConversation || deleteMutation.isPending) return;
    setDeletedConversation(null);
    if (deleteBlocker.status === 'blocked') deleteBlocker.reset?.();
    onNewConversation(true);
  }, [deletedConversation, deleteMutation.isPending, deleteBlocker, onNewConversation]);

  const decideApproval = useCallback(
    (kind: 'approve' | 'deny', item: ApprovalRequest) => {
      const activeRunId = runId || lastRunId;
      if (!activeRunId || approvalInFlight.current) return;
      approvalInFlight.current = true;
      (kind === 'approve' ? approveMutation : denyMutation).mutate(
        { runId: activeRunId, approvalId: item.id },
        {
          onSettled: () => {
            approvalInFlight.current = false;
          },
          onSuccess: (data) =>
            toastSuccess(
              kind === 'approve'
                ? data.waiting
                  ? `已批准 ${item.toolName}；仍在等待的调用可继续，无需重发消息`
                  : '已批准工具。'
                : data.waiting
                  ? `已拒绝 ${item.toolName}；等待中的调用会立即收到拒绝`
                  : '已拒绝工具；本次调用不会执行。',
            ),
          onError: toastError,
        },
      );
    },
    [runId, lastRunId, approveMutation, denyMutation],
  );

  return {
    renaming,
    setRenaming,
    renameDirty,
    renamePending: renameMutation.isPending,
    renameConversation: (id: string, title: string) =>
      renameMutation.mutateAsync({ id, title }, { onError: toastError }),
    deleteTarget,
    setDeleteTarget,
    deletePending: deleteMutation.isPending,
    deleteBlocker,
    deleteConversation: (id: string) =>
      deleteMutation.mutateAsync(id, {
        onSuccess: () => {
          if (id === conversationId) setDeletedConversation(id);
          toastSuccess('会话已删除');
        },
      }),
    branch: (id: string, fromMessageId?: string) => {
      const ownsRequest = captureRequest();
      branchMutation.mutate(
        { id, ...(fromMessageId === undefined ? {} : { fromMessageId }) },
        {
          onSuccess: (conversation) => ownsRequest() && onOpenConversation(conversation.id),
          onError: (error) => ownsRequest() && toastError(error),
        },
      );
    },
    branchPendingId: branchMutation.isPending ? (branchMutation.variables?.id ?? null) : null,
    branchingMessageId: branchMutation.isPending
      ? (branchMutation.variables?.fromMessageId ?? null)
      : null,
    cancel: () => {
      if (runId) cancelMutation.mutate(runId, { onError: toastError });
    },
    cancelling: cancelMutation.isPending,
    approve: (item: ApprovalRequest) => decideApproval('approve', item),
    deny: (item: ApprovalRequest) => decideApproval('deny', item),
    approvingId: approveMutation.isPending ? (approveMutation.variables?.approvalId ?? null) : null,
    denyingId: denyMutation.isPending ? (denyMutation.variables?.approvalId ?? null) : null,
    attachOutputRef: (ref: NonNullable<ReturnType<typeof useChatStore.getState>['outputRef']>) => {
      useChatStore.getState().setOutputRef(ref);
    },
  };
}

function RenameDialog({
  title,
  dirty,
  pending,
  onTitleChange,
  onClose,
  onRename,
  finalFocus,
}: {
  title: string;
  dirty: boolean;
  pending: boolean;
  onTitleChange: (title: string) => void;
  onClose: () => void;
  onRename: (title: string) => Promise<unknown>;
  finalFocus: ComponentProps<typeof DialogShell>['finalFocus'];
}) {
  const parsed = conversationRenameSchema.safeParse({ title });
  const error = parsed.success
    ? null
    : (fieldErrors(parsed.error.issues).title ?? '请检查标题后重试');
  return (
    <FormDialog
      title="重命名会话"
      size="sm"
      isDirty={dirty}
      isSubmitting={pending}
      submitDisabled={!parsed.success || !dirty}
      finalFocus={finalFocus}
      confirmDiscard={{
        title: '放弃未保存的更改？',
        description: '离开后这次修改的标题会丢失。',
        closeDraft: '关闭后这次修改的标题会丢失。',
      }}
      onClose={onClose}
      onSubmit={async () => {
        if (!parsed.success || !dirty || pending) return;
        await onRename(parsed.data.title).then(onClose, () => {});
      }}
    >
      <FormField label="标题" htmlFor="conversation-title" required error={error}>
        <Input
          id="conversation-title"
          value={title}
          disabled={pending}
          aria-required="true"
          aria-invalid={Boolean(error)}
          aria-describedby={error ? 'conversation-title-error' : undefined}
          onChange={(event) => onTitleChange(event.target.value)}
        />
      </FormField>
    </FormDialog>
  );
}

export interface ChatWorkspaceFrameProps {
  wide: boolean;
  workspaceOpen: boolean;
  conversationId: string | null;
  output: OutputSelection | null;
  onSelectOutput: (selection: OutputSelection) => void;
  onNewConversation: () => void;
  agentPicker: ChatAgentPickerProps;
  historyPanel: ReactNode;
}

export function ChatDesktopShell(
  p: ChatWorkspaceFrameProps & {
    historyPanels: ResizableController;
    historyCollapsed: boolean;
    setHistoryCollapsed: (collapsed: boolean) => void;
    lastHistorySize: RefObject<ResizableSize>;
    column: ReactNode;
    onOutputFeedback: (
      ref: NonNullable<ReturnType<typeof useChatStore.getState>['outputRef']>,
    ) => void;
  },
) {
  const reduce = useReducedMotion();
  return (
    <div className="flex min-h-0 w-full">
      <Resizable
        orientation="horizontal"
        controller={p.historyPanels}
        className="min-h-0 w-full"
        onLayoutCommit={(next, details) => {
          if (details.reason !== 'drag' && details.reason !== 'step-key') return;
          const width = next[0];
          if (width !== undefined && width > 0) writeStorage(HISTORY_WIDTH_KEY, String(width));
        }}
        onLayoutChange={(next) => {
          const width = next[0];
          if (width !== undefined && width > 0) p.lastHistorySize.current = `${width}%`;
          p.setHistoryCollapsed(width === 0);
        }}
      >
        <ResizablePanel
          id="history"
          defaultSize={p.historyCollapsed ? 0 : p.lastHistorySize.current}
          minSize="200px"
          maxSize="360px"
          collapsible
        >
          {p.historyCollapsed ? null : (
            <aside
              id="chat-history"
              className="flex h-full min-w-0 flex-col gap-3 overflow-hidden bg-surface"
              aria-label="会话历史"
            >
              <HistoryHeader onNew={p.onNewConversation} {...p.agentPicker} />
              {p.historyPanel}
            </aside>
          )}
        </ResizablePanel>
        <ResizableHandle
          disabled={p.historyCollapsed}
          className={p.historyCollapsed ? 'hidden' : 'w-px border-r'}
          aria-label="调整会话列表宽度"
        />
        <ResizablePanel id="chat" minSize={p.wide && p.workspaceOpen ? '800px' : '400px'}>
          <div className="flex h-full min-h-0">
            <div className="relative min-w-0 flex-1">{p.column}</div>
            {p.wide ? (
              <motion.div
                initial={false}
                animate={{ width: p.workspaceOpen ? 400 : 0 }}
                transition={reduce ? { duration: 0 } : WORKSPACE_ANIM}
                inert={!p.workspaceOpen}
                aria-hidden={!p.workspaceOpen}
                className="h-full shrink-0 overflow-hidden"
              >
                <ConversationOutputs
                  inline
                  conversationId={p.conversationId}
                  selection={p.output}
                  onSelect={p.onSelectOutput}
                  onFeedback={p.onOutputFeedback}
                />
              </motion.div>
            ) : null}
          </div>
        </ResizablePanel>
      </Resizable>
    </div>
  );
}

export function ChatOverlays(
  p: ChatWorkspaceFrameProps & {
    desktop: boolean;
    setWorkspaceOpen: (open: boolean) => void;
    workspaceToggleRef: RefObject<HTMLButtonElement | null>;
    workspaceFeedbackRef: RefObject<boolean>;
    composerRef: RefObject<HTMLTextAreaElement | null>;
    search: { trigger: HTMLElement; inSheet: boolean } | null;
    onCloseSearch: () => void;
    onSelectSearchResult: (item: ConversationSearchItem) => void;
    actions: ReturnType<typeof useChatActions>;
  },
) {
  const historyOpen = useChatStore((s) => s.historyOpen);
  const setHistoryOpen = useChatStore((s) => s.setHistoryOpen);
  const setOutputRef = useChatStore((s) => s.setOutputRef);
  const { actions } = p;
  const { renaming, deleteTarget, deleteBlocker, deletePending } = actions;

  const searchDialog = p.search ? (
    <ConversationSearch
      open
      onOpenChange={(open) => !open && p.onCloseSearch()}
      finalFocus={() => (p.search?.trigger.isConnected ? p.search.trigger : null)}
      onSelect={(item) => {
        p.onCloseSearch();
        setHistoryOpen(false);
        p.onSelectSearchResult(item);
      }}
    />
  ) : null;

  const renameDialog = renaming ? (
    <RenameDialog
      title={renaming.draft}
      dirty={actions.renameDirty}
      pending={actions.renamePending}
      onTitleChange={(draft) => actions.setRenaming((prev) => (prev ? { ...prev, draft } : null))}
      onClose={() => actions.setRenaming(null)}
      onRename={(nextTitle) => actions.renameConversation(renaming.entry.id, nextTitle)}
      finalFocus={() => (renaming.trigger.isConnected ? renaming.trigger : null)}
    />
  ) : null;

  return (
    <>
      <Sheet side="left" open={historyOpen && !p.desktop} onOpenChange={setHistoryOpen}>
        <SheetContent
          showCloseButton={false}
          aria-describedby={undefined}
          className="w-73.5! max-w-full! gap-5 p-0"
        >
          <SheetTitle className="sr-only">会话历史</SheetTitle>
          <HistoryHeader
            onNew={p.onNewConversation}
            onClose={() => setHistoryOpen(false)}
            {...p.agentPicker}
          />
          {p.historyPanel}
          {p.desktop ? null : renameDialog}
          {p.search?.inSheet ? searchDialog : null}
        </SheetContent>
      </Sheet>

      <Sheet
        side="right"
        open={p.workspaceOpen && !p.wide}
        onOpenChange={(open) => {
          p.workspaceFeedbackRef.current = false;
          if (!open) p.workspaceToggleRef.current?.focus();
          p.setWorkspaceOpen(open);
        }}
      >
        <SheetContent
          aria-describedby={undefined}
          finalFocus={() =>
            p.workspaceFeedbackRef.current ? p.composerRef.current : p.workspaceToggleRef.current
          }
          className="w-100! max-w-full! gap-0 p-0"
        >
          <SheetTitle className="sr-only">会话成果</SheetTitle>
          <ConversationOutputs
            conversationId={p.conversationId}
            selection={p.output}
            onSelect={p.onSelectOutput}
            onFeedback={(ref) => {
              setOutputRef(ref);
              p.workspaceFeedbackRef.current = true;
              p.setWorkspaceOpen(false);
            }}
          />
        </SheetContent>
      </Sheet>

      {p.desktop || !historyOpen ? renameDialog : null}
      {p.search && !p.search.inSheet ? searchDialog : null}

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
              : p.composerRef.current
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
