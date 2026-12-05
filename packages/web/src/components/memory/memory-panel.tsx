import {
  memoryFileNameSchema,
  outputStyleInputSchema,
  ruleInputSchema,
  validateMemoryContent,
} from '@agentport/shared';
import { type UseQueryResult, useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, FileText, Plus, Sparkles } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Controller, type UseFormReturn } from 'react-hook-form';
import { z } from 'zod';
import { api } from '../../lib/api.js';
import { type MemoryView, memoryViews } from '../../lib/detail-tabs.js';
import { withFieldMessages } from '../../lib/form.js';
import {
  agentMemoryFileQuery,
  agentMemoryQuery,
  agentOutputStylesQuery,
  agentRulesQuery,
  memoryVersionsQuery,
  useDeleteAgentMemoryFile,
  useDeleteAgentOutputStyle,
  useDeleteAgentRule,
  useRollbackMemoryChange,
  useUnselectAgentOutputStyle,
  useWriteAgentMemoryFile,
  useWriteAgentOutputStyle,
  useWriteAgentRule,
} from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useEditStateNotify } from '../../lib/use-edit-state-notify.js';
import { ConfirmDialog } from '../confirm-dialog.js';
import { FormField } from '../form-dialog.js';
import { MarkdownFileCrudPanel } from '../markdown-file-crud-panel.js';
import { EmptyState, ErrorState, LoadingState } from '../states.js';
import { Button, buttonVariants } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { Field, FieldLabel } from '../ui/field.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs.js';
import { MemoryOverview, MemoryPolicyPanel } from './memory-overview-policy.js';
import { MemoryVersionList } from './memory-versions.js';

type PanelProps = {
  agentId: string;
  canWrite?: boolean;
  onDirtyChange?: ((dirty: boolean) => void) | undefined;
  onPendingChange?: ((pending: boolean) => void) | undefined;
};

const maxMsg = (n: number) => ({ tooBig: `最多 ${n} 个字符，请精简后再保存` });
const toMd = (v: string) => {
  const t = v.trim();
  return t.endsWith('.md') ? t : `${t}.md`;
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

const styleShape = outputStyleInputSchema.shape;
const styleSchema = z.object({
  slug: withFieldMessages(z.string().trim(), styleShape.slug, {
    tooSmall: '请填写风格 slug',
    ...maxMsg(64),
  }),
  description: withFieldMessages(z.string(), styleShape.description.unwrap(), maxMsg(500)),
  keepCodingInstructions: styleShape.keepCodingInstructions.unwrap(),
  body: withFieldMessages(z.string(), styleShape.body.unwrap(), maxMsg(50000)),
});

const ruleShape = ruleInputSchema.shape;
const ruleSchema = z.object({
  slug: withFieldMessages(z.string().trim(), ruleShape.slug, {
    tooSmall: '请填写规则 slug',
    ...maxMsg(64),
  }),
  globs: withFieldMessages(z.string(), ruleShape.globs.unwrap(), maxMsg(1000)),
  content: withFieldMessages(z.string(), ruleShape.content.unwrap(), maxMsg(100000)),
});

const memSchemaOf = (existing: readonly string[]) =>
  z.object({ name: z.string(), content: z.string() }).superRefine((v, ctx) => {
    if (!v.name.trim()) {
      ctx.addIssue({ code: 'custom', path: ['name'], message: '请填写记忆文件名' });
      return;
    }
    const name = toMd(v.name);
    const r = memoryFileNameSchema.safeParse(name);
    if (!r.success) {
      ctx.addIssue({
        code: 'custom',
        path: ['name'],
        message: r.error.issues[0]?.message ?? '记忆文件名非法',
      });
      return;
    }
    if (existing.includes(name)) {
      ctx.addIssue({
        code: 'custom',
        path: ['name'],
        message: '同名记忆文件已存在，请换一个名字。',
      });
    }
    const problem = validateMemoryContent(name, v.content);
    if (problem !== null) ctx.addIssue({ code: 'custom', path: ['content'], message: problem });
  });

function MemoryFileSync(p: {
  agentId: string;
  currentKey: string | null;
  creating: boolean;
  disabled: boolean;
  form: UseFormReturn<
    { name: string; content: string },
    unknown,
    { name: string; content: string }
  >;
  onActive: (n: string | null) => void;
  onLoading: (v: boolean) => void;
}) {
  const file = useQuery({
    ...agentMemoryFileQuery(p.agentId, p.currentKey ?? ''),
    enabled: !p.creating && p.currentKey !== null,
  });
  const synced = useRef<string | null>(null);
  useEffect(
    () => p.onActive(p.creating ? null : p.currentKey),
    [p.creating, p.currentKey, p.onActive],
  );
  useEffect(
    () => p.onLoading(Boolean(!p.creating && p.currentKey && file.isPending)),
    [p.creating, p.currentKey, file.isPending, p.onLoading],
  );
  useEffect(() => {
    if (p.creating || !p.currentKey || file.data === undefined) return;
    const tok = `${p.currentKey}\0${file.data.content}`;
    if (p.form.formState.isDirty || synced.current === tok) return;
    synced.current = tok;
    p.form.reset({ name: p.currentKey, content: file.data.content });
  }, [p.creating, p.currentKey, file.data, p.form]);
  if (p.creating) {
    return (
      <FormField
        control={p.form.control}
        name="name"
        label="记忆文件名"
        placeholder="主题.md"
        mono
        disabled={p.disabled}
        className="gap-1.5"
      />
    );
  }
  if (file.isPending) return <LoadingState rows={2} />;
  return file.isError ? (
    <ErrorState error={file.error} onRetry={() => void file.refetch()} />
  ) : null;
}

function MemoryFilesPanel(p: PanelProps) {
  const canWrite = p.canWrite ?? true;
  const client = useQueryClient();
  const memory = useQuery(agentMemoryQuery(p.agentId));
  const save = useWriteAgentMemoryFile(p.agentId);
  const remove = useDeleteAgentMemoryFile(p.agentId);
  const rollback = useRollbackMemoryChange();
  const [active, setActive] = useState<string | null>(null);
  const [editorDirty, setEditorDirty] = useState(false);
  const [fileLoading, setFileLoading] = useState(false);

  const versions = useQuery(
    memoryVersionsQuery(
      { kind: 'agent_memory', agentId: p.agentId, name: active ?? '' },
      active !== null,
    ),
  );
  const files = memory.data?.files ?? [];
  const schema = useMemo(
    () => memSchemaOf(files.map((f) => f.name).filter((n) => n !== active)),
    [files, active],
  );
  const onDirty = useCallback(
    (d: boolean) => {
      setEditorDirty(d);
      p.onDirtyChange?.(d);
    },
    [p.onDirtyChange],
  );
  const reviewHref = `/personal/reviews?${new URLSearchParams({ agent: p.agentId }).toString()}`;

  if (memory.isPending) return <LoadingState rows={4} />;
  if (!memory.data)
    return <ErrorState error={memory.error} onRetry={() => void memory.refetch()} />;
  if (!memory.data.initialized && (canWrite || files.length === 0)) {
    return (
      <div className="flex flex-col gap-4">
        <div className="flex justify-end">
          <a href={reviewHref} className="text-sm text-link underline underline-offset-4">
            记忆提案
          </a>
        </div>
        <EmptyState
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
                    { name: 'MEMORY.md', content: '' },
                    { onSuccess: () => toastSuccess('已创建 MEMORY.md'), onError: toastError },
                  )
                }
              >
                <Plus data-icon="inline-start" aria-hidden="true" /> 初始化 MEMORY.md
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
        <a href={reviewHref} className="text-sm text-link underline underline-offset-4">
          记忆提案
        </a>
        <a
          href={api.agentMemoryDownloadUrl(p.agentId)}
          download
          className={buttonVariants({ variant: 'outline' })}
        >
          <Download data-icon="inline-start" aria-hidden="true" />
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
          content:
            client.getQueryData(agentMemoryFileQuery(p.agentId, f.key).queryKey)?.content ?? '',
        })}
        onSave={async (v, { creating, current }) => {
          const s = await save.mutateAsync({
            name: creating ? toMd(v.name) : (current?.key ?? toMd(v.name)),
            content: v.content,
          });
          return { key: s.name, label: s.name };
        }}
        onDelete={(f) => remove.mutateAsync(f.key)}
        deleteConfirm={(f) => ({
          title: '删除记忆文件',
          description: `将删除「${f.key}」，并记入版本账本。`,
        })}
        renderFields={(form, ctx) => (
          <MemoryFileSync
            agentId={p.agentId}
            currentKey={ctx.current?.key ?? null}
            creating={ctx.creating}
            disabled={ctx.disabled}
            form={form}
            onActive={setActive}
            onLoading={setFileLoading}
          />
        )}
        emptyState={{
          variant: 'idle',
          scale: 'panel',
          icon: <FileText className="size-5" aria-hidden="true" />,
          title: '选择左侧记忆文件查看或编辑',
          description: 'MEMORY.md 作为索引，跨会话保留长期记忆。',
        }}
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
              await client.invalidateQueries({
                queryKey: agentMemoryFileQuery(p.agentId, active).queryKey,
              });
              toastSuccess('已回滚这次变更');
              await versions.refetch();
            }}
          />
        </section>
      )}
    </div>
  );
}

export function OutputStylesPanel(p: PanelProps) {
  const styles = useQuery(agentOutputStylesQuery(p.agentId));
  const save = useWriteAgentOutputStyle(p.agentId);
  const unselect = useUnselectAgentOutputStyle(p.agentId);
  const remove = useDeleteAgentOutputStyle(p.agentId);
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
      onSave={async (v, { creating, current }) =>
        toItem(
          await save.mutateAsync({ ...v, slug: creating ? v.slug : (current?.slug ?? v.slug) }),
        )
      }
      onDelete={(s) => remove.mutateAsync(s.slug)}
      deleteConfirm={(s) => ({
        title: '删除输出风格',
        description: `将删除「${s.slug}」，此操作不可撤销。`,
      })}
      headerActions={(it, disabled) =>
        it.isSelected ? (
          <Button
            type="button"
            variant="outline"
            disabled={disabled}
            onClick={() =>
              unselect.mutate(it.slug, {
                onSuccess: () => toastSuccess('已取消启用'),
                onError: toastError,
              })
            }
          >
            取消启用
          </Button>
        ) : null
      }
      renderFields={(form, { creating, disabled }) => (
        <>
          <FormField
            control={form.control}
            name="slug"
            label="风格 slug"
            placeholder="风格 slug，如 concise"
            mono
            disabled={!creating || disabled}
            className="gap-1.5"
          />
          <FormField
            control={form.control}
            name="description"
            label="风格描述"
            placeholder="描述"
            disabled={disabled}
            className="gap-1.5"
          />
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
      )}
      emptyState={{
        variant: 'idle',
        scale: 'panel',
        icon: <Sparkles className="size-5" aria-hidden="true" />,
        title: '选择左侧风格查看或编辑',
        description: '启用后会替换专家默认的输出风格。',
      }}
    />
  );
}

export function RulesPanel(p: PanelProps) {
  const rules = useQuery(agentRulesQuery(p.agentId));
  const save = useWriteAgentRule(p.agentId);
  const remove = useDeleteAgentRule(p.agentId);
  const toItem = (r: NonNullable<typeof rules.data>[number]) => ({
    ...r,
    key: r.slug,
    label: r.slug,
  });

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
      onSave={async (v, { creating, current }) =>
        toItem(
          await save.mutateAsync({ ...v, slug: creating ? v.slug : (current?.slug ?? v.slug) }),
        )
      }
      onDelete={(r) => remove.mutateAsync(r.slug)}
      deleteConfirm={(r) => ({
        title: '删除规则？',
        description: `将删除「${r.slug}」，此操作不可撤销。`,
      })}
      renderFields={(form, { creating, disabled }) => (
        <>
          {creating && (
            <FormField
              control={form.control}
              name="slug"
              label="规则 slug"
              placeholder="no-console"
              mono
              disabled={disabled}
              className="gap-1.5"
            />
          )}
          <FormField
            control={form.control}
            name="globs"
            label="路径作用域（可选）"
            placeholder="src/**/*.ts, docs/**"
            mono
            disabled={disabled}
            className="gap-1.5"
          />
        </>
      )}
      emptyState={{
        variant: 'idle',
        scale: 'panel',
        icon: <FileText className="size-5" aria-hidden="true" />,
        title: '选择左侧规则查看或编辑',
        description: '规则会写入 .claude/rules/，按路径作用域在运行期自动加载。',
      }}
    />
  );
}

export function MemoryPanel(
  p: PanelProps & {
    view?: MemoryView | undefined;
    onViewChange?: ((next: MemoryView) => void) | undefined;
  },
) {
  const [localView, setLocalView] = useState<MemoryView>('overview');
  const view = p.view ?? localView;
  const [fState, setFState] = useState({ d: false, p: false });
  const [pState, setPState] = useState({ d: false, p: false });
  const [nextView, setNextView] = useState<MemoryView | null>(null);
  const dirty = fState.d || pState.d;
  const pending = fState.p || pState.p;
  useEditStateNotify(dirty, pending, p.onDirtyChange, p.onPendingChange);

  const applyView = (n: MemoryView) => {
    setLocalView(n);
    p.onViewChange?.(n);
  };
  const switchView = (n: MemoryView) => {
    if (n === view || pending) return;
    if (dirty) setNextView(n);
    else applyView(n);
  };

  return (
    <div className="flex flex-col gap-4">
      <Tabs
        className="gap-4"
        value={view}
        onValueChange={(n) =>
          (n === 'overview' || n === 'files' || n === 'policy') && switchView(n)
        }
      >
        <TabsList aria-label="专家记忆视图">
          {memoryViews.map((it) => (
            <TabsTrigger
              key={it.id}
              value={it.id}
              aria-disabled={pending}
              title={pending ? '正在保存，稍后可切换' : undefined}
              className={
                pending ? 'cursor-not-allowed aria-disabled:pointer-events-auto' : undefined
              }
            >
              {it.label}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="overview">
          <MemoryOverview agentId={p.agentId} onOpenFiles={() => switchView('files')} />
        </TabsContent>
        <TabsContent value="files">
          <MemoryFilesPanel
            agentId={p.agentId}
            canWrite={p.canWrite ?? true}
            onDirtyChange={(d) => setFState((s) => ({ ...s, d }))}
            onPendingChange={(v) => setFState((s) => ({ ...s, p: v }))}
          />
        </TabsContent>
        <TabsContent value="policy">
          <MemoryPolicyPanel
            agentId={p.agentId}
            canWrite={p.canWrite ?? true}
            onDirtyChange={(d) => setPState((s) => ({ ...s, d }))}
            onPendingChange={(v) => setPState((s) => ({ ...s, p: v }))}
          />
        </TabsContent>
      </Tabs>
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
