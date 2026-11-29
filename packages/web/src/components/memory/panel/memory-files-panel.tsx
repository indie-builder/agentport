import { memoryFileNameSchema } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Download, Plus } from 'lucide-react';
import { useMemo, useState } from 'react';
import { z } from 'zod';
import { api } from '../../../lib/api.js';
import { applyProblemToForm } from '../../../lib/form.js';
import {
  agentMemoryQuery,
  useDeleteAgentMemoryFile,
  useWriteAgentMemoryFile,
} from '../../../lib/queries.js';
import { toastError, toastSuccess } from '../../../lib/toast.js';
import { useEditStateNotify } from '../../../lib/use-edit-state-notify.js';
import { useZodForm } from '../../../lib/use-zod-form.js';
import { ConfirmDialog } from '../../confirm-dialog.js';
import { SplitSidebarLayout } from '../../list-scaffold.js';
import { EmptyState, ErrorState, LoadingState } from '../../states.js';
import { Button, buttonVariants } from '../../ui/button.js';
import { Field, FieldError } from '../../ui/field.js';
import { Input } from '../../ui/input.js';
import { MemoryFileEditor } from './memory-file-editor.js';
import { type DraftCallbacks, useSwitchGuard } from './shared.js';
import { SidebarNavList } from './sidebar-nav.js';

type FilesAction = { type: 'select'; name: string } | { type: 'create' };

function createNewMemoryFileSchema(existingNames: readonly string[]) {
  return z.object({
    name: z.string().superRefine((value, ctx) => {
      const trimmed = value.trim();
      if (!trimmed) {
        ctx.addIssue({ code: 'custom', message: '请填写记忆文件名' });
        return;
      }
      const fileName = trimmed.endsWith('.md') ? trimmed : `${trimmed}.md`;
      const parsed = memoryFileNameSchema.safeParse(fileName);
      if (!parsed.success) {
        ctx.addIssue({
          code: 'custom',
          message: parsed.error.issues[0]?.message ?? '记忆文件名非法',
        });
        return;
      }
      if (existingNames.includes(fileName)) {
        ctx.addIssue({ code: 'custom', message: '同名记忆文件已存在，请换一个名字。' });
      }
    }),
  });
}

function MemoryReviewLink({ agentId }: { agentId: string }) {
  return (
    <div className="flex justify-end">
      <a
        href={`/personal/reviews?${new URLSearchParams({ agent: agentId }).toString()}`}
        className="text-sm text-link underline underline-offset-4"
      >
        记忆提案
      </a>
    </div>
  );
}

export function MemoryFilesPanel({
  agentId,
  canWrite = true,
  onDirtyChange,
  onPendingChange,
}: { agentId: string; canWrite?: boolean } & DraftCallbacks) {
  const memory = useQuery(agentMemoryQuery(agentId));
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [editorDirty, setEditorDirty] = useState(false);
  const [editorPending, setEditorPending] = useState(false);
  const files = memory.data?.files ?? [];
  const active = files.some((file) => file.name === selected)
    ? selected
    : (files.find((file) => file.name === 'MEMORY.md')?.name ?? files[0]?.name ?? null);

  const create = useWriteAgentMemoryFile(agentId);
  const remove = useDeleteAgentMemoryFile(agentId);
  const newFileSchema = useMemo(
    () => createNewMemoryFileSchema(files.map((file) => file.name)),
    [files],
  );
  const newFileForm = useZodForm(newFileSchema, { defaultValues: { name: '' } });

  const createFile = async (fileName: string): Promise<void> => {
    try {
      const file = await create.mutateAsync({ name: fileName, content: '' });
      toastSuccess(`已创建 ${file.name}`);
      newFileForm.reset({ name: '' });
      setCreating(false);
      setSelected(file.name);
    } catch (error) {
      if (!applyProblemToForm(newFileForm, error)) toastError(error);
    }
  };

  const dirty = editorDirty || (creating && newFileForm.formState.isDirty);
  const pending = editorPending || remove.isPending || create.isPending;
  useEditStateNotify(dirty, pending, onDirtyChange, onPendingChange);

  const switchGuard = useSwitchGuard<FilesAction>(dirty, pending, (action) => {
    newFileForm.reset({ name: '' });
    if (action.type === 'select') {
      if (creating) setCreating(false);
      setSelected(action.name);
      return;
    }
    setCreating(true);
  });

  const cancelCreate = (): void => {
    if (create.isPending) return;
    newFileForm.reset({ name: '' });
    setCreating(false);
  };

  const submitNewFile = newFileForm.handleSubmit(async (values) => {
    if (pending) return;
    const trimmed = values.name.trim();
    await createFile(trimmed.endsWith('.md') ? trimmed : `${trimmed}.md`);
  });

  if (memory.isPending) {
    return (
      <div className="flex flex-col gap-4">
        <MemoryReviewLink agentId={agentId} />
        <LoadingState rows={4} />
      </div>
    );
  }
  if (memory.data === undefined) {
    return (
      <div className="flex flex-col gap-4">
        <MemoryReviewLink agentId={agentId} />
        <ErrorState error={memory.error} onRetry={() => void memory.refetch()} />
      </div>
    );
  }
  if (!memory.data.initialized && (canWrite || files.length === 0)) {
    return (
      <div className="flex flex-col gap-4">
        <MemoryReviewLink agentId={agentId} />
        {memory.isError ? (
          <ErrorState error={memory.error} onRetry={() => void memory.refetch()} />
        ) : null}
        <EmptyState
          variant="stage"
          scale="section"
          specimen="memory"
          title={canWrite ? '初始化记忆' : '尚未初始化记忆'}
          description="MEMORY.md 作为索引，跨会话保留这位专家的长期记忆。"
          action={
            canWrite ? (
              <Button
                disabled={create.isPending}
                aria-busy={create.isPending}
                onClick={() => void createFile('MEMORY.md')}
              >
                <Plus data-icon="inline-start" aria-hidden="true" /> 初始化 MEMORY.md
              </Button>
            ) : undefined
          }
        />
      </div>
    );
  }

  const nameError = newFileForm.formState.errors.name;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-end gap-3">
        <MemoryReviewLink agentId={agentId} />
        <a
          href={api.agentMemoryDownloadUrl(agentId)}
          download
          className={buttonVariants({ variant: 'outline' })}
        >
          <Download data-icon="inline-start" aria-hidden="true" />
          下载记忆
        </a>
      </div>
      {memory.isError ? (
        <ErrorState error={memory.error} onRetry={() => void memory.refetch()} />
      ) : null}

      <SplitSidebarLayout
        sidebar={
          <>
            <SidebarNavList
              mono
              ariaLabel="记忆文件"
              selected={active}
              disabled={pending}
              items={files.map((f) => ({ key: f.name, value: f.name, label: f.name }))}
              onSelect={(name) => {
                if (name !== active) switchGuard.request({ type: 'select', name });
              }}
            />
            {creating ? (
              <form onSubmit={submitNewFile} className="flex flex-col gap-2" noValidate>
                <Field
                  className="gap-1.5"
                  data-disabled={create.isPending}
                  data-invalid={Boolean(nameError)}
                >
                  <Input
                    {...newFileForm.register('name')}
                    autoFocus
                    aria-label="记忆文件名"
                    aria-invalid={Boolean(nameError)}
                    aria-describedby={nameError ? 'memory-new-file-error' : undefined}
                    placeholder="主题.md"
                    disabled={create.isPending}
                    className="font-mono"
                    onKeyDown={(event) => {
                      if (event.key === 'Escape') cancelCreate();
                    }}
                  />
                  <FieldError id="memory-new-file-error">{nameError?.message}</FieldError>
                </Field>
                <div className="flex justify-end gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    disabled={create.isPending}
                    onClick={cancelCreate}
                  >
                    取消
                  </Button>
                  <Button type="submit" disabled={create.isPending} aria-busy={create.isPending}>
                    {create.isPending ? '创建中…' : '创建'}
                  </Button>
                </div>
              </form>
            ) : canWrite ? (
              <Button
                variant="outline"
                className="justify-start"
                disabled={pending}
                onClick={() => switchGuard.request({ type: 'create' })}
              >
                <Plus data-icon="inline-start" aria-hidden="true" /> 新建记忆文件
              </Button>
            ) : null}
          </>
        }
      >
        {active ? (
          <MemoryFileEditor
            key={active}
            agentId={agentId}
            name={active}
            canWrite={canWrite}
            onDelete={() => setDeleting(active)}
            onDirtyChange={setEditorDirty}
            onPendingChange={setEditorPending}
          />
        ) : null}
      </SplitSidebarLayout>

      <ConfirmDialog
        open={switchGuard.pendingAction !== null}
        onClose={switchGuard.cancel}
        title="放弃未保存的修改？"
        description={`「${creating && newFileForm.formState.isDirty && !editorDirty ? '新建记忆文件' : (active ?? '')}」还有未保存的内容，继续后会丢失。`}
        confirmLabel="放弃并继续"
        confirmDisabled={pending}
        onConfirm={switchGuard.confirm}
      />

      <ConfirmDialog
        open={deleting !== null}
        onClose={() => {
          if (!pending) setDeleting(null);
        }}
        title="删除记忆文件"
        description={`将删除「${deleting ?? ''}」，并记入版本账本。`}
        confirmDisabled={pending}
        onConfirm={async () => {
          if (!deleting) return;
          await remove.mutateAsync(deleting, {
            onSuccess: (_data, fileName) => {
              toastSuccess(`已删除 ${fileName}`);
              if (selected === fileName) setSelected(null);
            },
          });
        }}
      />
    </div>
  );
}
