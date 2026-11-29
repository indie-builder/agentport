import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApprovalRequest } from '../../lib/api.js';
import { useChatStore } from '../../lib/chat-store.js';
import { useFormBlocker } from '../../lib/form.js';
import {
  useApproveRun,
  useBranchConversation,
  useCancelRun,
  useDeleteConversation,
  useDenyRun,
  useRenameConversation,
} from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import type { HistoryEntry } from './history-panel.js';
import { useRenameBlocker } from './rename-dialog.js';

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
  const renameBlocker = useRenameBlocker(renameDirty, renameMutation.isPending);
  useEffect(() => {
    if (!renaming && !renameMutation.isPending && renameBlocker.status === 'blocked') {
      renameBlocker.proceed?.();
    }
  }, [renaming, renameMutation.isPending, renameBlocker]);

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
      const mutation = kind === 'approve' ? approveMutation : denyMutation;
      mutation.mutate(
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
          onError: (error) => toastError(error),
        },
      );
    },
    [runId, lastRunId, approveMutation, denyMutation],
  );

  const branch = (id: string, fromMessageId?: string) => {
    const ownsRequest = captureRequest();
    branchMutation.mutate(
      { id, ...(fromMessageId === undefined ? {} : { fromMessageId }) },
      {
        onSuccess: (conversation) => {
          if (ownsRequest()) onOpenConversation(conversation.id);
        },
        onError: (error) => {
          if (ownsRequest()) toastError(error);
        },
      },
    );
  };

  const cancel = () => {
    if (runId) cancelMutation.mutate(runId, { onError: (error) => toastError(error) });
  };

  const deleteConversation = (id: string) =>
    deleteMutation.mutateAsync(id, {
      onSuccess: () => {
        if (id === conversationId) setDeletedConversation(id);
        toastSuccess('会话已删除');
      },
    });

  const renameConversation = (id: string, title: string) =>
    renameMutation.mutateAsync({ id, title }, { onError: (error) => toastError(error) });

  return {
    renaming,
    setRenaming,
    renameDirty,
    renamePending: renameMutation.isPending,
    renameBlocker,
    renameConversation,
    deleteTarget,
    setDeleteTarget,
    deletePending: deleteMutation.isPending,
    deleteBlocker,
    deleteConversation,
    branch,
    branchPendingId: branchMutation.isPending ? (branchMutation.variables?.id ?? null) : null,
    branchingMessageId: branchMutation.isPending
      ? (branchMutation.variables?.fromMessageId ?? null)
      : null,
    cancel,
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
