import { type AgentHookFile, agentHookFilePathSchema, type AgentWorkflow, type PermissionId } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { FileCode, ShieldAlert } from 'lucide-react';
import { type ComponentType, useState } from 'react';
import { z } from 'zod';

import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { FormField, SwitchField } from '../../components/form-dialog.js';
import { MarkdownFileCrudPanel, type MarkdownFileItem } from '../../components/markdown-file-crud-panel.js';
import { OutputStylesPanel, RulesPanel } from '../../components/memory/memory-panel.js';
import { SourceEditor } from '../../components/source-editor.js';
import * as St from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import * as F from '../../components/ui/field.js';
import { Switch } from '../../components/ui/switch.js';
import { Tabs, TabsList, TabsTrigger } from '../../components/ui/tabs.js';
import { hasAnyGrant } from '../../lib/access.js';
import { errorMessage } from '../../lib/api.js';
import type { AgentInstruction } from '../../lib/detail-tabs.js';
import * as Q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useEditStateNotify } from '../../lib/use-edit-state-notify.js';
import * as Sh from './shared.js';

type PanelProps = {
  agentId: string;
  canWrite: boolean;
  onDirtyChange: (dirty: boolean) => void;
  onPendingChange: (pending: boolean) => void;
};

const scriptEmpty = (title: string, description: string, canWrite: boolean, noun: string) => ({
  variant: 'stage' as const,
  scale: 'section' as const,
  icon: <FileCode className="size-5" aria-hidden="true" />,
  title,
  description,
  footer: !canWrite ? `当前账户只有只读权限，无法新建或编辑${noun}。` : undefined,
});

type WorkflowItem = MarkdownFileItem & { workflow: AgentWorkflow };
const workflowSchema = z.object({ slug: z.string().trim().min(1), content: z.string().min(1) });
const toWorkflowItem = (w: AgentWorkflow): WorkflowItem => ({
  id: w.id,
  key: w.id,
  label: w.name,
  badge: `${w.slug}.js`,
  workflow: w,
});

function WorkflowsPanel(p: PanelProps) {
  const workflows = useQuery(Q.agentWorkflowsQuery(p.agentId));
  const create = Q.useCreateAgentWorkflow();
  const update = Q.useUpdateAgentWorkflow();
  const remove = Q.useDeleteAgentWorkflow();
  return (
    <MarkdownFileCrudPanel
      items={workflows.data?.map(toWorkflowItem)}
      isPending={workflows.isPending}
      isError={workflows.isError}
      error={workflows.error}
      onRetry={() => void workflows.refetch()}
      canWrite={p.canWrite}
      onDirtyChange={p.onDirtyChange}
      onPendingChange={p.onPendingChange}
      entityLabel="工作流"
      createLabel="新建工作流"
      saveLabel="保存工作流"
      contentLabel="脚本内容（JavaScript）"
      contentField="content"
      schema={workflowSchema}
      emptyValues={{ slug: '', content: '' }}
      toFormValues={(it) => ({ slug: it.workflow.slug, content: it.workflow.content })}
      onSave={async (v, { creating, current }) =>
        toWorkflowItem(
          creating || !current
            ? await create.mutateAsync({ agentId: p.agentId, slug: v.slug, content: v.content })
            : await update.mutateAsync({
                agentId: p.agentId,
                workflowId: current.workflow.id,
                content: v.content,
                expectedUpdatedAt: current.workflow.updatedAt,
              }),
        )
      }
      onDelete={(it) => remove.mutateAsync({ agentId: p.agentId, workflowId: it.workflow.id })}
      deleteConfirm={(it) => ({
        title: '删除工作流？',
        description: `将删除「${it.workflow.name}」，此操作不可撤销。`,
      })}
      renderFields={(form, { creating, disabled, current }) => (
        <>
          {!creating && current?.workflow.description && (
            <p className="text-sm text-muted-foreground">{current.workflow.description}</p>
          )}
          <FormField
            control={form.control}
            name="slug"
            label="文件名 slug"
            placeholder="release-notes"
            mono
            disabled={!creating || disabled}
            description={creating ? undefined : '创建后不可修改'}
          />
          <p className="text-xs text-muted-foreground">
            首条语句须为 <code className="font-mono">export const meta = {'{ name, description, ... }'}</code>
            ；name/description 必填，可加 phases 等字面量字段。
          </p>
        </>
      )}
      emptyState={scriptEmpty(
        '编写工作流脚本',
        '工作流把脚本保存为 .claude/workflows/<slug>.js，专家可在运行时按需触发。',
        p.canWrite,
        '工作流',
      )}
    />
  );
}

type HookItem = MarkdownFileItem & { file: AgentHookFile };
const hookFileSchema = z.object({ path: agentHookFilePathSchema, content: z.string(), executable: z.boolean() });
const fmtCfg = (c: Record<string, unknown> | null) => (c === null ? '' : `${JSON.stringify(c, null, 2)}\n`);
const toHookItem = (file: AgentHookFile): HookItem => ({
  key: file.path,
  label: `hooks/${file.path}`,
  badge: file.executable ? '可执行' : '不可执行',
  file,
});

function parseHookCfg(text: string): { config: Record<string, unknown> | null } | { error: string } {
  const s = text.trim();
  if (!s) return { config: null };
  try {
    const v: unknown = JSON.parse(s);
    return typeof v === 'object' && v !== null && !Array.isArray(v)
      ? { config: v as Record<string, unknown> }
      : { error: 'hooks 配置必须是 JSON 对象' };
  } catch {
    return { error: 'hooks 配置不是合法 JSON' };
  }
}

const useHooksQuery = (agentId: string) => useQuery(Q.agentHooksQuery(agentId));
type HooksQuery = ReturnType<typeof useHooksQuery>;
type HooksData = NonNullable<HooksQuery['data']>;

function HooksPanel(p: PanelProps) {
  const hooks = useHooksQuery(p.agentId);
  if (hooks.isPending) return <St.LoadingState rows={2} />;
  if (!hooks.data) return <St.ErrorState error={hooks.error} onRetry={() => void hooks.refetch()} />;
  return <HooksPanelBody key={p.agentId} {...p} hooks={hooks} data={hooks.data} />;
}

function HooksPanelBody(
  p: PanelProps & {
    hooks: HooksQuery;
    data: HooksData;
  },
) {
  const saveSettings = Q.useWriteAgentHooksSettings();
  const saveFile = Q.useWriteAgentHookFile();
  const removeFile = Q.useDeleteAgentHookFile();
  const [baseline, setBaseline] = useState(() => ({ enabled: p.data.enabled, config: fmtCfg(p.data.config) }));
  const [draft, setDraft] = useState(baseline);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [fileDirty, setFileDirty] = useState(false);
  const [filePending, setFilePending] = useState(false);

  const settingsDirty = draft.enabled !== baseline.enabled || draft.config !== baseline.config;
  const pending = saveSettings.isPending || filePending;
  const locked = pending || !p.canWrite;
  useEditStateNotify(settingsDirty || fileDirty, pending, p.onDirtyChange, p.onPendingChange);

  const submitSettings = () => {
    if (locked) return;
    const parsed = parseHookCfg(draft.config);
    if ('error' in parsed) return setSettingsError(parsed.error);
    saveSettings.mutate(
      { agentId: p.agentId, enabled: draft.enabled, config: parsed.config },
      {
        onSuccess: (d) => {
          const next = { enabled: d.enabled, config: fmtCfg(d.config) };
          setBaseline(next);
          setDraft(next);
          setSettingsError(null);
          toastSuccess('Hooks 设置已保存');
        },
        onError: (e) => setSettingsError(errorMessage(e)),
      },
    );
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div
        role="note"
        className="flex items-start gap-2 rounded-item border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-fg"
      >
        <ShieldAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
        <p>Hooks 会在沙箱内自动执行 shell 命令。只启用并配置你信任的脚本；关闭开关后不渲染、不执行。</p>
      </div>
      <F.FieldGroup>
        <F.Field className="gap-1.5" data-disabled={locked}>
          <div className="flex items-center gap-2">
            <Switch
              id="hooks-enabled"
              checked={draft.enabled}
              disabled={locked}
              onCheckedChange={(enabled) => setDraft((x) => ({ ...x, enabled }))}
            />
            <F.FieldLabel htmlFor="hooks-enabled">启用文件型 hooks</F.FieldLabel>
          </div>
          <F.FieldDescription>
            启用后把 `.claude/settings.json` 的 `hooks` 与 `.claude/hooks/**` 渲染进工作区。
          </F.FieldDescription>
        </F.Field>
        <F.Field className="gap-1.5" data-disabled={locked}>
          <F.FieldLabel htmlFor="hooks-config">hooks 配置（JSON）</F.FieldLabel>
          <SourceEditor
            id="hooks-config"
            value={draft.config}
            language="json"
            aria-label="hooks 配置"
            disabled={locked}
            onChange={(config) => {
              setDraft((x) => ({ ...x, config }));
              setSettingsError(null);
            }}
            className="min-h-40"
          />
          <F.FieldDescription>
            写入 `.claude/settings.json` 的 `hooks` 字段，结构与官方 settings 一致；留空表示不配置。
          </F.FieldDescription>
          {settingsError && (
            <p role="alert" className="text-sm text-danger">
              {settingsError}
            </p>
          )}
          <div>
            <Button onClick={submitSettings} disabled={locked || !settingsDirty} aria-busy={saveSettings.isPending}>
              {saveSettings.isPending ? '保存中…' : '保存 hooks 设置'}
            </Button>
          </div>
        </F.Field>
      </F.FieldGroup>
      <div className="border-t border-border pt-4">
        <MarkdownFileCrudPanel
          items={p.data.files.map(toHookItem)}
          isPending={false}
          isError={p.hooks.isError}
          error={p.hooks.error}
          onRetry={() => void p.hooks.refetch()}
          canWrite={p.canWrite}
          onDirtyChange={setFileDirty}
          onPendingChange={setFilePending}
          extraPending={saveSettings.isPending}
          entityLabel="Hooks 脚本"
          createLabel="新建脚本"
          saveLabel="保存脚本"
          contentLabel="脚本内容"
          contentField="content"
          schema={hookFileSchema}
          emptyValues={{ path: '', content: '', executable: true }}
          toFormValues={({ file: f }) => ({ path: f.path, content: f.content, executable: f.executable })}
          onSave={async (v) => toHookItem(await saveFile.mutateAsync({ agentId: p.agentId, ...v }))}
          onDelete={(it) => removeFile.mutateAsync({ agentId: p.agentId, path: it.file.path })}
          deleteConfirm={(it) => ({
            title: '删除 hook 脚本？',
            description: `将删除「hooks/${it.file.path}」，此操作不可撤销。`,
          })}
          renderFields={(form, { creating, disabled }) => (
            <>
              {creating && (
                <FormField
                  control={form.control}
                  name="path"
                  label="脚本路径"
                  placeholder="guard.sh"
                  mono
                  disabled={disabled}
                  description="相对 `.claude/hooks/` 的安全相对路径，不能包含绝对路径或 `..`。"
                />
              )}
              <SwitchField
                control={form.control}
                name="executable"
                label="保留可执行位"
                description="直接执行 .claude/hooks/<path> 的配置需要可执行位；用 bash 调用时可关闭。"
                disabled={disabled}
              />
            </>
          )}
          emptyState={scriptEmpty(
            '添加 Hook 脚本',
            '脚本保存到 .claude/hooks/<path>，由上面的 hooks 配置按路径引用。',
            p.canWrite,
            '脚本',
          )}
        />
      </div>
    </div>
  );
}

const INST_META: Record<AgentInstruction, { perm: PermissionId; Panel: ComponentType<PanelProps> }> = {
  rules: { perm: 'agents.rules.write', Panel: RulesPanel },
  styles: { perm: 'agents.styles.write', Panel: OutputStylesPanel },
  workflows: { perm: 'agents.workflows.write', Panel: WorkflowsPanel },
  hooks: { perm: 'agents.hooks.write', Panel: HooksPanel },
};

export function AgentInstructions(p: {
  agentId: string;
  permissions: readonly PermissionId[];
  instruction: AgentInstruction;
  isSubAgent?: boolean;
  onInstructionChange: (next: AgentInstruction) => void;
  onDirtyChange: (dirty: boolean) => void;
  onPendingChange: (pending: boolean) => void;
}) {
  const options = Sh.availableInstructions(p.permissions, Boolean(p.isSubAgent));
  const { Panel, perm } = INST_META[p.instruction];
  const [dirty, setDirty] = useState(false);
  const [pending, setPending] = useState(false);
  const [nextInst, setNextInst] = useState<AgentInstruction | null>(null);
  useEditStateNotify(dirty, pending, p.onDirtyChange, p.onPendingChange);

  const switchTo = (next: AgentInstruction) => {
    if (next === p.instruction || pending) return;
    if (dirty) setNextInst(next);
    else p.onInstructionChange(next);
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {options.length > 1 && (
        <Tabs value={p.instruction} onValueChange={(next) => switchTo(next as AgentInstruction)}>
          <TabsList aria-label="指令类型">
            {options.map((i) => (
              <TabsTrigger
                key={i.id}
                value={i.id}
                aria-disabled={pending}
                title={pending ? '正在保存，稍后可切换' : undefined}
                className={pending ? 'cursor-not-allowed aria-disabled:pointer-events-auto' : undefined}
              >
                {i.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      )}
      <div className="min-w-0 cds-card-surface rounded-card bg-surface px-6 py-5">
        <Panel
          agentId={p.agentId}
          canWrite={hasAnyGrant(p.permissions, perm)}
          onDirtyChange={setDirty}
          onPendingChange={setPending}
        />
      </div>
      <ConfirmDialog
        open={nextInst !== null}
        onClose={() => setNextInst(null)}
        title="放弃未保存的修改并切换？"
        description="当前指令还有未保存的内容，切换后会丢失。"
        confirmLabel="放弃并切换"
        confirmDisabled={pending}
        onConfirm={async () => {
          if (nextInst) {
            p.onInstructionChange(nextInst);
            setNextInst(null);
          }
        }}
      />
    </div>
  );
}
