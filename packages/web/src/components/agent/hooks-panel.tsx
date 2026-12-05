import { type AgentHookFile, agentHookFilePathSchema } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { FileCode, ShieldAlert } from 'lucide-react';
import { useEffect, useState } from 'react';
import { z } from 'zod';
import { errorMessage } from '../../lib/api.js';
import {
  agentHooksQuery,
  useDeleteAgentHookFile,
  useWriteAgentHookFile,
  useWriteAgentHooksSettings,
} from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useEditStateNotify } from '../../lib/use-edit-state-notify.js';
import { FormField, SwitchField } from '../form-dialog.js';
import { MarkdownFileCrudPanel, type MarkdownFileItem } from '../markdown-file-crud-panel.js';
import { SourceEditor } from '../source-editor.js';
import { ErrorState, LoadingState } from '../states.js';
import { Button } from '../ui/button.js';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '../ui/field.js';
import { Switch } from '../ui/switch.js';

type HookItem = MarkdownFileItem & { file: AgentHookFile };
const fileSchema = z.object({
  path: agentHookFilePathSchema,
  content: z.string(),
  executable: z.boolean(),
});
const EMPTY_FILE = { path: '', content: '', executable: true };
const fmtCfg = (c: Record<string, unknown> | null) =>
  c === null ? '' : `${JSON.stringify(c, null, 2)}\n`;

function parseCfg(text: string): { config: Record<string, unknown> | null } | { error: string } {
  const s = text.trim();
  if (!s) return { config: null };
  try {
    const v: unknown = JSON.parse(s);
    if (typeof v !== 'object' || v === null || Array.isArray(v)) {
      return { error: 'hooks 配置必须是 JSON 对象' };
    }
    return { config: v as Record<string, unknown> };
  } catch {
    return { error: 'hooks 配置不是合法 JSON' };
  }
}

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
  const [fileDirty, setFileDirty] = useState(false);
  const [filePending, setFilePending] = useState(false);

  useEffect(() => {
    if (!hooks.data || baseline !== null) return;
    const text = fmtCfg(hooks.data.config);
    setEnabled(hooks.data.enabled);
    setConfigDraft(text);
    setBaseline({ enabled: hooks.data.enabled, config: text });
  }, [hooks.data, baseline]);

  const settingsDirty =
    baseline !== null && (enabled !== baseline.enabled || configDraft !== baseline.config);
  const pending = saveSettings.isPending || filePending;
  const locked = pending || !canWrite;
  useEditStateNotify(settingsDirty || fileDirty, pending, onDirtyChange, onPendingChange);

  const submitSettings = () => {
    if (locked || !baseline) return;
    const parsed = parseCfg(configDraft);
    if ('error' in parsed) return setSettingsError(parsed.error);
    saveSettings.mutate(
      { agentId, enabled, config: parsed.config },
      {
        onSuccess: (d) => {
          const text = fmtCfg(d.config);
          setEnabled(d.enabled);
          setConfigDraft(text);
          setBaseline({ enabled: d.enabled, config: text });
          setSettingsError(null);
          toastSuccess('Hooks 设置已保存');
        },
        onError: (e) => setSettingsError(errorMessage(e)),
      },
    );
  };

  if (hooks.isPending) return <LoadingState rows={2} />;
  if (!hooks.data) return <ErrorState error={hooks.error} onRetry={() => void hooks.refetch()} />;

  const items: HookItem[] = hooks.data.files.map((f) => ({
    key: f.path,
    label: `hooks/${f.path}`,
    badge: f.executable ? '可执行' : '不可执行',
    file: f,
  }));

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
        <Field className="gap-1.5" data-disabled={locked}>
          <FieldLabel htmlFor="hooks-config">hooks 配置（JSON）</FieldLabel>
          <SourceEditor
            id="hooks-config"
            value={configDraft}
            language="json"
            aria-label="hooks 配置"
            disabled={locked}
            onChange={(v) => {
              setConfigDraft(v);
              setSettingsError(null);
            }}
            className="min-h-40"
          />
          <FieldDescription>
            写入 `.claude/settings.json` 的 `hooks` 字段，结构与官方 settings 一致；留空表示不配置。
          </FieldDescription>
          {settingsError && (
            <p role="alert" className="text-sm text-danger">
              {settingsError}
            </p>
          )}
          <div>
            <Button
              onClick={submitSettings}
              disabled={pending || !canWrite || !settingsDirty}
              aria-busy={saveSettings.isPending}
            >
              {saveSettings.isPending ? '保存中…' : '保存 hooks 设置'}
            </Button>
          </div>
        </Field>
      </FieldGroup>

      <div className="border-t border-border pt-4">
        <MarkdownFileCrudPanel
          items={items}
          isPending={false}
          isError={hooks.isError}
          error={hooks.error}
          onRetry={() => void hooks.refetch()}
          canWrite={canWrite}
          onDirtyChange={setFileDirty}
          onPendingChange={setFilePending}
          extraPending={saveSettings.isPending}
          entityLabel="Hooks 脚本"
          createLabel="新建脚本"
          saveLabel="保存脚本"
          contentLabel="脚本内容"
          contentField="content"
          schema={fileSchema}
          emptyValues={EMPTY_FILE}
          toFormValues={(it) => ({
            path: it.file.path,
            content: it.file.content,
            executable: it.file.executable,
          })}
          onSave={async (v) => {
            const file = await saveFile.mutateAsync({ agentId, ...v });
            return {
              key: file.path,
              label: `hooks/${file.path}`,
              badge: file.executable ? '可执行' : '不可执行',
              file,
            };
          }}
          onDelete={(it) => removeFile.mutateAsync({ agentId, path: it.file.path })}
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
          emptyState={{
            variant: 'stage',
            scale: 'section',
            icon: <FileCode className="size-5" aria-hidden="true" />,
            title: '添加 Hook 脚本',
            description: '脚本保存到 .claude/hooks/<path>，由上面的 hooks 配置按路径引用。',
            footer: !canWrite ? '当前账户只有只读权限，无法新建或编辑脚本。' : undefined,
          }}
        />
      </div>
    </div>
  );
}
