import {
  type MemoryChange,
  memoryFileNameSchema,
  outputStyleInputSchema,
  ruleInputSchema,
  validateMemoryContent,
} from '@agentport/shared';
import { useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import * as L from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Controller, type FieldValues, type UseFormReturn, useFormState } from 'react-hook-form';
import { z } from 'zod';

import { api, errorMessage } from '../../lib/api.js';
import { type MemoryView, memoryViews } from '../../lib/detail-tabs.js';
import { formatDateTime } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useEditStateNotify } from '../../lib/use-edit-state-notify.js';
import { CodeBlock } from '../code-block.js';
import { ConfirmDialog } from '../confirm-dialog.js';
import { DialogShell } from '../dialog-shell.js';
import { FormField } from '../form-dialog.js';
import { MarkdownFileCrudPanel } from '../markdown-file-crud-panel.js';
import * as St from '../states.js';
import { Button, buttonVariants } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { Dialog } from '../ui/dialog.js';
import { Field, FieldLabel } from '../ui/field.js';
import * as TabsUI from '../ui/tabs.js';
import { MemoryOverview, MemoryPolicyPanel } from './memory-overview-policy.js';

type PanelProps = {
  agentId: string;
  canWrite?: boolean;
  onDirtyChange?: ((dirty: boolean) => void) | undefined;
  onPendingChange?: ((pending: boolean) => void) | undefined;
};

export const toMd = (v: string) => {
  const s = v.trim().replace(/^\.\//, '');
  return s.endsWith('.md') ? s : `${s}.md`;
};

const qProps = (q: UseQueryResult<unknown>, p: PanelProps) => ({
  isPending: q.isPending,
  isError: q.isError,
  error: q.error,
  onRetry: () => void q.refetch(),
  canWrite: p.canWrite ?? true,
  onDirtyChange: p.onDirtyChange,
  onPendingChange: p.onPendingChange,
});
const panelEmpty = (icon: ReactNode, title: string, description: string) => ({
  variant: 'idle' as const,
  scale: 'panel' as const,
  icon,
  title,
  description,
});
const slugSave = <T extends { slug: string }>(v: T, creating: boolean, current?: { slug: string } | null) => ({
  ...v,
  slug: creating ? v.slug : (current?.slug ?? v.slug),
});

const styleSchema = z.object({
  slug: outputStyleInputSchema.shape.slug,
  description: outputStyleInputSchema.shape.description.unwrap(),
  keepCodingInstructions: outputStyleInputSchema.shape.keepCodingInstructions.unwrap(),
  body: outputStyleInputSchema.shape.body.unwrap(),
});
const ruleSchema = z.object({
  slug: ruleInputSchema.shape.slug,
  globs: ruleInputSchema.shape.globs.unwrap(),
  content: ruleInputSchema.shape.content.unwrap(),
});
const memSchemaOf = (existing: readonly string[]) =>
  z.object({ name: z.string(), content: z.string() }).superRefine((v, ctx) => {
    const add = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
    if (!v.name.trim()) return add('name', '请填写记忆文件名');
    const name = toMd(v.name);
    const r = memoryFileNameSchema.safeParse(name);
    if (!r.success) return add('name', r.error.issues[0]?.message ?? '记忆文件名非法');
    if (existing.includes(name)) add('name', '同名记忆文件已存在，请换一个名字。');
    const problem = validateMemoryContent(name, v.content);
    if (problem !== null) add('content', problem);
  });

function changeMeta(c: MemoryChange, name?: string, personal = false) {
  const same = !name || c.target.kind !== 'agent_memory' || c.target.name === name;
  const content = (same ? c.after.content : c.after.index?.content) ?? '';
  let preview = content.trim().split('\n')[0] ?? '';
  if (!same) {
    const prev = new Set((c.before.index?.content ?? '').split('\n'));
    preview = (content.split('\n').find((l) => l.trim() && !prev.has(l)) ?? preview).trim();
  }
  const idxDiff = (c.before.index?.content ?? null) !== (c.after.index?.content ?? null);
  const ts = formatDateTime(c.createdAt);
  let desc = `将撤销 ${ts} 的这次${personal ? '保存，恢复到它保存前的内容。' : '变更：恢复此前的保存内容。'}`;
  const files = [{ key: 't', label: '变更后内容', content: c.after.content }];
  if (!personal && c.target.kind === 'agent_memory') {
    const [n, isIdx] = [c.target.name, c.target.name === 'MEMORY.md'];
    const idx = idxDiff ? '，并恢复此前的 MEMORY.md 索引' : '';
    const act =
      c.before.content === null && c.after.content !== null
        ? isIdx
          ? '删除新建的 MEMORY.md。'
          : `删除新建的主题「${n}」${idx}。`
        : `恢复「${n}」此前的正文${idx}。`;
    desc = `将撤销 ${ts} 的这次变更：${act}`;
    files[0] = { key: n, label: isIdx ? 'MEMORY.md' : `主题「${n}」正文`, content: c.after.content };
    if (!isIdx && idxDiff)
      files.push({ key: 'MEMORY.md', label: 'MEMORY.md 索引', content: c.after.index?.content ?? null });
  }
  return { ts, content, preview: preview || '空内容', desc, files };
}

export function MemoryVersionList(p: {
  versions: UseQueryResult<{ items: MemoryChange[]; nextCursor: string | null }>;
  name?: string;
  personal?: boolean;
  canWrite: boolean;
  dirty: boolean;
  pending: boolean;
  emptyTitle: string;
  onRollback: (change: MemoryChange) => Promise<void>;
  onReload?: () => void;
}) {
  const personal = p.personal ?? false;
  const [viewing, setViewing] = useState<MemoryChange | null>(null);
  const [target, setTarget] = useState<MemoryChange | null>(null);
  const [error, setError] = useState<string | null>(null);
  const items = p.versions.data?.items;
  const rbTitle = !p.canWrite ? '没有修改个人记忆的权限' : p.dirty ? '先保存或放弃当前草稿再回滚' : undefined;

  return (
    <>
      {p.versions.isPending && <St.LoadingState rows={3} />}
      {p.versions.isError && <St.ErrorState error={p.versions.error} onRetry={() => void p.versions.refetch()} />}
      {items?.length === 0 && (
        <St.EmptyState
          variant="idle"
          scale="inline"
          icon={<L.History className="size-4" aria-hidden="true" />}
          title={p.emptyTitle}
        />
      )}
      {items && items.length > 0 && (
        <ul className="divide-y border-y">
          {items.map((c) => {
            const m = changeMeta(c, p.name, personal);
            return (
              <li key={c.id} className="flex items-start gap-2 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="text-sm text-fg">{m.ts}</div>
                  <div className="truncate text-xs text-muted-foreground" title={m.content}>
                    {m.preview}
                  </div>
                  {c.reversesChangeId && <div className="text-2xs text-muted-foreground">回滚记录</div>}
                </div>
                {!personal && (
                  <Button variant="outline" size="sm" onClick={() => setViewing(c)}>
                    查看
                  </Button>
                )}
                {(personal || p.canWrite) && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={p.pending || p.dirty || !p.canWrite}
                    title={rbTitle}
                    aria-describedby={!personal && p.dirty ? 'memory-rollback-blocked' : undefined}
                    aria-label={`回滚 ${m.ts} 的${personal ? '保存' : '变更'}`}
                    onClick={() => (setError(null), setTarget(c))}
                  >
                    <L.RotateCcw data-icon="inline-start" aria-hidden="true" />
                    回滚
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {error && (
        <div role="alert" className="text-sm text-danger">
          {error}
          {p.onReload && (
            <Button variant="link" size="sm" onClick={p.onReload}>
              重新加载
            </Button>
          )}
        </div>
      )}
      {!personal && (
        <Dialog open={viewing !== null} onOpenChange={(o) => !o && setViewing(null)}>
          <DialogShell
            title={`${p.name ?? ''} 版本`}
            className="max-w-2xl"
            footer={
              <div className="flex justify-end">
                <Button variant="outline" onClick={() => setViewing(null)}>
                  关闭
                </Button>
              </div>
            }
          >
            {viewing && (
              <div className="flex flex-col gap-3">
                <p className="text-sm text-muted-foreground">{formatDateTime(viewing.createdAt)}</p>
                {changeMeta(viewing, p.name).files.map((f) => (
                  <div key={f.key} className="flex min-w-0 flex-col gap-1.5">
                    <h3 className="text-sm font-medium text-fg">{f.label}</h3>
                    <CodeBlock code={f.content ?? ''} maxHeight="24rem" copyable={false} className="min-w-0" />
                  </div>
                ))}
              </div>
            )}
          </DialogShell>
        </Dialog>
      )}
      <ConfirmDialog
        open={target !== null}
        onClose={() => setTarget(null)}
        confirmLabel="回滚"
        confirmDisabled={p.pending || p.dirty}
        title={personal ? '回滚这次保存？' : '回滚这次变更？'}
        description={target ? changeMeta(target, p.name, personal).desc : ''}
        onConfirm={async () => {
          if (!target) return;
          try {
            await p.onRollback(target);
            setError(null);
          } catch (e) {
            setError(errorMessage(e));
          }
        }}
      />
    </>
  );
}

function MemoryFileSync({
  agentId,
  currentKey,
  creating,
  disabled,
  form,
  onActive,
  onLoading,
  onLoaded,
}: {
  agentId: string;
  currentKey: string | null;
  creating: boolean;
  disabled: boolean;
  form: UseFormReturn<{ name: string; content: string }, unknown, { name: string; content: string }>;
  onActive: (n: string | null) => void;
  onLoading: (v: boolean) => void;
  onLoaded: (name: string, content: string) => void;
}) {
  const file = useQuery({
    ...Q.agentMemoryFileQuery(agentId, currentKey ?? ''),
    enabled: !creating && currentKey !== null,
  });
  const synced = useRef<string | null>(null);
  const { isDirty } = useFormState({ control: form.control });
  useEffect(() => onActive(creating ? null : currentKey), [creating, currentKey, onActive]);
  useEffect(
    () => onLoading(Boolean(!creating && currentKey && file.isPending)),
    [creating, currentKey, file.isPending, onLoading],
  );
  useEffect(() => {
    if (creating || !currentKey) {
      synced.current = null;
      return;
    }
    if (file.data === undefined) return;
    const tok = `${currentKey}\0${file.data.content}`;
    if (isDirty || synced.current === tok) return;
    synced.current = tok;
    form.reset({ name: currentKey, content: file.data.content });
    onLoaded(currentKey, file.data.content);
  }, [creating, currentKey, file.data, form, isDirty, onLoaded]);
  if (creating)
    return (
      <FormField
        control={form.control}
        name="name"
        label="记忆文件名"
        placeholder="主题.md 或 topics/主题.md"
        mono
        disabled={disabled}
        className="gap-1.5"
      />
    );
  if (file.isPending) return <St.LoadingState rows={2} />;
  return file.isError ? <St.ErrorState error={file.error} onRetry={() => void file.refetch()} /> : null;
}

function MemoryFilesPanel(p: PanelProps) {
  const canWrite = p.canWrite ?? true;
  const client = useQueryClient();
  const memory = useQuery(Q.agentMemoryQuery(p.agentId));
  const [save, remove, rollback] = [
    Q.useWriteAgentMemoryFile(p.agentId),
    Q.useDeleteAgentMemoryFile(p.agentId),
    Q.useRollbackMemoryChange(),
  ];
  const [active, setActive] = useState<string | null>(null);
  const [editorDirty, setEditorDirty] = useState(false);
  const [fileLoading, setFileLoading] = useState(false);
  const versions = useQuery(
    Q.memoryVersionsQuery({ kind: 'agent_memory', agentId: p.agentId, name: active ?? '' }, active !== null),
  );
  const baselines = useRef(new Map<string, string>());
  const { onDirtyChange } = p;
  const files = useMemo(() => memory.data?.files ?? [], [memory.data?.files]);
  const schema = useMemo(() => memSchemaOf(files.map((f) => f.name).filter((n) => n !== active)), [files, active]);
  const onDirty = useCallback((d: boolean) => (setEditorDirty(d), onDirtyChange?.(d)), [onDirtyChange]);
  const onLoaded = useCallback((name: string, content: string) => {
    baselines.current.set(name, content);
  }, []);
  const reviewLink = (
    <a
      href={`/personal/reviews?${new URLSearchParams({ agent: p.agentId }).toString()}`}
      className="text-sm text-link underline underline-offset-4"
    >
      记忆提案
    </a>
  );

  if (memory.isPending) return <St.LoadingState rows={4} />;
  if (!memory.data) return <St.ErrorState error={memory.error} onRetry={() => void memory.refetch()} />;
  if (!memory.data.initialized && (canWrite || !files.length)) {
    return (
      <div className="flex flex-col gap-4">
        <div className="flex justify-end">{reviewLink}</div>
        <St.EmptyState
          variant="stage"
          scale="section"
          specimen="memory"
          title={canWrite ? '初始化记忆' : '尚未初始化记忆'}
          description="MEMORY.md 作为索引，跨会话保留这位专家的长期记忆。"
          action={
            canWrite ? (
              <Button
                disabled={save.isPending}
                aria-busy={save.isPending}
                onClick={() =>
                  save.mutate(
                    { name: 'MEMORY.md', content: '', before: null },
                    { onSuccess: () => toastSuccess('已创建 MEMORY.md'), onError: toastError },
                  )
                }
              >
                <L.Plus data-icon="inline-start" aria-hidden="true" /> 初始化 MEMORY.md
              </Button>
            ) : undefined
          }
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-end gap-3">
        {reviewLink}
        <a href={api.agentMemoryDownloadUrl(p.agentId)} download className={buttonVariants({ variant: 'outline' })}>
          <L.Download data-icon="inline-start" aria-hidden="true" />
          下载记忆
        </a>
      </div>
      <MarkdownFileCrudPanel
        {...qProps(memory, { ...p, onDirtyChange: onDirty })}
        items={files.map((f) => ({ key: f.name, label: f.name }))}
        preferredKey="MEMORY.md"
        extraPending={fileLoading || rollback.isPending}
        entityLabel="记忆文件"
        createLabel="新建记忆文件"
        saveLabel="记忆保存"
        contentField="content"
        contentLabel={active ? `${active} 内容` : '记忆内容'}
        schema={schema}
        emptyValues={{ name: '', content: '' }}
        toFormValues={(f) => ({
          name: f.key,
          content: client.getQueryData(Q.agentMemoryFileQuery(p.agentId, f.key).queryKey)?.content ?? '',
        })}
        onSave={async (v, { creating, current }) => {
          const name = creating ? toMd(v.name) : (current?.key ?? toMd(v.name));
          const before = creating
            ? null
            : (baselines.current.get(name) ??
              client.getQueryData(Q.agentMemoryFileQuery(p.agentId, name).queryKey)?.content);
          const s = await save.mutateAsync({
            name,
            content: v.content,
            ...(before !== undefined && { before }),
          });
          baselines.current.set(s.name, s.content);
          return { key: s.name, label: s.name };
        }}
        onDelete={async (f) => {
          const before =
            baselines.current.get(f.key) ??
            client.getQueryData(Q.agentMemoryFileQuery(p.agentId, f.key).queryKey)?.content;
          await remove.mutateAsync({ name: f.key, ...(before !== undefined && { before }) });
          baselines.current.delete(f.key);
        }}
        deleteConfirm={(f) => ({ title: '删除记忆文件', description: `将删除「${f.key}」，并记入版本账本。` })}
        renderFields={(form, ctx) => (
          <MemoryFileSync
            agentId={p.agentId}
            currentKey={ctx.current?.key ?? null}
            creating={ctx.creating}
            disabled={ctx.disabled}
            form={form}
            onActive={setActive}
            onLoading={setFileLoading}
            onLoaded={onLoaded}
          />
        )}
        emptyState={panelEmpty(
          <L.FileText className="size-5" aria-hidden="true" />,
          '选择左侧记忆文件查看或编辑',
          'MEMORY.md 作为索引，跨会话保留长期记忆。',
        )}
      />
      {active && (
        <section aria-label={`${active} 版本`} className="flex flex-col gap-2 border-t pt-3">
          <h3 className="text-sm font-medium text-fg">{active} 版本</h3>
          {editorDirty && (
            <p id="memory-rollback-blocked" className="text-xs text-muted-foreground">
              先保存或放弃当前草稿再回滚。
            </p>
          )}
          <MemoryVersionList
            versions={versions}
            name={active}
            canWrite={canWrite}
            dirty={editorDirty}
            pending={rollback.isPending || save.isPending}
            emptyTitle="保存后会记录版本"
            onRollback={async (c) => {
              await rollback.mutateAsync(c.id);
              await client.invalidateQueries({ queryKey: Q.agentMemoryFileQuery(p.agentId, active).queryKey });
              toastSuccess('已回滚这次变更');
              await versions.refetch();
            }}
          />
        </section>
      )}
    </div>
  );
}

const mkField =
  <T extends FieldValues>(form: UseFormReturn<T, unknown, T>) =>
  (name: keyof T & string, label: string, placeholder: string, disabled: boolean, mono = false) => (
    <FormField
      control={form.control}
      name={name as never}
      label={label}
      placeholder={placeholder}
      mono={mono}
      disabled={disabled}
      className="gap-1.5"
    />
  );

export function OutputStylesPanel(p: PanelProps) {
  const styles = useQuery(Q.agentOutputStylesQuery(p.agentId));
  const [save, unselect, remove] = [
    Q.useWriteAgentOutputStyle(p.agentId),
    Q.useUnselectAgentOutputStyle(p.agentId),
    Q.useDeleteAgentOutputStyle(p.agentId),
  ];
  const toItem = (s: NonNullable<typeof styles.data>[number]) => ({
    ...s,
    key: s.slug,
    label: s.slug,
    badge: s.isSelected ? '已启用' : undefined,
  });

  return (
    <MarkdownFileCrudPanel
      {...qProps(styles, p)}
      items={styles.data?.map(toItem)}
      extraPending={unselect.isPending}
      entityLabel="输出风格"
      createLabel="新建风格"
      saveLabel="风格保存"
      contentLabel="风格内容"
      contentField="body"
      schema={styleSchema}
      emptyValues={{ slug: '', description: '', keepCodingInstructions: false, body: '' }}
      toFormValues={({ slug, description, keepCodingInstructions, body }) => ({
        slug,
        description,
        keepCodingInstructions,
        body,
      })}
      onSave={async (v, { creating, current }) => toItem(await save.mutateAsync(slugSave(v, creating, current)))}
      onDelete={(s) => remove.mutateAsync(s.slug)}
      deleteConfirm={(s) => ({ title: '删除输出风格', description: `将删除「${s.slug}」，此操作不可撤销。` })}
      headerActions={(it, disabled) =>
        it.isSelected ? (
          <Button
            type="button"
            variant="outline"
            disabled={disabled}
            onClick={() =>
              unselect.mutate(it.slug, { onSuccess: () => toastSuccess('已取消启用'), onError: toastError })
            }
          >
            取消启用
          </Button>
        ) : null
      }
      renderFields={(form, { creating, disabled }) => {
        const f = mkField(form);
        return (
          <>
            {f('slug', '风格 slug', '风格 slug，如 concise', !creating || disabled, true)}
            {f('description', '风格描述', '描述', disabled)}
            <Field orientation="horizontal" data-disabled={disabled}>
              <Controller
                control={form.control}
                name="keepCodingInstructions"
                render={({ field }) => (
                  <Checkbox
                    id="output-style-keep-coding"
                    checked={field.value}
                    disabled={disabled}
                    onCheckedChange={field.onChange}
                  />
                )}
              />
              <FieldLabel htmlFor="output-style-keep-coding">保留编码指令</FieldLabel>
            </Field>
          </>
        );
      }}
      emptyState={panelEmpty(
        <L.Sparkles className="size-5" aria-hidden="true" />,
        '选择左侧风格查看或编辑',
        '启用后会替换专家默认的输出风格。',
      )}
    />
  );
}

export function RulesPanel(p: PanelProps) {
  const rules = useQuery(Q.agentRulesQuery(p.agentId));
  const [save, remove] = [Q.useWriteAgentRule(p.agentId), Q.useDeleteAgentRule(p.agentId)];
  const toItem = (r: NonNullable<typeof rules.data>[number]) => ({ ...r, key: r.slug, label: r.slug });

  return (
    <MarkdownFileCrudPanel
      {...qProps(rules, p)}
      items={rules.data?.map(toItem)}
      entityLabel="规则"
      createLabel="新建规则"
      saveLabel="保存规则"
      contentLabel="规则内容（Markdown）"
      contentField="content"
      schema={ruleSchema}
      emptyValues={{ slug: '', globs: '', content: '' }}
      toFormValues={({ slug, globs, content }) => ({ slug, globs, content })}
      onSave={async (v, { creating, current, loaded }) => {
        const before = creating ? null : (loaded ?? current)?.content;
        return toItem(
          await save.mutateAsync({
            ...slugSave(v, creating, current),
            ...(before !== undefined && { before }),
          }),
        );
      }}
      onDelete={(r, { loaded }) => remove.mutateAsync({ slug: r.slug, before: (loaded ?? r).content })}
      deleteConfirm={(r) => ({ title: '删除规则？', description: `将删除「${r.slug}」，此操作不可撤销。` })}
      renderFields={(form, { creating, disabled }) => {
        const f = mkField(form);
        return (
          <>
            {creating && f('slug', '规则 slug', 'no-console', disabled, true)}
            {f('globs', '路径作用域（可选）', 'src/**/*.ts, docs/**', disabled, true)}
          </>
        );
      }}
      emptyState={panelEmpty(
        <L.FileText className="size-5" aria-hidden="true" />,
        '选择左侧规则查看或编辑',
        '规则会写入 .claude/rules/，按路径作用域在运行期自动加载。',
      )}
    />
  );
}

export function MemoryPanel(
  p: PanelProps & { view?: MemoryView | undefined; onViewChange?: ((next: MemoryView) => void) | undefined },
) {
  const [localView, setLocalView] = useState<MemoryView>('overview');
  const view = p.view ?? localView;
  const [sub, setSub] = useState<{ files: [boolean, boolean]; policy: [boolean, boolean] }>({
    files: [false, false],
    policy: [false, false],
  });
  const [nextView, setNextView] = useState<MemoryView | null>(null);
  const [dirty, pending] = [sub.files[0] || sub.policy[0], sub.files[1] || sub.policy[1]];
  useEditStateNotify(dirty, pending, p.onDirtyChange, p.onPendingChange);

  const applyView = (n: MemoryView) => (setLocalView(n), p.onViewChange?.(n));
  const switchView = (n: MemoryView) => {
    if (n === view || pending) return;
    if (dirty) setNextView(n);
    else applyView(n);
  };
  const bind = (k: 'files' | 'policy') => ({
    agentId: p.agentId,
    canWrite: p.canWrite ?? true,
    onDirtyChange: (d: boolean) => setSub((s) => ({ ...s, [k]: [d, s[k][1]] })),
    onPendingChange: (v: boolean) => setSub((s) => ({ ...s, [k]: [s[k][0], v] })),
  });

  return (
    <div className="flex flex-col gap-4">
      <TabsUI.Tabs
        className="gap-4"
        value={view}
        onValueChange={(n) => (n === 'overview' || n === 'files' || n === 'policy') && switchView(n)}
      >
        <TabsUI.TabsList aria-label="专家记忆视图">
          {memoryViews.map((it) => (
            <TabsUI.TabsTrigger
              key={it.id}
              value={it.id}
              aria-disabled={pending}
              title={pending ? '正在保存，稍后可切换' : undefined}
              className={pending ? 'cursor-not-allowed aria-disabled:pointer-events-auto' : undefined}
            >
              {it.label}
            </TabsUI.TabsTrigger>
          ))}
        </TabsUI.TabsList>
        <TabsUI.TabsContent value="overview">
          <MemoryOverview agentId={p.agentId} onOpenFiles={() => switchView('files')} />
        </TabsUI.TabsContent>
        <TabsUI.TabsContent value="files">
          <MemoryFilesPanel {...bind('files')} />
        </TabsUI.TabsContent>
        <TabsUI.TabsContent value="policy">
          <MemoryPolicyPanel {...bind('policy')} />
        </TabsUI.TabsContent>
      </TabsUI.Tabs>
      <ConfirmDialog
        open={nextView !== null}
        onClose={() => !pending && setNextView(null)}
        title="放弃未保存的修改？"
        description="当前视图还有未保存的内容，切换后会丢失。"
        confirmLabel="放弃并继续"
        confirmDisabled={pending}
        tone="default"
        onConfirm={async () => {
          if (!nextView) return;
          const t = nextView;
          setNextView(null);
          applyView(t);
        }}
      />
    </div>
  );
}
