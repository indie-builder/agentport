import { PERSONAL_MEMORY_MAX_CHARS } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ChevronRight, Download, EllipsisVertical, MessageSquare, Pencil } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { LazyMarkdown as Markdown } from '../../components/lazy-markdown.js';
import { MemoryVersionList } from '../../components/memory/memory-panel.js';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../components/motion-collapsible.js';
import * as P from '../../components/page.js';
import { SourceEditor } from '../../components/source-editor.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import * as DM from '../../components/ui/dropdown-menu.js';
import { Field, FieldError, FieldLabel } from '../../components/ui/field.js';
import { can } from '../../lib/access.js';
import { api, ApiError, errorMessage } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { useFormBlocker } from '../../lib/form.js';
import {
  meQuery,
  usePersonalMemory,
  usePersonalMemoryVersions,
  useRollbackMemoryChange,
  useSavePersonalMemory,
} from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';

export { MemoryReviews as PersonalReviewsPage } from '../../components/memory/memory-review.js';

const CONFIRM_COPY = {
  reload: {
    title: '重新加载并放弃草稿？',
    description: '服务器上的个人记忆已在别处更新。重新加载会放弃当前草稿。加载失败时会保留当前草稿。',
    confirmLabel: '放弃并重新加载',
  },
  cancel: {
    title: '放弃未保存的修改？',
    description: '当前修改不会保存，仍保留服务器上已有的内容。',
    confirmLabel: '放弃修改',
  },
  leave: {
    title: '放弃未保存的个人记忆？',
    description: '离开后，当前草稿会丢失。可以先保存再继续。',
    confirmLabel: '放弃并离开',
  },
} as const;

export function PersonalMemoryPage() {
  const me = useQuery(meQuery);
  const [canWrite, canReview, canConverse] = [
    can(me.data, 'personal_memory.write'),
    can(me.data, 'personal_memory.review'),
    can(me.data, 'conversations.read'),
  ];
  const memory = usePersonalMemory();
  const versions = usePersonalMemoryVersions();
  const save = useSavePersonalMemory();
  const rollback = useRollbackMemoryChange();
  const [edit, setEdit] = useState<{ draft: string; baseline: number; conflict: boolean } | null>(null);
  const [saved, setSaved] = useState(false);
  const [openVer, setOpenVer] = useState(false);
  const [confirm, setConfirm] = useState<'reload' | 'cancel' | null>(null);
  const [reloadErr, setReloadErr] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const restore = useRef(false);

  const content = edit ? edit.draft : (memory.data?.content ?? '');
  const chars = Array.from(content).length;
  const over = chars > PERSONAL_MEMORY_MAX_CHARS;
  const dirty = edit !== null && edit.draft !== memory.data?.content;
  const pending = save.isPending || rollback.isPending;
  const blocker = useFormBlocker(dirty, pending);

  useEffect(() => {
    if (edit || !restore.current) return;
    restore.current = false;
    const f = requestAnimationFrame(() => trigger.current?.focus());
    return () => cancelAnimationFrame(f);
  }, [edit]);

  const exit = () => {
    setEdit(null);
    restore.current = true;
  };
  const begin = () => {
    if (!memory.data || !canWrite) return;
    setSaved(false);
    setEdit({ draft: memory.data.content, baseline: memory.data.revision, conflict: false });
  };
  const submit = () => {
    if (!memory.data || !edit || over || save.isPending) return;
    setEdit((e) => (e ? { ...e, conflict: false } : null));
    save.mutate(
      { content: edit.draft, expectedRevision: edit.baseline },
      {
        onSuccess: () => {
          exit();
          setSaved(true);
          toastSuccess('个人记忆已保存，下一轮对话会带入');
        },
        onError: (err) =>
          err instanceof ApiError && err.status === 409
            ? setEdit((e) => (e ? { ...e, conflict: true } : null))
            : toastError(err),
      },
    );
  };
  const reload = async () => {
    const [m, v] = await Promise.all([memory.refetch(), versions.refetch()]);
    if (m.isError || v.isError) throw m.error ?? v.error ?? new Error('重新加载失败');
    setEdit(null);
    setConfirm(null);
    setReloadErr(null);
  };
  const requestReload = () => {
    if (!dirty) return void reload().catch(toastError);
    setReloadErr(null);
    setConfirm('reload');
  };

  const status = save.isPending
    ? '保存中…'
    : edit?.conflict
      ? '保存未完成'
      : dirty
        ? '未保存'
        : saved
          ? '已保存'
          : null;
  const badge = status && (
    <span
      aria-live="polite"
      className={cn('text-xs', edit?.conflict || dirty ? 'text-muted-foreground' : 'text-success')}
    >
      {status}
    </span>
  );
  const count = versions.data?.items.length ?? 0;
  const modal = confirm ?? (blocker.status === 'blocked' ? 'leave' : null);
  const showHeaderActions = Boolean(memory.data && !edit && content.trim());

  return (
    <P.Page>
      <P.PageTopbar>
        <P.PageHeader
          title="个人记忆"
          eyebrow={badge || undefined}
          actions={
            showHeaderActions ? (
              <>
                {canReview && (
                  <Link
                    to="/personal/reviews"
                    search={{ create: true }}
                    className={buttonVariants({ variant: 'outline' })}
                  >
                    从对话整理
                  </Link>
                )}
                {canWrite && (
                  <Button ref={trigger} onClick={begin}>
                    <Pencil data-icon="inline-start" aria-hidden="true" />
                    编辑
                  </Button>
                )}
                <DM.DropdownMenu>
                  <DM.DropdownMenuTrigger
                    render={
                      <Button variant="ghost" size="icon" aria-label="更多操作">
                        <EllipsisVertical aria-hidden="true" />
                      </Button>
                    }
                  />
                  <DM.DropdownMenuContent align="end" sideOffset={4} className="w-40">
                    {canConverse && (
                      <DM.DropdownMenuItem render={<Link to="/chat" />}>
                        <MessageSquare aria-hidden="true" />
                        去对话
                      </DM.DropdownMenuItem>
                    )}
                    <DM.DropdownMenuItem render={<a href={api.personalMemoryDownloadUrl} download aria-label="下载" />}>
                      <Download aria-hidden="true" />
                      下载
                    </DM.DropdownMenuItem>
                  </DM.DropdownMenuContent>
                </DM.DropdownMenu>
              </>
            ) : undefined
          }
        />
      </P.PageTopbar>
      <P.PageBody>
        {memory.isPending ? (
          <LoadingState rows={4} />
        ) : !memory.data ? (
          <ErrorState error={memory.error} onRetry={() => void memory.refetch()} />
        ) : (
          <div className="flex min-w-0 flex-col gap-6">
            {memory.isError && <ErrorState error={memory.error} onRetry={() => void memory.refetch()} />}
            <section aria-label="个人记忆" className="flex min-w-0 flex-col gap-3">
              {edit ? (
                <>
                  <Field data-disabled={save.isPending} data-invalid={over || undefined} className="gap-1.5">
                    <div className="flex min-h-8 flex-wrap items-center gap-2">
                      <FieldLabel htmlFor="personal-memory-content">个人记忆内容（Markdown）</FieldLabel>
                      {chars >= 8500 && (
                        <span className={cn('ml-auto text-xs', over ? 'text-danger' : 'text-muted-foreground')}>
                          {chars} / {PERSONAL_MEMORY_MAX_CHARS}
                        </span>
                      )}
                    </div>
                    <SourceEditor
                      id="personal-memory-content"
                      value={edit.draft}
                      language="markdown"
                      aria-label="个人记忆内容（Markdown）"
                      aria-invalid={over}
                      disabled={pending || !canWrite}
                      onChange={(next) => {
                        setSaved(false);
                        setEdit((e) => (e ? { ...e, draft: next, conflict: false } : null));
                      }}
                      className="min-h-96 [&_.cm-editor]:h-full"
                    />
                  </Field>
                  {over && <FieldError>超出 {chars - PERSONAL_MEMORY_MAX_CHARS} 个字符，请精简后再保存。</FieldError>}
                  {edit.conflict && (
                    <P.PageNote
                      tone="danger"
                      title="个人记忆已被其他编辑更新，当前草稿已保留。"
                      action={
                        <Button variant="outline" size="sm" onClick={requestReload}>
                          重新加载
                        </Button>
                      }
                    />
                  )}
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={save.isPending}
                      onClick={() => (dirty ? setConfirm('cancel') : exit())}
                    >
                      取消
                    </Button>
                    <Button
                      size="sm"
                      onClick={submit}
                      disabled={!dirty || over || save.isPending || !canWrite}
                      aria-busy={save.isPending}
                    >
                      {save.isPending ? '保存中…' : '保存'}
                    </Button>
                  </div>
                </>
              ) : !content.trim() ? (
                <EmptyState
                  variant="stage"
                  scale="section"
                  specimen="memory"
                  title="建立你的个人记忆"
                  description="记录偏好、背景与长期上下文，后续每轮对话都会自动带入。"
                  action={
                    canWrite ? (
                      <Button ref={trigger} onClick={begin}>
                        自己填写
                      </Button>
                    ) : undefined
                  }
                  secondaryAction={
                    canReview ? (
                      <Link
                        to="/personal/reviews"
                        search={{ create: true }}
                        className={buttonVariants({ variant: 'outline' })}
                      >
                        从对话整理
                      </Link>
                    ) : undefined
                  }
                />
              ) : (
                <div className="min-w-0 max-w-[75ch]">
                  <Markdown text={content} staticContent />
                </div>
              )}
            </section>

            <P.PageSection>
              <Collapsible open={openVer} onOpenChange={setOpenVer}>
                <CollapsibleTrigger
                  render={<Button variant="plain" size="none" className="justify-start" aria-label="版本历史" />}
                >
                  <span className="inline-flex h-7 items-center gap-1 rounded-lg text-sm text-fg group-hover/button:bg-hover">
                    <ChevronRight
                      className={cn('size-3.5 transition-transform duration-150 ease-out-soft', openVer && 'rotate-90')}
                      aria-hidden="true"
                    />
                    版本历史{count > 0 ? `（${count}）` : ''}
                  </span>
                </CollapsibleTrigger>
                <CollapsibleContent animated>
                  <aside aria-label="个人记忆版本" className="flex min-w-0 flex-col gap-2 pt-2">
                    <MemoryVersionList
                      personal
                      versions={versions}
                      canWrite={canWrite}
                      dirty={dirty}
                      pending={pending}
                      emptyTitle="保存修改后会自动记录版本历史"
                      onReload={requestReload}
                      onRollback={async (c) => {
                        await rollback.mutateAsync(c.id);
                        exit();
                        toastSuccess('已回滚这次保存');
                        await memory.refetch();
                      }}
                    />
                  </aside>
                </CollapsibleContent>
              </Collapsible>
            </P.PageSection>
          </div>
        )}
      </P.PageBody>
      <ConfirmDialog
        open={modal !== null}
        onClose={() => {
          if (confirm) {
            setConfirm(null);
            setReloadErr(null);
          } else blocker.reset?.();
        }}
        {...CONFIRM_COPY[modal ?? 'cancel']}
        confirmDisabled={modal === 'leave' ? pending : false}
        onConfirm={async () => {
          if (modal === 'reload') return reload();
          setEdit(null);
          if (modal === 'leave') blocker.proceed();
          else restore.current = true;
        }}
        {...(modal === 'reload' ? { onError: (e: unknown) => setReloadErr(errorMessage(e)) } : {})}
      >
        {modal === 'reload' && reloadErr && <FieldError>{reloadErr}</FieldError>}
      </ConfirmDialog>
    </P.Page>
  );
}
