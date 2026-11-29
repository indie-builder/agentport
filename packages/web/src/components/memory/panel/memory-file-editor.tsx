import {
  type MemoryChange,
  type MemoryFileContent,
  validateMemoryContent,
} from '@agentport/shared';
import { type UseQueryResult, useQuery } from '@tanstack/react-query';
import { History, RotateCcw, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import { errorMessage } from '../../../lib/api.js';
import { applyProblemToForm } from '../../../lib/form.js';
import { formatDateTime } from '../../../lib/format.js';
import {
  agentMemoryFileQuery,
  memoryVersionsQuery,
  useRollbackMemoryChange,
  useWriteAgentMemoryFile,
} from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import { useEditStateNotify } from '../../../lib/use-edit-state-notify.js';
import { useZodForm } from '../../../lib/use-zod-form.js';
import { CodeBlock } from '../../code-block.js';
import { ConfirmDialog } from '../../confirm-dialog.js';
import { DialogShell } from '../../dialog-shell.js';
import { FormField } from '../../form-fields.js';
import { SourceEditor } from '../../source-editor.js';
import { EmptyState, ErrorState, LoadingState } from '../../states.js';
import { Button } from '../../ui/button.js';
import { Dialog } from '../../ui/dialog.js';

function changeAfterContent(change: MemoryChange, name: string): string | null {
  if (change.target.kind !== 'agent_memory' || change.target.name === name) {
    return change.after.content;
  }
  return change.after.index?.content ?? null;
}

function changeIndexChanged(change: MemoryChange): boolean {
  return (change.before.index?.content ?? null) !== (change.after.index?.content ?? null);
}

function changePreview(change: MemoryChange, name: string): string {
  const content = changeAfterContent(change, name) ?? '';
  if (change.target.kind !== 'agent_memory' || change.target.name === name) {
    return content.trim().split('\n')[0] ?? '';
  }
  const beforeLines = new Set((change.before.index?.content ?? '').split('\n'));
  const changed = content.split('\n').find((line) => line.trim() !== '' && !beforeLines.has(line));
  return (changed ?? content.trim().split('\n')[0] ?? '').trim();
}

function changeFiles(change: MemoryChange) {
  if (change.target.kind !== 'agent_memory') {
    return [{ key: 'target', label: '变更后内容', content: change.after.content }];
  }
  const name = change.target.name;
  const files = [
    {
      key: name,
      label: name === 'MEMORY.md' ? 'MEMORY.md' : `主题「${name}」正文`,
      content: change.after.content,
    },
  ];
  if (name !== 'MEMORY.md' && changeIndexChanged(change)) {
    files.push({
      key: 'MEMORY.md',
      label: 'MEMORY.md 索引',
      content: change.after.index?.content ?? null,
    });
  }
  return files;
}

function rollbackImpact(change: MemoryChange): string {
  if (change.target.kind !== 'agent_memory') return '恢复此前的保存内容。';
  const name = change.target.name;
  const indexText = changeIndexChanged(change) ? '，并恢复此前的 MEMORY.md 索引' : '';
  if (change.before.content === null && change.after.content !== null) {
    return name === 'MEMORY.md'
      ? '删除新建的 MEMORY.md。'
      : `删除新建的主题「${name}」${indexText}。`;
  }
  return `恢复「${name}」此前的正文${indexText}。`;
}

export function MemoryFileEditor({
  agentId,
  name,
  canWrite,
  onDelete,
  onDirtyChange,
  onPendingChange,
}: {
  agentId: string;
  name: string;
  canWrite: boolean;
  onDelete: () => void;
  onDirtyChange: (dirty: boolean) => void;
  onPendingChange: (pending: boolean) => void;
}) {
  const file = useQuery(agentMemoryFileQuery(agentId, name));
  if (file.isPending) return <LoadingState rows={4} />;
  if (file.data === undefined) {
    return <ErrorState error={file.error} onRetry={() => void file.refetch()} />;
  }
  return (
    <MemoryFileForm
      agentId={agentId}
      name={name}
      file={file}
      initialContent={file.data.content}
      canWrite={canWrite}
      onDelete={onDelete}
      onDirtyChange={onDirtyChange}
      onPendingChange={onPendingChange}
    />
  );
}

function MemoryFileForm({
  agentId,
  name,
  file,
  initialContent,
  canWrite,
  onDelete,
  onDirtyChange,
  onPendingChange,
}: {
  agentId: string;
  name: string;
  file: UseQueryResult<MemoryFileContent>;
  initialContent: string;
  canWrite: boolean;
  onDelete: () => void;
  onDirtyChange: (dirty: boolean) => void;
  onPendingChange: (pending: boolean) => void;
}) {
  const versions = useQuery(memoryVersionsQuery({ kind: 'agent_memory', agentId, name }));
  const rollback = useRollbackMemoryChange();
  const save = useWriteAgentMemoryFile(agentId);
  const [viewing, setViewing] = useState<MemoryChange | null>(null);
  const [rollbackTarget, setRollbackTarget] = useState<MemoryChange | null>(null);
  const [rollbackError, setRollbackError] = useState<string | null>(null);

  const schema = useMemo(
    () =>
      z.object({ content: z.string() }).superRefine((values, ctx) => {
        const problem = validateMemoryContent(name, values.content);
        if (problem !== null) ctx.addIssue({ code: 'custom', path: ['content'], message: problem });
      }),
    [name],
  );
  const form = useZodForm(schema, { defaultValues: { content: initialContent } });
  const { control, handleSubmit, reset, formState } = form;
  const { errors, isDirty: dirty } = formState;
  const pending = save.isPending || rollback.isPending;

  const syncedContent = useRef(initialContent);
  const latestContent = file.data?.content ?? initialContent;
  useEffect(() => {
    if (dirty || syncedContent.current === latestContent) return;
    syncedContent.current = latestContent;
    reset({ content: latestContent });
  }, [latestContent, dirty, reset]);

  useEditStateNotify(dirty, pending, onDirtyChange, onPendingChange);

  const rollbackTo = async (change: MemoryChange): Promise<void> => {
    try {
      await rollback.mutateAsync(change.id);
      const refreshed = await file.refetch();
      const nextContent = refreshed.data?.content ?? latestContent;
      syncedContent.current = nextContent;
      reset({ content: nextContent });
      setRollbackError(null);
      toastSuccess('已回滚这次变更');
      await versions.refetch();
    } catch (error) {
      setRollbackError(errorMessage(error));
    }
  };

  const onSubmit = handleSubmit(
    async (values) => {
      if (pending || !canWrite) return;
      try {
        const saved = await save.mutateAsync({ name, content: values.content });
        syncedContent.current = saved.content;
        reset({ content: saved.content });
        toastSuccess('记忆已保存');
      } catch (error) {
        if (!applyProblemToForm(form, error)) toastError(error);
      }
    },
    () => document.getElementById('memory-content')?.focus(),
  );

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {file.isError ? <ErrorState error={file.error} onRetry={() => void file.refetch()} /> : null}
      <form className="flex min-w-0 flex-col gap-3" noValidate onSubmit={onSubmit}>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="min-w-0 truncate font-mono text-md font-semibold text-fg">{name}</h2>
          {canWrite ? (
            <div className="ml-auto flex shrink-0 items-center gap-2">
              <Button
                type="button"
                variant="destructive"
                size="icon"
                aria-label={`删除 ${name}`}
                title={`删除 ${name}`}
                disabled={pending}
                onClick={onDelete}
              >
                <Trash2 aria-hidden="true" />
              </Button>
              <Button type="submit" disabled={!dirty || pending} aria-busy={save.isPending}>
                {save.isPending ? '保存中…' : '记忆保存'}
              </Button>
            </div>
          ) : null}
        </div>
        <FormField
          label={`${name} 内容`}
          htmlFor="memory-content"
          error={errors.content?.message}
          errorId="memory-content-error"
          disabled={pending || !canWrite}
          className="gap-1.5"
        >
          <Controller
            control={control}
            name="content"
            render={({ field }) => (
              <SourceEditor
                id="memory-content"
                value={field.value}
                language="markdown"
                aria-label={`${name} 内容`}
                aria-invalid={Boolean(errors.content)}
                aria-describedby={errors.content ? 'memory-content-error' : undefined}
                disabled={pending || !canWrite}
                onChange={field.onChange}
                onBlur={field.onBlur}
                className="min-h-72"
              />
            )}
          />
        </FormField>
      </form>

      <section aria-label={`${name} 版本`} className="flex flex-col gap-2 border-t pt-3">
        <h3 className="text-sm font-medium text-fg">版本</h3>
        {dirty ? (
          <p id="memory-rollback-blocked" className="text-xs text-muted-foreground">
            先保存或放弃当前草稿再回滚。
          </p>
        ) : null}
        {versions.isPending ? <LoadingState rows={3} /> : null}
        {versions.isError ? (
          <ErrorState error={versions.error} onRetry={() => void versions.refetch()} />
        ) : null}
        {versions.data ? (
          versions.data.items.length === 0 ? (
            <EmptyState
              variant="idle"
              scale="inline"
              icon={<History className="size-4" aria-hidden="true" />}
              title="保存后会记录版本"
            />
          ) : (
            <ul className="divide-y border-y">
              {versions.data.items.map((change) => (
                <li key={change.id} className="flex items-start gap-2 py-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="text-sm text-fg">{formatDateTime(change.createdAt)}</div>
                    <div
                      className="truncate text-xs text-muted-foreground"
                      title={changeAfterContent(change, name) ?? ''}
                    >
                      {changePreview(change, name) || '空内容'}
                    </div>
                    {change.reversesChangeId ? (
                      <div className="text-2xs text-muted-foreground">回滚记录</div>
                    ) : null}
                  </div>
                  <Button variant="outline" size="sm" onClick={() => setViewing(change)}>
                    查看
                  </Button>
                  {canWrite ? (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={pending || dirty}
                      aria-describedby={dirty ? 'memory-rollback-blocked' : undefined}
                      title={dirty ? '先保存或放弃当前草稿再回滚' : undefined}
                      aria-label={`回滚 ${formatDateTime(change.createdAt)} 的变更`}
                      onClick={() => {
                        setRollbackError(null);
                        setRollbackTarget(change);
                      }}
                    >
                      <RotateCcw data-icon="inline-start" aria-hidden="true" />
                      回滚
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          )
        ) : null}
        {rollbackError ? (
          <div role="alert" className="text-sm text-danger">
            {rollbackError}
          </div>
        ) : null}
      </section>

      <Dialog
        open={viewing !== null}
        onOpenChange={(next) => {
          if (!next) setViewing(null);
        }}
      >
        <DialogShell
          title={`${name} 版本`}
          className="max-w-2xl"
          footer={
            <div className="flex justify-end">
              <Button variant="outline" onClick={() => setViewing(null)}>
                关闭
              </Button>
            </div>
          }
        >
          {viewing ? (
            <div className="flex flex-col gap-3">
              <p className="text-sm text-muted-foreground">{formatDateTime(viewing.createdAt)}</p>
              {changeFiles(viewing).map((item) => (
                <div key={item.key} className="flex min-w-0 flex-col gap-1.5">
                  <h3 className="text-sm font-medium text-fg">{item.label}</h3>
                  <CodeBlock
                    code={item.content ?? ''}
                    maxHeight="24rem"
                    copyable={false}
                    className="min-w-0"
                  />
                </div>
              ))}
            </div>
          ) : null}
        </DialogShell>
      </Dialog>

      <ConfirmDialog
        open={rollbackTarget !== null}
        onClose={() => setRollbackTarget(null)}
        title="回滚这次变更？"
        description={
          rollbackTarget
            ? `将撤销 ${formatDateTime(rollbackTarget.createdAt)} 的这次变更：${rollbackImpact(rollbackTarget)}`
            : ''
        }
        confirmLabel="回滚"
        confirmDisabled={pending || dirty}
        onConfirm={async () => {
          if (rollbackTarget) await rollbackTo(rollbackTarget);
        }}
      />
    </div>
  );
}
