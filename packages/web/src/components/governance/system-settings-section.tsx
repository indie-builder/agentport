import type { PlatformSystemSettings } from '@agentport/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, Save } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';

import { can } from '../../lib/access.js';
import { errorMessage } from '../../lib/api.js';
import { useFormBlocker } from '../../lib/form.js';
import { formatDateTime } from '../../lib/format.js';
import { rpc } from '../../lib/orpc.js';
import * as Q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { ConfirmDialog } from '../confirm-dialog.js';
import { NumericStepField } from '../knowledge/knowledge-common.js';
import { PageSection } from '../page.js';
import * as St from '../states.js';
import { Button } from '../ui/button.js';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu.js';
import { Field, FieldDescription, FieldError, FieldLabel } from '../ui/field.js';
import { Input } from '../ui/input.js';
import { Switch } from '../ui/switch.js';

const SYSTEM_SETTINGS_KEY = ['governance', 'system-settings'] as const;

const systemSettingsFormSchema = z.object({
  defaultChatModel: z.string().max(200, '模型标识不能超过 200 个字符'),
  defaultSummaryModel: z.string().max(200, '模型标识不能超过 200 个字符'),
  defaultVisionModel: z.string().max(200, '模型标识不能超过 200 个字符'),
  inviteRegisterEnabled: z.boolean(),
  topK: z.number().int('需为整数').min(1, '最小为 1').max(50, '最大为 50'),
  rrfK: z.number().int('需为整数').min(1, '最小为 1').max(500, '最大为 500'),
  rerank: z.boolean(),
  minVectorScore: z.number().min(-1, '范围 -1 到 1').max(1, '范围 -1 到 1'),
  faqPriority: z.boolean(),
});

type SystemSettingsFormValues = z.infer<typeof systemSettingsFormSchema>;

function toFormValues(s: PlatformSystemSettings): SystemSettingsFormValues {
  const rd = s.defaultRetrievalSettings;
  return {
    defaultChatModel: s.defaultChatModel ?? '',
    defaultSummaryModel: s.defaultSummaryModel ?? '',
    defaultVisionModel: s.defaultVisionModel ?? '',
    inviteRegisterEnabled: s.inviteRegisterEnabled,
    topK: rd?.topK ?? 10,
    rrfK: rd?.rrfK ?? 60,
    rerank: rd?.rerank ?? true,
    minVectorScore: rd?.minVectorScore ?? 0.3,
    faqPriority: rd?.faqPriority ?? false,
  };
}

function ModelSuggestionInput({
  id,
  label,
  description,
  placeholder,
  value,
  suggestions,
  disabled,
  error,
  onChange,
  onBlur,
}: {
  id: string;
  label: string;
  description: string;
  placeholder: string;
  value: string;
  suggestions: readonly { model: string; providerName: string }[];
  disabled: boolean;
  error?: string | undefined;
  onChange: (next: string) => void;
  onBlur: () => void;
}) {
  return (
    <Field className="gap-1.5" data-invalid={Boolean(error) || undefined}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <div className="flex min-w-0 items-center gap-2">
        <Input
          id={id}
          value={value}
          maxLength={200}
          disabled={disabled}
          placeholder={placeholder}
          aria-invalid={Boolean(error) || undefined}
          aria-describedby={error ? `${id}-error` : undefined}
          className="min-w-0 flex-1 font-mono text-xs"
          onBlur={onBlur}
          onChange={(e) => onChange(e.target.value)}
        />
        {suggestions.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button type="button" variant="outline" size="sm" disabled={disabled} className="shrink-0">
                  已配置模型
                  <ChevronDown data-icon="inline-end" aria-hidden="true" />
                </Button>
              }
            />
            <DropdownMenuContent align="end" sideOffset={4} className="max-h-64 w-72 overflow-y-auto">
              {suggestions.map((s) => (
                <DropdownMenuItem key={`${s.providerName}:${s.model}`} onSelect={() => onChange(s.model)}>
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate font-mono text-xs text-fg">{s.model}</span>
                    <span className="truncate text-2xs text-muted-foreground">{s.providerName}</span>
                  </div>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      <FieldDescription>{description}</FieldDescription>
      <FieldError id={`${id}-error`}>{error}</FieldError>
    </Field>
  );
}

function SystemSettingsForm({
  settings,
  suggestions,
  canManage,
}: {
  settings: PlatformSystemSettings;
  suggestions: readonly { model: string; providerName: string }[];
  canManage: boolean;
}) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);

  const update = useMutation({
    mutationFn: (body: Parameters<typeof rpc.governance.systemSettings.update>[0]['body']) =>
      rpc.governance.systemSettings.update({ body }),
    onSuccess: (saved) => {
      queryClient.setQueryData(SYSTEM_SETTINGS_KEY, saved);
    },
  });

  const { control, handleSubmit, reset, formState } = useZodForm(systemSettingsFormSchema, {
    defaultValues: toFormValues(settings),
  });

  const pending = update.isPending;
  const blocker = useFormBlocker(formState.isDirty, pending);
  const disabled = !canManage || pending;

  const submit = handleSubmit(async (values) => {
    if (pending) return;
    setError(null);
    const prevRetrieval = settings.defaultRetrievalSettings ?? {};
    const trimOrNull = (s: string) => {
      const t = s.trim();
      return t.length > 0 ? t : null;
    };
    try {
      const saved = await update.mutateAsync({
        defaultChatModel: trimOrNull(values.defaultChatModel),
        defaultSummaryModel: trimOrNull(values.defaultSummaryModel),
        defaultVisionModel: trimOrNull(values.defaultVisionModel),
        inviteRegisterEnabled: values.inviteRegisterEnabled,
        defaultRetrievalSettings: {
          ...prevRetrieval,
          topK: values.topK,
          rrfK: values.rrfK,
          rerank: values.rerank,
          minVectorScore: values.minVectorScore,
          faqPriority: values.faqPriority,
        },
      });
      reset(toFormValues(saved));
      toastSuccess('系统设置已保存，变更已记入审计日志');
    } catch (err) {
      setError(errorMessage(err));
    }
  });

  return (
    <>
      <form
        aria-label="平台系统设置"
        noValidate
        className="flex min-w-0 max-w-3xl flex-col gap-6"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <PageSection title="默认模型配置" divided={false}>
          <div className="flex flex-col gap-4 rounded-card border border-line bg-surface p-4">
            <Controller
              control={control}
              name="defaultChatModel"
              render={({ field }) => (
                <ModelSuggestionInput
                  id="sys-default-chat-model"
                  label="默认对话模型"
                  description="新建专家或未显式指定模型时使用的默认对话模型，留空则沿用供应商默认。"
                  placeholder="例如 claude-sonnet-4-20250514"
                  value={field.value}
                  suggestions={suggestions}
                  disabled={disabled}
                  error={formState.errors.defaultChatModel?.message}
                  onChange={field.onChange}
                  onBlur={field.onBlur}
                />
              )}
            />
            <Controller
              control={control}
              name="defaultSummaryModel"
              render={({ field }) => (
                <ModelSuggestionInput
                  id="sys-default-summary-model"
                  label="默认摘要模型"
                  description="用于文档摘要、标签/问题生成等后台任务，留空则自动回退到默认对话模型。"
                  placeholder="例如 claude-haiku-4-5-20251001"
                  value={field.value}
                  suggestions={suggestions}
                  disabled={disabled}
                  error={formState.errors.defaultSummaryModel?.message}
                  onChange={field.onChange}
                  onBlur={field.onBlur}
                />
              )}
            />
            <Controller
              control={control}
              name="defaultVisionModel"
              render={({ field }) => (
                <ModelSuggestionInput
                  id="sys-default-vision-model"
                  label="默认视觉模型"
                  description="用于知识库图片 OCR 与图片语义描述的默认多模态模型。"
                  placeholder="例如 claude-sonnet-4-20250514"
                  value={field.value}
                  suggestions={suggestions}
                  disabled={disabled}
                  error={formState.errors.defaultVisionModel?.message}
                  onChange={field.onChange}
                  onBlur={field.onBlur}
                />
              )}
            />
          </div>
        </PageSection>

        <PageSection title="成员注册">
          <div className="flex items-center justify-between gap-4 rounded-card border border-line bg-surface p-4">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-fg">开启邀请链接自助注册</p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                关闭后，所有已发放的邀请链接均无法提交注册，可在「账户 → 邀请链接」管理具体链接。
              </p>
            </div>
            <Controller
              control={control}
              name="inviteRegisterEnabled"
              render={({ field }) => (
                <Switch
                  checked={field.value}
                  disabled={disabled}
                  aria-label="开启邀请链接自助注册"
                  onCheckedChange={field.onChange}
                />
              )}
            />
          </div>
        </PageSection>

        <PageSection title="默认知识库检索参数">
          <div className="flex flex-col gap-4 rounded-card border border-line bg-surface p-4">
            <div className="grid gap-4 sm:grid-cols-3">
              <Controller
                control={control}
                name="topK"
                render={({ field }) => (
                  <NumericStepField
                    id="sys-retrieval-topk"
                    label="Top K（1–50）"
                    value={field.value}
                    min={1}
                    max={50}
                    step={1}
                    disabled={disabled}
                    invalid={Boolean(formState.errors.topK)}
                    error={formState.errors.topK?.message}
                    onBlur={field.onBlur}
                    onChange={(n) => field.onChange(n ?? 10)}
                  />
                )}
              />
              <Controller
                control={control}
                name="rrfK"
                render={({ field }) => (
                  <NumericStepField
                    id="sys-retrieval-rrfk"
                    label="RRF K（1–500）"
                    value={field.value}
                    min={1}
                    max={500}
                    step={5}
                    disabled={disabled}
                    invalid={Boolean(formState.errors.rrfK)}
                    error={formState.errors.rrfK?.message}
                    onBlur={field.onBlur}
                    onChange={(n) => field.onChange(n ?? 60)}
                  />
                )}
              />
              <Controller
                control={control}
                name="minVectorScore"
                render={({ field }) => (
                  <NumericStepField
                    id="sys-retrieval-min-score"
                    label="向量相似度门槛（-1–1）"
                    value={field.value}
                    min={-1}
                    max={1}
                    step={0.05}
                    inputMode="decimal"
                    disabled={disabled}
                    invalid={Boolean(formState.errors.minVectorScore)}
                    error={formState.errors.minVectorScore?.message}
                    onBlur={field.onBlur}
                    onChange={(n) => field.onChange(n ?? 0.3)}
                  />
                )}
              />
            </div>

            <div className="grid gap-3 border-t border-line pt-3 sm:grid-cols-2">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm text-fg">默认启用重排（Rerank）</p>
                  <p className="text-xs text-muted-foreground">知识库绑定了重排模型时自动重排召回结果</p>
                </div>
                <Controller
                  control={control}
                  name="rerank"
                  render={({ field }) => (
                    <Switch
                      checked={field.value}
                      disabled={disabled}
                      aria-label="默认启用重排"
                      onCheckedChange={field.onChange}
                    />
                  )}
                />
              </div>
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm text-fg">默认 FAQ 优先</p>
                  <p className="text-xs text-muted-foreground">检索时优先返回匹配的 FAQ 条目</p>
                </div>
                <Controller
                  control={control}
                  name="faqPriority"
                  render={({ field }) => (
                    <Switch
                      checked={field.value}
                      disabled={disabled}
                      aria-label="默认 FAQ 优先"
                      onCheckedChange={field.onChange}
                    />
                  )}
                />
              </div>
            </div>
          </div>
        </PageSection>

        <FieldError>{error ?? undefined}</FieldError>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="text-xs text-muted-foreground">
            {settings.updatedAt
              ? `上次更新：${formatDateTime(settings.updatedAt)}${settings.updatedBy ? `（${settings.updatedBy}）` : ''}`
              : '尚未修改过默认系统设置'}
          </span>
          <div className="flex items-center gap-2">
            {formState.isDirty && (
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                onClick={() => {
                  reset(toFormValues(settings));
                  setError(null);
                }}
              >
                还原修改
              </Button>
            )}
            <Button type="submit" disabled={disabled || !formState.isDirty} aria-busy={pending}>
              <Save data-icon="inline-start" aria-hidden="true" />
              {pending ? '正在保存…' : '保存系统设置'}
            </Button>
          </div>
        </div>
      </form>

      <ConfirmDialog
        open={blocker.status === 'blocked'}
        onClose={() => blocker.reset?.()}
        title="放弃未保存的系统设置？"
        description="离开后，本次修改不会保留。"
        confirmLabel="放弃并离开"
        confirmDisabled={pending}
        onConfirm={async () => blocker.proceed()}
      />
    </>
  );
}

export function SystemSettingsSection({ canManage }: { canManage: boolean }) {
  const me = useQuery(Q.meQuery);
  const canReadModels = can(me.data, 'models.read');
  const providers = Q.useModelProviders(canReadModels);
  const settings = useQuery({
    queryKey: SYSTEM_SETTINGS_KEY,
    queryFn: ({ signal }) => rpc.governance.systemSettings.get(undefined, { signal }),
    staleTime: 0,
  });

  const suggestions = useMemo(() => {
    const seen = new Set<string>();
    const out: Array<{ model: string; providerName: string }> = [];
    const sorted = [...(providers.data ?? [])].sort((a, b) => Number(b.enabled) - Number(a.enabled));
    for (const p of sorted) {
      for (const model of p.models) {
        if (seen.has(model)) continue;
        seen.add(model);
        out.push({ model, providerName: p.enabled ? p.name : `${p.name}（已停用）` });
      }
    }
    return out;
  }, [providers.data]);

  if (settings.isPending) return <St.LoadingState rows={4} />;
  if (settings.isError) return <St.ErrorState error={settings.error} onRetry={() => void settings.refetch()} />;
  if (!settings.data) return null;

  return (
    <SystemSettingsForm
      key={settings.data.updatedAt ?? 'initial'}
      settings={settings.data}
      suggestions={suggestions}
      canManage={canManage}
    />
  );
}
