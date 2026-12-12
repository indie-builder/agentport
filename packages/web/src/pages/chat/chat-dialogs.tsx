import { conversationRenameSchema, type ConversationSearchItem } from '@agentport/shared';

import { ConversationSearch } from '../../components/chat/conversation-search.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { FormDialog, FormField } from '../../components/form-dialog.js';
import type { useFormBlocker } from '../../lib/form.js';
import type { HistoryEntry } from './chat-panels.js';

export function ChatDialogs(p: {
  searchTrigger: HTMLElement | null;
  onCloseSearch: () => void;
  onSelectSearchItem: (item: ConversationSearchItem) => void;
  renaming: { entry: HistoryEntry; trigger: HTMLElement } | null;
  renamePending: boolean;
  onCloseRename: () => void;
  onSubmitRename: (id: string, title: string) => Promise<void>;
  deleteTarget: { id: string; title: string; trigger: HTMLElement } | null;
  onCloseDelete: () => void;
  onConfirmDelete: (id: string) => Promise<void>;
  deletePending: boolean;
  deleteBlocker: ReturnType<typeof useFormBlocker>;
  fallbackFocus: () => HTMLElement | null;
}) {
  return (
    <>
      {p.searchTrigger && (
        <ConversationSearch
          open
          onOpenChange={(open) => !open && p.onCloseSearch()}
          finalFocus={() => (p.searchTrigger?.isConnected ? p.searchTrigger : p.fallbackFocus())}
          onSelect={p.onSelectSearchItem}
        />
      )}
      {p.renaming && (
        <FormDialog
          onClose={p.onCloseRename}
          title="重命名会话"
          schema={conversationRenameSchema}
          defaultValues={{ title: p.renaming.entry.title }}
          draft="这次修改的标题会丢失。"
          pending={p.renamePending}
          finalFocus={() => (p.renaming?.trigger.isConnected ? p.renaming.trigger : p.fallbackFocus())}
          onSubmit={async ({ title: nextTitle }) => {
            if (p.renaming) await p.onSubmitRename(p.renaming.entry.id, nextTitle);
          }}
        >
          {(form, { pending }) => (
            <FormField control={form.control} name="title" label="标题" required disabled={pending} />
          )}
        </FormDialog>
      )}
      {p.deleteTarget && (
        <ConfirmDialog
          open
          onClose={p.onCloseDelete}
          title="删除会话？"
          description={`「${p.deleteTarget.title}」及其消息、运行记录会被永久删除，无法恢复。`}
          confirmLabel="删除会话"
          onConfirm={() => (p.deleteTarget ? p.onConfirmDelete(p.deleteTarget.id) : Promise.resolve())}
          finalFocus={() =>
            p.deleteTarget?.trigger.isConnected && !p.deleteTarget.trigger.matches(':disabled')
              ? p.deleteTarget.trigger
              : p.fallbackFocus()
          }
        />
      )}
      <ConfirmDialog
        open={p.deleteBlocker.status === 'blocked'}
        onClose={() => p.deleteBlocker.reset?.()}
        title="会话正在删除"
        description="正在删除会话，请等待请求完成。"
        confirmLabel="放弃并离开"
        confirmDisabled={p.deletePending}
        onConfirm={async () => p.deleteBlocker.proceed()}
      />
    </>
  );
}
