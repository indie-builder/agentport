import { type AgentHookFile, agentHookFilePathSchema } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { ShieldAlert } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { errorMessage } from '../../lib/api.js';
import {
  agentHooksQuery,
  useDeleteAgentHookFile,
  useWriteAgentHookFile,
  useWriteAgentHooksSettings,
} from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useEditStateNotify } from '../../lib/use-edit-state-notify.js';
import { FormField } from '../form-fields.js';
import { SourceEditor } from '../source-editor.js';
import { ErrorState, LoadingState } from '../states.js';
import { Button } from '../ui/button.js';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '../ui/field.js';
import { Input } from '../ui/input.js';
import { Switch } from '../ui/switch.js';
import { InstructionFileLayout } from './instruction-editor-layout.js';

function configText(config: Record<string, unknown> | null): string {
  return config === null ? '' : `${JSON.stringify(config, null, 2)}\n`;
}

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

type HooksAction =
  | { type: 'select'; file: AgentHookFile }
  | { type: 'create' }
  | { type: 'delete'; file: AgentHookFile };

export function HooksPanel({
  agentId,
  canWrite = true,
  onDirtyChange,
  onPendingChange,
}: {
  agentId: string;
  canWrite?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  onPendingChange?: (pending: boolean) => void;
}) {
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
  const autoSelected = useRef(false);
  const [confirming, setConfirming] = useState<HooksAction | null>(null);

  const current = hooks.data?.files.find((file) => file.path === selected) ?? null;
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

  useEffect(() => {
    if (autoSelected.current || hooks.data === undefined) return;
    autoSelected.current = true;
    const first = !selected && !creating ? hooks.data.files[0] : undefined;
    if (!first) return;
    setSelected(first.path);
    setContentDraft(first.content);
    setExecutable(first.executable);
    setCreating(false);
    setPathDraft('');
    setFileError(null);
  }, [hooks.data, selected, creating]);

  const open = (file: AgentHookFile): void => {
    setSelected(file.path);
    setContentDraft(file.content);
    setExecutable(file.executable);
    setCreating(false);
    setPathDraft('');
    setFileError(null);
  };

  const startCreate = (): void => {
    setCreating(true);
    setSelected(null);
    setPathDraft('');
    setContentDraft('');
    setExecutable(true);
    setFileError(null);
  };

  const guard = (action: HooksAction): void => {
    if (pending || (action.type !== 'select' && !canWrite)) return;
    if (dirty || action.type === 'delete') setConfirming(action);
    else if (action.type === 'select') open(action.file);
    else startCreate();
  };

  const submitSettings = (): void => {
    if (locked || !baseline) return;
    const parsed = parseConfig(configDraft);
    if ('error' in parsed) {
      setSettingsError(parsed.error);
      return;
    }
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
        onError: (error) => setSettingsError(errorMessage(error)),
      },
    );
  };

  const submitFile = (): void => {
    if (locked) return;
    const checked = agentHookFilePathSchema.safeParse(
      creating ? pathDraft.trim() : (current?.path ?? ''),
    );
    if (!checked.success) {
      setFileError(checked.error.issues[0]?.message ?? '路径无效');
      return;
    }
    saveFile.mutate(
      { agentId, path: checked.data, content: contentDraft, executable },
      {
        onSuccess: (file) => {
          open(file);
          toastSuccess('Hooks 脚本已保存');
        },
        onError: (error) => setFileError(errorMessage(error)),
      },
    );
  };

  if (hooks.isPending) return <LoadingState rows={2} />;
  if (hooks.data === undefined)
    return <ErrorState error={hooks.error} onRetry={() => void hooks.refetch()} />;

  const delTarget = confirming?.type === 'delete' ? `hooks/${confirming.file.path}` : '';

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
        <Field className="gap-1.5" data-disabled={locked}>
          <div className="flex items-center gap-2">
            <Switch
              id="hooks-enabled"
              checked={enabled}
              disabled={locked}
              onCheckedChange={setEnabled}
            />
            <FieldLabel htmlFor="hooks-enabled">启用文件型 hooks</FieldLabel>
          </div>
          <FieldDescription>
            启用后把 `.claude/settings.json` 的 `hooks` 与 `.claude/hooks/**` 渲染进工作区。
          </FieldDescription>
        </Field>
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
        <InstructionFileLayout
          items={hooks.data.files.map((file) => ({
            key: file.path,
            active: file.path === selected,
            title: `hooks/${file.path}`,
            description: file.executable ? '可执行' : '不可执行',
            onSelect: () => guard({ type: 'select', file }),
          }))}
          creating={creating}
          hasSelection={current !== null}
          canWrite={canWrite}
          pending={pending}
          saving={saveFile.isPending}
          createLabel="新建脚本"
          emptyTitle="添加 Hook 脚本"
          emptyDescription="脚本保存到 .claude/hooks/<path>，由上面的 hooks 配置按路径引用。"
          readOnlyFooter="当前账户只有只读权限，无法新建或编辑脚本。"
          idleTitle="选择左侧脚本查看或编辑"
          editorTitle={creating ? '新建 hook 脚本' : `hooks/${current?.path}`}
          saveLabel="保存脚本"
          saveDisabled={saving || !canWrite || (creating ? !pathDraft.trim() : !fileDirty)}
          deleteAriaLabel={current ? `删除 hook 脚本 ${current.path}` : undefined}
          onStartCreate={() => guard({ type: 'create' })}
          onSave={submitFile}
          onRequestDelete={current ? () => guard({ type: 'delete', file: current }) : undefined}
          saveError={fileError}
          confirmDialog={{
            open: confirming !== null,
            onClose: () => !pending && setConfirming(null),
            title:
              confirming?.type === 'delete'
                ? dirty
                  ? '放弃修改并删除？'
                  : '删除 hook 脚本？'
                : '放弃未保存的修改？',
            description:
              confirming?.type === 'delete'
                ? dirty
                  ? `「${delTarget}」还有未保存的内容，继续会放弃这些修改并删除该脚本，此操作不可撤销。`
                  : `将删除「${delTarget}」，此操作不可撤销。`
                : '当前 hooks 还有未保存的内容，继续后会丢失。',
            confirmLabel:
              confirming?.type === 'delete' ? (dirty ? '放弃并删除' : '删除') : '放弃并继续',
            onConfirm: async () => {
              if (!canWrite) return;
              const action = confirming;
              if (action?.type === 'delete') {
                await removeFile.mutateAsync({ agentId, path: action.file.path });
                toastSuccess('Hooks 脚本已删除');
                if (selected === action.file.path) {
                  setSelected(null);
                  setContentDraft('');
                }
                setConfirming(null);
              } else {
                setConfirming(null);
                if (action?.type === 'select') open(action.file);
                else if (action?.type === 'create') startCreate();
              }
            },
          }}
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
                  onChange={(event) => {
                    setPathDraft(event.target.value);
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
            <Field className="gap-1.5" data-disabled={locked}>
              <div className="flex items-center gap-2">
                <Switch
                  id="hook-executable"
                  checked={executable}
                  disabled={locked}
                  onCheckedChange={setExecutable}
                />
                <FieldLabel htmlFor="hook-executable">保留可执行位</FieldLabel>
              </div>
              <FieldDescription>
                直接执行 .claude/hooks/&lt;path&gt; 的配置需要可执行位；用 bash 调用时可关闭。
              </FieldDescription>
            </Field>
          </FieldGroup>
        </InstructionFileLayout>
      </div>
    </div>
  );
}
