import { type AgentHookFile, type AgentWorkflow, agentHookFilePathSchema } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Button as PrimitiveButton } from '@ui-sdk/react/button';
import { FileCode, Plus, ShieldAlert, Trash2 } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { errorMessage } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import {
  agentHooksQuery,
  agentWorkflowsQuery,
  useCreateAgentWorkflow,
  useDeleteAgentHookFile,
  useDeleteAgentWorkflow,
  useUpdateAgentWorkflow,
  useWriteAgentHookFile,
  useWriteAgentHooksSettings,
} from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useEditStateNotify } from '../../lib/use-edit-state-notify.js';
import { ConfirmDialog } from '../confirm-dialog.js';
import { FormField } from '../form-fields.js';
import { SplitSidebarLayout } from '../list-scaffold.js';
import { SourceEditor } from '../source-editor.js';
import { EmptyState, ErrorState, LoadingState } from '../states.js';
import { Button } from '../ui/button.js';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '../ui/field.js';
import { Input } from '../ui/input.js';
import { Switch } from '../ui/switch.js';

type ConfirmAction<T> =
  | { type: 'select'; item: T }
  | { type: 'create' }
  | { type: 'delete'; item: T };

function SwitchRow(p: {
  id: string;
  label: string;
  description: string;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <Field className="gap-1.5" data-disabled={p.disabled}>
      <div className="flex items-center gap-2">
        <Switch id={p.id} checked={p.checked} disabled={p.disabled} onCheckedChange={p.onChange} />
        <FieldLabel htmlFor={p.id}>{p.label}</FieldLabel>
      </div>
      <FieldDescription>{p.description}</FieldDescription>
    </Field>
  );
}

function InstructionFileWorkspace<T>(p: {
  items: readonly T[];
  itemKey: (item: T) => string;
  renderItem: (item: T) => {
    title: string;
    subtitle?: string | undefined;
    description?: string | undefined;
  };
  current: T | null;
  selected: string | null;
  creating: boolean;
  dirty: boolean;
  pending: boolean;
  saving: boolean;
  canWrite: boolean;
  copy: {
    create: string;
    emptyTitle: string;
    emptyDesc: string;
    readOnly: string;
    idle: string;
    save: string;
    kindLabel: string;
    discardText: string;
  };
  editorTitle: string;
  editorSubtitle?: string | undefined;
  editorDescription?: string | undefined;
  saveDisabled: boolean;
  deleteAriaLabel?: string | undefined;
  targetName: (item: T) => string;
  onOpen: (item: T) => void;
  onStartCreate: () => void;
  onSave: () => void;
  onDelete: (item: T) => Promise<void>;
  saveError: string | null;
  children: ReactNode;
}) {
  const autoSelected = useRef(false);
  const [confirming, setConfirming] = useState<ConfirmAction<T> | null>(null);
  const onOpenRef = useRef(p.onOpen);
  onOpenRef.current = p.onOpen;

  useEffect(() => {
    if (autoSelected.current) return;
    autoSelected.current = true;
    const first = !p.selected && !p.creating ? p.items[0] : undefined;
    if (first) onOpenRef.current(first);
  }, [p.items, p.selected, p.creating]);

  const locked = p.pending || !p.canWrite;
  const guard = (action: ConfirmAction<T>) => {
    if (p.pending || (action.type !== 'select' && !p.canWrite)) return;
    if (p.dirty || action.type === 'delete') setConfirming(action);
    else if (action.type === 'select') p.onOpen(action.item);
    else p.onStartCreate();
  };

  if (p.items.length === 0 && !p.creating) {
    return (
      <EmptyState
        variant="stage"
        scale="section"
        icon={<FileCode className="size-5" aria-hidden="true" />}
        title={p.copy.emptyTitle}
        description={p.copy.emptyDesc}
        action={
          p.canWrite ? (
            <Button disabled={p.pending} onClick={() => guard({ type: 'create' })}>
              <Plus data-icon="inline-start" /> {p.copy.create}
            </Button>
          ) : undefined
        }
        footer={!p.canWrite ? p.copy.readOnly : undefined}
      />
    );
  }

  const isDel = confirming?.type === 'delete';
  const delName = isDel ? p.targetName(confirming.item) : '';

  return (
    <>
      <SplitSidebarLayout
        sidebar={
          <>
            <Button variant="outline" disabled={locked} onClick={() => guard({ type: 'create' })}>
              <Plus data-icon="inline-start" /> {p.copy.create}
            </Button>
            <ul className="flex flex-col gap-0.5">
              {p.items.map((item) => {
                const key = p.itemKey(item);
                const meta = p.renderItem(item);
                const active = key === p.selected;
                return (
                  <li key={key} className="min-w-0 max-w-full">
                    <PrimitiveButton
                      disabled={p.pending}
                      aria-current={active ? 'true' : undefined}
                      onClick={() => guard({ type: 'select', item })}
                      className={cn(
                        'flex w-full max-w-full min-w-0 flex-col gap-0.5 rounded-item px-2 py-1.5 text-left transition-colors duration-150 ease-out-soft',
                        active ? 'bg-selected text-selected-foreground' : 'hover:bg-hover',
                      )}
                    >
                      <span className="w-full truncate text-sm font-medium">{meta.title}</span>
                      {meta.subtitle ? (
                        <span className="w-full truncate font-mono text-2xs text-muted-foreground">
                          {meta.subtitle}
                        </span>
                      ) : null}
                      {meta.description ? (
                        <span className="line-clamp-2 w-full text-xs text-muted-foreground">
                          {meta.description}
                        </span>
                      ) : null}
                    </PrimitiveButton>
                  </li>
                );
              })}
            </ul>
          </>
        }
        mainClassName="gap-3"
      >
        {p.creating || p.current !== null ? (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="min-w-0 truncate text-md font-semibold text-fg">{p.editorTitle}</h2>
              {p.editorSubtitle ? (
                <span className="font-mono text-xs text-muted-foreground">{p.editorSubtitle}</span>
              ) : null}
              <div className="ml-auto flex shrink-0 items-center gap-2">
                {p.current ? (
                  <Button
                    variant="destructive"
                    size="icon"
                    aria-label={p.deleteAriaLabel}
                    title={p.deleteAriaLabel}
                    disabled={locked}
                    onClick={() => p.current && guard({ type: 'delete', item: p.current })}
                  >
                    <Trash2 aria-hidden="true" />
                  </Button>
                ) : null}
                <Button onClick={p.onSave} disabled={p.saveDisabled} aria-busy={p.saving}>
                  {p.saving ? '保存中…' : p.copy.save}
                </Button>
              </div>
            </div>
            {p.editorDescription ? (
              <p className="text-sm text-muted-foreground">{p.editorDescription}</p>
            ) : null}
            {p.children}
            {p.saveError ? (
              <p role="alert" className="text-sm text-danger">
                {p.saveError}
              </p>
            ) : null}
          </>
        ) : (
          <EmptyState
            variant="idle"
            scale="panel"
            icon={<FileCode className="size-5" aria-hidden="true" />}
            title={p.copy.idle}
            action={
              p.canWrite ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={p.pending}
                  onClick={() => guard({ type: 'create' })}
                >
                  <Plus data-icon="inline-start" /> {p.copy.create}
                </Button>
              ) : undefined
            }
          />
        )}
      </SplitSidebarLayout>
      <ConfirmDialog
        open={confirming !== null}
        onClose={() => !p.pending && setConfirming(null)}
        confirmDisabled={locked}
        title={
          isDel
            ? p.dirty
              ? '放弃修改并删除？'
              : `删除${p.copy.kindLabel}？`
            : '放弃未保存的修改？'
        }
        description={
          isDel
            ? p.dirty
              ? `「${delName}」还有未保存的内容，继续会放弃这些修改并删除该${p.copy.kindLabel}，此操作不可撤销。`
              : `将删除「${delName}」，此操作不可撤销。`
            : p.copy.discardText
        }
        confirmLabel={isDel ? (p.dirty ? '放弃并删除' : '删除') : '放弃并继续'}
        onConfirm={async () => {
          if (!p.canWrite || !confirming) return;
          if (confirming.type === 'delete') await p.onDelete(confirming.item);
          else if (confirming.type === 'select') p.onOpen(confirming.item);
          else p.onStartCreate();
          setConfirming(null);
        }}
      />
    </>
  );
}

const configText = (config: Record<string, unknown> | null) =>
  config === null ? '' : `${JSON.stringify(config, null, 2)}\n`;

function parseConfig(text: string): { config: Record<string, unknown> | null } | { error: string } {
  const trimmed = text.trim();
  if (trimmed === '') return { config: null };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
      return { error: 'hooks 配置必须是 JSON 对象' };
    return { config: parsed as Record<string, unknown> };
  } catch {
    return { error: 'hooks 配置不是合法 JSON' };
  }
}

interface PanelProps {
  agentId: string;
  canWrite?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  onPendingChange?: (pending: boolean) => void;
}

export function HooksPanel({
  agentId,
  canWrite = true,
  onDirtyChange,
  onPendingChange,
}: PanelProps) {
  const hooks = useQuery(agentHooksQuery(agentId));
  const saveSettings = useWriteAgentHooksSettings();
  const saveFile = useWriteAgentHookFile();
  const removeFile = useDeleteAgentHookFile();
  const [enabled, setEnabled] = useState(false);
  const [configDraft, setConfigDraft] = useState('');
  const [baseline, setBaseline] = useState<{ enabled: boolean; config: string } | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [pathDraft, setPathDraft] = useState('');
  const [contentDraft, setContentDraft] = useState('');
  const [executable, setExecutable] = useState(true);
  const [fileError, setFileError] = useState<string | null>(null);

  const current = hooks.data?.files.find((f) => f.path === selected) ?? null;
  const settingsDirty =
    baseline !== null && (enabled !== baseline.enabled || configDraft !== baseline.config);
  const fileDirty = creating
    ? pathDraft.trim() !== '' || contentDraft !== ''
    : current !== null && (current.content !== contentDraft || current.executable !== executable);
  const dirty = settingsDirty || fileDirty;
  const saving = saveSettings.isPending || saveFile.isPending;
  const pending = saving || removeFile.isPending;
  const locked = pending || !canWrite;

  useEffect(() => {
    const data = hooks.data;
    if (!data || baseline !== null) return;
    const text = configText(data.config);
    setEnabled(data.enabled);
    setConfigDraft(text);
    setBaseline({ enabled: data.enabled, config: text });
  }, [hooks.data, baseline]);

  useEditStateNotify(dirty, pending, onDirtyChange, onPendingChange);

  const open = (file: AgentHookFile) => {
    setSelected(file.path);
    setContentDraft(file.content);
    setExecutable(file.executable);
    setCreating(false);
    setPathDraft('');
    setFileError(null);
  };

  const startCreate = () => {
    setCreating(true);
    setSelected(null);
    setPathDraft('');
    setContentDraft('');
    setExecutable(true);
    setFileError(null);
  };

  const submitSettings = () => {
    if (locked || !baseline) return;
    const parsed = parseConfig(configDraft);
    if ('error' in parsed) return setSettingsError(parsed.error);
    saveSettings.mutate(
      { agentId, enabled, config: parsed.config },
      {
        onSuccess: (data) => {
          const text = configText(data.config);
          setEnabled(data.enabled);
          setConfigDraft(text);
          setBaseline({ enabled: data.enabled, config: text });
          setSettingsError(null);
          toastSuccess('Hooks 设置已保存');
        },
        onError: (e) => setSettingsError(errorMessage(e)),
      },
    );
  };

  const submitFile = () => {
    if (locked) return;
    const checked = agentHookFilePathSchema.safeParse(
      creating ? pathDraft.trim() : (current?.path ?? ''),
    );
    if (!checked.success) return setFileError(checked.error.issues[0]?.message ?? '路径无效');
    saveFile.mutate(
      { agentId, path: checked.data, content: contentDraft, executable },
      {
        onSuccess: (file) => {
          open(file);
          toastSuccess('Hooks 脚本已保存');
        },
        onError: (e) => setFileError(errorMessage(e)),
      },
    );
  };

  if (hooks.isPending) return <LoadingState rows={2} />;
  if (hooks.data === undefined)
    return <ErrorState error={hooks.error} onRetry={() => void hooks.refetch()} />;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div
        role="note"
        className="flex items-start gap-2 rounded-item border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-fg"
      >
        <ShieldAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
        <p>
          Hooks 会在沙箱内自动执行 shell 命令。只启用并配置你信任的脚本；关闭开关后不渲染、不执行。
        </p>
      </div>
      <FieldGroup>
        <SwitchRow
          id="hooks-enabled"
          label="启用文件型 hooks"
          description="启用后把 `.claude/settings.json` 的 `hooks` 与 `.claude/hooks/**` 渲染进工作区。"
          checked={enabled}
          disabled={locked}
          onChange={setEnabled}
        />
        <FormField
          label="hooks 配置（JSON）"
          htmlFor="hooks-config"
          disabled={locked}
          description="写入 `.claude/settings.json` 的 `hooks` 字段，结构与官方 settings 一致；留空表示不配置。"
          error={settingsError}
          className="gap-1.5"
        >
          <SourceEditor
            id="hooks-config"
            value={configDraft}
            language="json"
            aria-label="hooks 配置"
            disabled={locked}
            onChange={(value) => {
              setConfigDraft(value);
              setSettingsError(null);
            }}
            className="min-h-40"
          />
          <div>
            <Button
              onClick={submitSettings}
              disabled={saving || !canWrite || !settingsDirty}
              aria-busy={saveSettings.isPending}
            >
              {saveSettings.isPending ? '保存中…' : '保存 hooks 设置'}
            </Button>
          </div>
        </FormField>
      </FieldGroup>

      <div className="border-t border-border pt-4">
        <InstructionFileWorkspace<AgentHookFile>
          items={hooks.data.files}
          itemKey={(f) => f.path}
          renderItem={(f) => ({
            title: `hooks/${f.path}`,
            description: f.executable ? '可执行' : '不可执行',
          })}
          current={current}
          selected={selected}
          creating={creating}
          dirty={dirty}
          pending={pending}
          saving={saveFile.isPending}
          canWrite={canWrite}
          copy={{
            create: '新建脚本',
            emptyTitle: '添加 Hook 脚本',
            emptyDesc: '脚本保存到 .claude/hooks/<path>，由上面的 hooks 配置按路径引用。',
            readOnly: '当前账户只有只读权限，无法新建或编辑脚本。',
            idle: '选择左侧脚本查看或编辑',
            save: '保存脚本',
            kindLabel: 'hook 脚本',
            discardText: '当前 hooks 还有未保存的内容，继续后会丢失。',
          }}
          editorTitle={creating ? '新建 hook 脚本' : `hooks/${current?.path}`}
          saveDisabled={saving || !canWrite || (creating ? !pathDraft.trim() : !fileDirty)}
          deleteAriaLabel={current ? `删除 hook 脚本 ${current.path}` : undefined}
          targetName={(f) => `hooks/${f.path}`}
          onOpen={open}
          onStartCreate={startCreate}
          onSave={submitFile}
          onDelete={async (file) => {
            await removeFile.mutateAsync({ agentId, path: file.path });
            toastSuccess('Hooks 脚本已删除');
            if (selected === file.path) {
              setSelected(null);
              setContentDraft('');
            }
          }}
          saveError={fileError}
        >
          <FieldGroup>
            {creating ? (
              <FormField
                label="脚本路径"
                htmlFor="hook-path"
                disabled={locked}
                description="相对 `.claude/hooks/` 的安全相对路径，不能包含绝对路径或 `..`。"
                className="gap-1.5"
              >
                <Input
                  id="hook-path"
                  value={pathDraft}
                  placeholder="guard.sh"
                  className="font-mono"
                  disabled={locked}
                  onChange={(e) => {
                    setPathDraft(e.target.value);
                    setFileError(null);
                  }}
                />
              </FormField>
            ) : null}
            <FormField
              label="脚本内容"
              htmlFor="hook-content"
              disabled={locked}
              description={`写入 .claude/hooks/${creating ? pathDraft.trim() || '<path>' : (current?.path ?? '')}。`}
              className="gap-1.5"
            >
              <SourceEditor
                id="hook-content"
                value={contentDraft}
                language="text"
                aria-label="hook 脚本内容"
                disabled={locked}
                onChange={(value) => {
                  setContentDraft(value);
                  setFileError(null);
                }}
                className="min-h-64"
              />
            </FormField>
            <SwitchRow
              id="hook-executable"
              label="保留可执行位"
              description="直接执行 .claude/hooks/<path> 的配置需要可执行位；用 bash 调用时可关闭。"
              checked={executable}
              disabled={locked}
              onChange={setExecutable}
            />
          </FieldGroup>
        </InstructionFileWorkspace>
      </div>
    </div>
  );
}

export function WorkflowsPanel({
  agentId,
  canWrite = true,
  onDirtyChange,
  onPendingChange,
}: PanelProps) {
  const workflows = useQuery(agentWorkflowsQuery(agentId));
  const create = useCreateAgentWorkflow();
  const update = useUpdateAgentWorkflow();
  const remove = useDeleteAgentWorkflow();
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [slug, setSlug] = useState('');
  const [draft, setDraft] = useState('');
  const [baseline, setBaseline] = useState<{ content: string; updatedAt: string } | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const current = workflows.data?.find((w) => w.id === selected) ?? null;
  const dirty = creating
    ? slug.trim() !== '' || draft !== ''
    : baseline !== null && draft !== baseline.content;
  const saving = create.isPending || update.isPending;
  const pending = saving || remove.isPending;
  const locked = pending || !canWrite;

  const open = (workflow: AgentWorkflow) => {
    setSelected(workflow.id);
    setDraft(workflow.content);
    setBaseline({ content: workflow.content, updatedAt: workflow.updatedAt });
    setCreating(false);
    setSlug('');
    setSaveError(null);
  };

  const startCreate = () => {
    setCreating(true);
    setSelected(null);
    setSlug('');
    setDraft('');
    setBaseline(null);
    setSaveError(null);
  };

  useEditStateNotify(dirty, pending, onDirtyChange, onPendingChange);

  const saved = (workflow: AgentWorkflow, created: boolean) => {
    toastSuccess(created ? '工作流已创建' : '工作流已保存');
    open(workflow);
  };

  const submit = () => {
    if (locked) return;
    if (creating) {
      const target = slug.trim();
      if (!target || !draft.trim()) return;
      create.mutate(
        { agentId, slug: target, content: draft },
        { onSuccess: (w) => saved(w, true), onError: (e) => setSaveError(errorMessage(e)) },
      );
      return;
    }
    if (!current || !baseline) return;
    update.mutate(
      { agentId, workflowId: current.id, content: draft, expectedUpdatedAt: baseline.updatedAt },
      { onSuccess: (w) => saved(w, false), onError: (e) => setSaveError(errorMessage(e)) },
    );
  };

  if (workflows.isPending) return <LoadingState rows={2} />;
  if (workflows.data === undefined)
    return <ErrorState error={workflows.error} onRetry={() => void workflows.refetch()} />;

  return (
    <InstructionFileWorkspace<AgentWorkflow>
      items={workflows.data}
      itemKey={(w) => w.id}
      renderItem={(w) => ({
        title: w.name,
        subtitle: `workflows/${w.slug}.js`,
        description: w.description || undefined,
      })}
      current={current}
      selected={selected}
      creating={creating}
      dirty={dirty}
      pending={pending}
      saving={saving}
      canWrite={canWrite}
      copy={{
        create: '新建工作流',
        emptyTitle: '编写工作流脚本',
        emptyDesc: '工作流把脚本保存为 .claude/workflows/<slug>.js，专家可在运行时按需触发。',
        readOnly: '当前账户只有只读权限，无法新建或编辑工作流。',
        idle: '选择左侧工作流查看或编辑',
        save: '保存工作流',
        kindLabel: '工作流',
        discardText: `「${current?.name ?? '新建工作流'}」还有未保存的内容，继续后会丢失。`,
      }}
      editorTitle={creating ? '新建工作流' : (current?.name ?? '')}
      editorSubtitle={creating || !current ? undefined : `workflows/${current.slug}.js`}
      editorDescription={!creating ? current?.description || undefined : undefined}
      saveDisabled={saving || !canWrite || !dirty || (creating && (!slug.trim() || !draft.trim()))}
      deleteAriaLabel={current ? `删除工作流 ${current.name}` : undefined}
      targetName={(w) => w.name}
      onOpen={open}
      onStartCreate={startCreate}
      onSave={submit}
      onDelete={async (wf) => {
        await remove.mutateAsync({ agentId, workflowId: wf.id });
        toastSuccess('工作流已删除');
        if (selected === wf.id) {
          setSelected(null);
          setBaseline(null);
        }
      }}
      saveError={saveError}
    >
      <FieldGroup>
        <FormField
          label="文件名 slug"
          htmlFor="workflow-slug"
          disabled={locked}
          description={creating ? undefined : '创建后不可修改'}
          className="gap-1.5"
        >
          <Input
            id="workflow-slug"
            value={creating ? slug : (current?.slug ?? '')}
            placeholder="release-notes"
            className="font-mono"
            disabled={!creating || locked}
            onChange={(e) => setSlug(e.target.value)}
          />
        </FormField>
        <FormField
          label="脚本内容（JavaScript）"
          htmlFor="workflow-content"
          disabled={locked}
          className="gap-1.5"
        >
          <SourceEditor
            id="workflow-content"
            value={draft}
            language="text"
            aria-label="工作流脚本内容"
            aria-describedby="workflow-content-hint"
            disabled={locked}
            onChange={(value) => {
              setDraft(value);
              setSaveError(null);
            }}
            className="min-h-72"
          />
          <FieldDescription id="workflow-content-hint">
            首条语句须为{' '}
            <code className="font-mono">export const meta = {'{ name, description, ... }'}</code>
            ；name/description 必填，可加 phases 等字面量字段。
          </FieldDescription>
        </FormField>
      </FieldGroup>
    </InstructionFileWorkspace>
  );
}
