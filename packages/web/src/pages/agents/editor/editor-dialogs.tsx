import type { Agent } from '@agentport/shared';
import { Link } from '@tanstack/react-router';
import { X } from 'lucide-react';
import { type RefObject, useRef, useState } from 'react';
import { ConfirmDialog } from '../../../components/confirm-dialog.js';
import { FormDialog, type FormDialogControls, FormField } from '../../../components/form-fields.js';
import { Button } from '../../../components/ui/button.js';
import { FieldError } from '../../../components/ui/field.js';
import { Input } from '../../../components/ui/input.js';
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetTitle,
} from '../../../components/ui/sheet.js';
import { Textarea } from '../../../components/ui/textarea.js';
import { errorMessage } from '../../../lib/api.js';
import type { useFormBlocker } from '../../../lib/form.js';
import { type useOfflineAgent, type usePublishAgent, useTrialAgent } from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import { DuplicateAgentDialog } from '../create-agent-dialog.js';
import { VersionHistory } from '../version-history.js';

export type EditorModal =
  | 'reload'
  | 'cancel'
  | 'publish'
  | 'offline'
  | 'trial'
  | 'history'
  | 'duplicate'
  | null;

export function AgentEditorDialogs({
  agent,
  modal,
  setModal,
  pending,
  locked,
  dirty,
  childDirty,
  blockedTabSwitch,
  blocker,
  publish,
  offline,
  reloadError,
  setReloadError,
  onReload,
  onDiscardChanges,
  duplicateTriggerRef,
  canVersionsRestore,
  canPublish,
  canEvaluate,
  onLoadDraft,
  onRollingBackChange,
}: {
  agent: Agent;
  modal: EditorModal;
  setModal: (next: EditorModal) => void;
  pending: boolean;
  locked: boolean;
  dirty: boolean;
  childDirty: boolean;
  blockedTabSwitch: boolean;
  blocker: ReturnType<typeof useFormBlocker>;
  publish: ReturnType<typeof usePublishAgent>;
  offline: ReturnType<typeof useOfflineAgent>;
  reloadError: string | null;
  setReloadError: (err: string | null) => void;
  onReload: () => Promise<void>;
  onDiscardChanges: () => void;
  duplicateTriggerRef: RefObject<HTMLButtonElement | null>;
  canVersionsRestore: boolean;
  canPublish: boolean;
  canEvaluate: boolean;
  onLoadDraft: (next: Agent) => void;
  onRollingBackChange: (rollingBack: boolean) => void;
}) {
  const trial = useTrialAgent();
  const [publishNote, setPublishNote] = useState('');
  const [trialPrompt, setTrialPrompt] = useState('');
  const [trialResult, setTrialResult] = useState<{ runId: string; conversationId: string } | null>(
    null,
  );
  const trialControlsRef = useRef<FormDialogControls | null>(null);

  return (
    <>
      <ConfirmDialog
        open={modal === 'reload'}
        onClose={() => {
          if (!pending) {
            setModal(null);
            setReloadError(null);
          }
        }}
        title="放弃草稿并加载最新配置？"
        description="当前未保存的更改会丢失。加载失败时会保留当前草稿。"
        confirmLabel="放弃并加载"
        confirmDisabled={pending}
        onConfirm={async () => {
          if (!pending) await onReload();
        }}
        onError={(error) => setReloadError(errorMessage(error))}
      >
        {reloadError ? <FieldError>{reloadError}</FieldError> : null}
      </ConfirmDialog>

      <ConfirmDialog
        open={modal === 'cancel'}
        onClose={() => !pending && setModal(null)}
        title="放弃未保存的修改？"
        description="当前未保存的更改会丢失，配置将恢复到上次保存的状态。"
        confirmLabel="放弃修改"
        confirmDisabled={pending}
        onConfirm={async () => {
          if (!pending) onDiscardChanges();
        }}
      />

      <ConfirmDialog
        open={blocker.status === 'blocked'}
        onClose={() => blocker.reset?.()}
        title={
          blockedTabSwitch
            ? childDirty
              ? '放弃未保存的修改并切换？'
              : '当前操作尚未完成'
            : '放弃未保存的更改？'
        }
        description={
          blockedTabSwitch
            ? childDirty
              ? '当前记忆、规则或输出风格还有未保存的内容，切换任务后会丢失。配置草稿会保留。'
              : '当前请求还在进行，请等待完成后再切换任务。'
            : `「${agent.name}」还有未保存的修改，离开后会丢失。可以先取消、保存后再离开。`
        }
        confirmLabel={blockedTabSwitch && childDirty ? '放弃并切换' : '放弃并离开'}
        confirmDisabled={locked}
        onConfirm={async () => blocker.proceed()}
      />

      <ConfirmDialog
        open={modal === 'publish'}
        onClose={() => {
          if (!publish.isPending) {
            setModal(null);
            setPublishNote('');
          }
        }}
        title={`发布专家「${agent.name}」`}
        description={
          agent.hasDraft
            ? '当前草稿会生成新的线上版本并启用该专家；已保存的配置会原样发布。'
            : '当前配置会生成新的线上版本并启用该专家。'
        }
        confirmLabel="发布"
        tone="default"
        confirmDisabled={publish.isPending}
        onConfirm={async () => {
          if (publish.isPending) return;
          const saved = await publish.mutateAsync({
            id: agent.id,
            ...(publishNote.trim() === '' ? {} : { note: publishNote.trim() }),
          });
          if (saved.kind === 'detail') onLoadDraft(saved.agent);
          toastSuccess(
            saved.kind === 'detail' && saved.agent.publishedVersion
              ? `已发布 v${saved.agent.publishedVersion}`
              : '已发布',
          );
          setPublishNote('');
        }}
      >
        <FormField
          label="发布说明（可选）"
          htmlFor="agent-publish-note"
          disabled={pending}
          className="gap-1.5"
        >
          <Input
            id="agent-publish-note"
            disabled={pending}
            value={publishNote}
            maxLength={200}
            onChange={(event) => setPublishNote(event.target.value)}
            placeholder="例如：调整系统提示词、绑定新技能"
          />
        </FormField>
      </ConfirmDialog>

      <ConfirmDialog
        open={modal === 'offline'}
        onClose={() => !offline.isPending && setModal(null)}
        title={`下线专家「${agent.name}」`}
        description="下线后线上不再接受新的对话、频道与定时任务；已发布版本会保留，再次发布即可恢复。"
        confirmLabel="下线"
        tone="default"
        confirmDisabled={offline.isPending}
        onConfirm={async () => {
          if (offline.isPending) return;
          const saved = await offline.mutateAsync(agent.id);
          if (saved.kind === 'detail') onLoadDraft(saved.agent);
          toastSuccess('专家已下线，再次发布即可恢复');
        }}
      />

      {modal === 'trial' ? (
        <FormDialog
          formId="agent-trial-form"
          title="试跑当前草稿"
          description="试跑使用当前草稿（不含未保存的表单修改），不影响线上；记忆改动只以提案记录。"
          isSubmitting={trial.isPending}
          onClose={() => {
            setModal(null);
            setTrialPrompt('');
            setTrialResult(null);
          }}
          onSubmit={() => {
            const prompt = trialPrompt.trim();
            if (prompt === '' || trial.isPending) return;
            trial.mutate(
              { id: agent.id, prompt },
              {
                onSuccess: (result) => {
                  setTrialResult(result);
                  toastSuccess('试跑已开始');
                },
                onError: toastError,
              },
            );
          }}
          footer={(controls) => {
            trialControlsRef.current = controls;
            return (
              <div className="flex justify-end gap-2">
                <Button variant="outline" disabled={trial.isPending} onClick={controls.finish}>
                  关闭
                </Button>
                <Button
                  type="submit"
                  form="agent-trial-form"
                  disabled={trial.isPending || trialPrompt.trim() === ''}
                  aria-busy={trial.isPending}
                >
                  {trial.isPending ? '启动中…' : '开始试跑'}
                </Button>
              </div>
            );
          }}
        >
          <FormField
            label="输入"
            htmlFor="agent-trial-prompt"
            disabled={pending || trial.isPending}
            className="gap-1.5"
          >
            <Textarea
              id="agent-trial-prompt"
              rows={5}
              value={trialPrompt}
              maxLength={20_000}
              disabled={pending || trial.isPending}
              onChange={(event) => setTrialPrompt(event.target.value)}
              placeholder="例如：用一段话介绍你能帮团队完成什么"
            />
          </FormField>
          {trialResult ? (
            <div className="flex flex-col gap-2 rounded-item bg-sunken px-3 py-2.5 text-sm">
              <p>试跑已开始，运行完成后可查看详细过程与产出。</p>
              <div className="flex flex-wrap gap-3">
                <Link
                  to="/runs/$runId"
                  params={{ runId: trialResult.runId }}
                  className="text-fg underline underline-offset-4"
                >
                  查看运行
                </Link>
                <Link
                  to="/chat"
                  search={{ conversation: trialResult.conversationId }}
                  className="text-fg underline underline-offset-4"
                >
                  打开会话
                </Link>
              </div>
            </div>
          ) : null}
        </FormDialog>
      ) : null}

      <Sheet
        side="right"
        open={modal === 'history'}
        onOpenChange={(open, details) => {
          if (!open && pending) {
            details.cancel();
            return;
          }
          setModal(open ? 'history' : null);
        }}
      >
        <SheetContent
          showCloseButton={false}
          aria-describedby={undefined}
          className="w-full max-w-120! gap-0 p-0 sm:max-w-120!"
        >
          <div className="flex items-start justify-between gap-4 border-b px-5 py-3.5">
            <div className="min-w-0">
              <SheetTitle>
                <span className="text-md font-semibold">版本历史</span>
              </SheetTitle>
              <SheetDescription className="mt-1">
                每次保存生成一份快照。回滚会恢复完整定义、生成新版本并设为线上。
              </SheetDescription>
            </div>
            <SheetClose
              disabled={pending}
              render={
                <Button variant="ghost" size="icon-sm" aria-label="关闭" className="-mr-2 -mt-1" />
              }
            >
              <X className="size-3" aria-hidden="true" />
            </SheetClose>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
            <VersionHistory
              agentId={agent.id}
              current={agent}
              active={modal === 'history'}
              saving={pending}
              dirty={dirty}
              canRestore={canVersionsRestore && canPublish}
              canEvaluate={canEvaluate}
              onPendingChange={onRollingBackChange}
              onRolledBack={(next) => {
                onLoadDraft(next);
                setModal(null);
              }}
            />
          </div>
        </SheetContent>
      </Sheet>

      {modal === 'duplicate' ? (
        <DuplicateAgentDialog
          agent={agent}
          onClose={() => setModal(null)}
          getReturnFocus={() =>
            duplicateTriggerRef.current?.isConnected ? duplicateTriggerRef.current : null
          }
        />
      ) : null}
    </>
  );
}
