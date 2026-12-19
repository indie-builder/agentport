import { conversationRenameSchema, type ConversationSearchItem } from '@agentport/shared';
import { Controller, Watch } from 'react-hook-form';
import { z } from 'zod';

import {
  SaveToKnowledgeDialog,
  type SaveToKnowledgeTarget,
} from '../../components/chat/chat-thread/save-to-knowledge-dialog.js';
import { ConversationSearch } from '../../components/chat/conversation-search.js';
import { SessionSecretsDrawer } from '../../components/chat/session-secrets-drawer.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { toOpts } from '../../components/filter-select.js';
import { FormDialog, FormField, SelectField, TextareaField } from '../../components/form-dialog.js';
import { Checkbox } from '../../components/ui/checkbox.js';
import { Field, FieldError, FieldLabel } from '../../components/ui/field.js';
import { Textarea } from '../../components/ui/textarea.js';
import type { useFormBlocker } from '../../lib/form.js';
import { shortId } from '../../lib/format.js';
import { useCreateEvalCaseFromRun } from '../../lib/queries.js';
import type { HistoryEntry } from './chat-panels.js';

const JUDGES = toOpts({ contains: '包含匹配', llm: 'LLM 评判' });
const editResendSchema = z.object({
  message: z.string().trim().min(1, '请输入消息内容').max(65_536),
});
const evalFromRunSchema = z.object({
  name: z.string().trim().min(1).max(128),
  expectation: z.string().trim().min(1).max(5_000),
  judgeMode: z.enum(['contains', 'llm']),
  confirmed: z.boolean().refine((v) => v, { message: '请确认已人工核对期望答案。' }),
});

export interface ChatEvalTarget {
  runId: string;
  title: string;
  prompt: string;
  trigger: HTMLElement | null;
}

export interface ChatEditResendTarget {
  messageId: string;
  text: string;
  trigger: HTMLElement | null;
}

export interface ChatRewindTarget {
  messageId: string;
  trigger: HTMLElement | null;
}

export function ChatDialogs(p: {
  searchTrigger: HTMLElement | null;
  onCloseSearch: () => void;
  onSelectSearchItem: (item: ConversationSearchItem) => void;
  secretsTrigger: HTMLElement | null;
  conversationId: string | null;
  canManageSecrets: boolean;
  onCloseSecrets: () => void;
  editResendTarget: ChatEditResendTarget | null;
  rewindPending: boolean;
  onCloseEditResend: () => void;
  onSubmitEditResend: (messageId: string, nextText: string) => Promise<void>;
  rewindTarget: ChatRewindTarget | null;
  onCloseRewind: () => void;
  onConfirmRewind: (messageId: string) => Promise<void>;
  renaming: { entry: HistoryEntry; trigger: HTMLElement } | null;
  renamePending: boolean;
  onCloseRename: () => void;
  onSubmitRename: (id: string, title: string) => Promise<void>;
  deleteTarget: { id: string; title: string; trigger: HTMLElement } | null;
  onCloseDelete: () => void;
  onConfirmDelete: (id: string) => Promise<void>;
  deletePending: boolean;
  deleteBlocker: ReturnType<typeof useFormBlocker>;
  evalTarget: ChatEvalTarget | null;
  onCloseEval: () => void;
  onCreatedEvalCase: (created: { name: string; agentId: string }) => void;
  saveKbTarget: SaveToKnowledgeTarget | null;
  onCloseSaveKb: () => void;
  fallbackFocus: () => HTMLElement | null;
}) {
  const createEvalCase = useCreateEvalCaseFromRun();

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
      <SessionSecretsDrawer
        open={p.secretsTrigger !== null}
        conversationId={p.conversationId}
        canManage={p.canManageSecrets}
        onClose={p.onCloseSecrets}
        finalFocus={() => (p.secretsTrigger?.isConnected ? p.secretsTrigger : p.fallbackFocus())}
      />
      {p.editResendTarget && (
        <FormDialog
          onClose={p.onCloseEditResend}
          title="编辑并重发"
          description="将回退此消息之后的对话内容，并立即发送修改后的消息。"
          schema={editResendSchema}
          defaultValues={{ message: p.editResendTarget.text }}
          draft="修改后的消息草稿会丢失。"
          submitLabel="回退并重发"
          pendingLabel="正在处理…"
          pending={p.rewindPending}
          finalFocus={() => (p.editResendTarget?.trigger?.isConnected ? p.editResendTarget.trigger : p.fallbackFocus())}
          onSubmit={async ({ message }) => {
            if (p.editResendTarget) await p.onSubmitEditResend(p.editResendTarget.messageId, message);
          }}
        >
          {(form, { pending }) => (
            <TextareaField
              control={form.control}
              name="message"
              label="消息内容"
              rows={5}
              required
              disabled={pending}
            />
          )}
        </FormDialog>
      )}
      {p.rewindTarget && (
        <ConfirmDialog
          open
          onClose={p.onCloseRewind}
          title="回退到此消息？"
          description="此消息之后的所有回复和后续对话将被永久删除，无法恢复。"
          confirmLabel="确认回退"
          confirmDisabled={p.rewindPending}
          onConfirm={() => (p.rewindTarget ? p.onConfirmRewind(p.rewindTarget.messageId) : Promise.resolve())}
          finalFocus={() => (p.rewindTarget?.trigger?.isConnected ? p.rewindTarget.trigger : p.fallbackFocus())}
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
      {p.evalTarget && (
        <FormDialog
          title="加入评估用例"
          description="输入取自本轮对话；期望答案需人工核对填写。"
          draft="这条评估用例的草稿会丢失。"
          submitLabel="创建"
          pendingLabel="创建中…"
          onClose={p.onCloseEval}
          schema={evalFromRunSchema}
          defaultValues={{
            name: (p.evalTarget.title.trim() || `运行 ${shortId(p.evalTarget.runId)}`).slice(0, 128),
            expectation: '',
            judgeMode: 'contains',
            confirmed: false,
          }}
          finalFocus={() => (p.evalTarget?.trigger?.isConnected ? p.evalTarget.trigger : p.fallbackFocus())}
          onSubmit={async (v) => {
            if (!p.evalTarget) return;
            const created = await createEvalCase.mutateAsync({ runId: p.evalTarget.runId, ...v, confirmed: true });
            p.onCreatedEvalCase(created);
          }}
        >
          {(form, { pending }) => {
            const fp = { control: form.control, disabled: pending };
            const cid = `chat-eval-confirm-${p.evalTarget?.runId ?? ''}`;
            return (
              <>
                <FormField {...fp} name="name" label="名称" required />
                <Field>
                  <FieldLabel>输入</FieldLabel>
                  <Textarea
                    variant="sunken"
                    value={p.evalTarget?.prompt ?? ''}
                    readOnly
                    rows={3}
                    aria-readonly="true"
                    className="max-h-40 overflow-y-auto"
                  />
                </Field>
                <SelectField {...fp} name="judgeMode" label="判分方式" options={JUDGES} />
                <Watch
                  control={form.control}
                  name="judgeMode"
                  render={(judgeMode) => {
                    const llm = judgeMode === 'llm';
                    return (
                      <TextareaField
                        {...fp}
                        name="expectation"
                        label={llm ? '评判标准' : '期望答案'}
                        required
                        rows={4}
                        placeholder={
                          llm
                            ? 'LLM 判定通过的条件，例如：必须说明无法确认并拒绝编造'
                            : '输出中应出现的文本（不区分大小写）'
                        }
                      />
                    );
                  }}
                />
                <Controller
                  control={form.control}
                  name="confirmed"
                  render={({ field, fieldState }) => (
                    <Field
                      orientation="horizontal"
                      className="items-start gap-2"
                      data-invalid={Boolean(fieldState.error)}
                      data-disabled={pending}
                    >
                      <Checkbox
                        id={cid}
                        checked={field.value}
                        disabled={pending}
                        aria-invalid={Boolean(fieldState.error)}
                        onCheckedChange={field.onChange}
                      />
                      <div className="flex min-w-0 flex-col gap-1">
                        <FieldLabel htmlFor={cid} variant="plain">
                          我已人工核对期望答案，不使用原回答作为正确答案
                        </FieldLabel>
                        <FieldError>{fieldState.error?.message}</FieldError>
                      </div>
                    </Field>
                  )}
                />
              </>
            );
          }}
        </FormDialog>
      )}
      {p.saveKbTarget && (
        <SaveToKnowledgeDialog target={p.saveKbTarget} fallbackFocus={p.fallbackFocus} onClose={p.onCloseSaveKb} />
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
