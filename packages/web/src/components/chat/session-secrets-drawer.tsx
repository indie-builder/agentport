import { type SessionSecretItem, sessionSecretUpsertInputSchema } from '@agentport/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Clock, KeyRound, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import { useState } from 'react';

import { formatDateTime } from '../../lib/format.js';
import { rpc } from '../../lib/orpc.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { CopyButton } from '../copy-button.js';
import { InspectorSheet } from '../inspector-sheet.js';
import { EmptyState, ErrorState, LoadingState } from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '../ui/field.js';
import { Input } from '../ui/input.js';
import { PasswordInput, PasswordInputControl, PasswordInputToggle } from '../ui/password-input.js';

const sessionSecretsKey = (conversationId: string | null) => ['chat', 'session-secrets', conversationId] as const;

export function SessionSecretsDrawer(p: {
  open: boolean;
  conversationId: string | null;
  canManage: boolean;
  onClose: () => void;
  finalFocus?: () => HTMLElement | null;
}) {
  const qc = useQueryClient();
  const [deletingKey, setDeletingKey] = useState<string | null>(null);
  const queryKey = sessionSecretsKey(p.conversationId);

  const list = useQuery({
    queryKey,
    enabled: p.open && p.conversationId !== null,
    staleTime: 0,
    queryFn: ({ signal }) =>
      rpc.chat.listSessionSecrets({ params: { conversationId: p.conversationId as string } }, { signal }),
  });

  const form = useZodForm(sessionSecretUpsertInputSchema, {
    defaultValues: { key: '', value: '' },
  });

  const upsertMut = useMutation({
    mutationFn: (body: { key: string; value: string }) =>
      rpc.chat.upsertSessionSecret({
        params: { conversationId: p.conversationId as string },
        body,
      }),
    onSuccess: (saved) => {
      qc.setQueryData<{ items: SessionSecretItem[] }>(queryKey, (prev) => ({
        items: [saved, ...(prev?.items ?? []).filter((it) => it.key !== saved.key)],
      }));
      form.reset({ key: '', value: '' });
      toastSuccess(`已保存会话密钥 ${saved.key}`);
    },
    onError: toastError,
  });

  const deleteMut = useMutation({
    mutationFn: (key: string) =>
      rpc.chat.deleteSessionSecret({
        params: { conversationId: p.conversationId as string, key },
      }),
    onSuccess: (_, key) => {
      qc.setQueryData<{ items: SessionSecretItem[] }>(queryKey, (prev) => ({
        items: (prev?.items ?? []).filter((it) => it.key !== key),
      }));
      toastSuccess(`已删除会话密钥 ${key}`);
    },
    onError: toastError,
  });

  const items = list.data?.items ?? [];
  const busy = upsertMut.isPending || deleteMut.isPending;
  const { name: valueName, ...valueField } = form.register('value');

  return (
    <InspectorSheet
      open={p.open}
      onOpenChange={(next) => !next && p.onClose()}
      title="会话密钥"
      eyebrow={<StatusBadge>24 小时有效</StatusBadge>}
      description="配置当前会话专属的临时请求头密钥，可在 HTTP MCP 请求头中通过 ${SESSION_SECRET:KEY} 引用。"
      size="sm"
      closeDisabled={busy}
      {...(p.finalFocus ? { finalFocus: p.finalFocus } : {})}
    >
      <div className="flex min-w-0 flex-col gap-5">
        <div className="flex items-start gap-2.5 rounded-card border border-line bg-sunken px-3.5 py-3 text-xs text-muted-foreground">
          <ShieldCheck className="mt-0.5 size-4 shrink-0 text-fg" aria-hidden="true" />
          <div className="min-w-0 space-y-1">
            <p className="font-medium text-fg">仅注入外部 HTTP MCP 请求头，绝不进入模型提示词</p>
            <p>密钥保存在临时会话存储中，自写入起 24 小时后自动过期销毁；已保存的值仅脱敏展示末位。</p>
          </div>
        </div>

        {p.canManage && p.conversationId && (
          <form
            noValidate
            aria-busy={upsertMut.isPending}
            className="rounded-card border border-line bg-surface p-4"
            onSubmit={form.handleSubmit((v) => {
              if (!busy) upsertMut.mutate(v);
            })}
          >
            <FieldGroup className="gap-3.5">
              <Field data-disabled={busy} data-invalid={Boolean(form.formState.errors.key)}>
                <FieldLabel htmlFor="session-secret-key">密钥键名</FieldLabel>
                <Input
                  id="session-secret-key"
                  placeholder="例如 GITHUB_TOKEN"
                  className="font-mono text-xs"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                  aria-invalid={Boolean(form.formState.errors.key)}
                  {...form.register('key')}
                />
                <FieldDescription>仅限字母、数字和下划线；同名键将覆盖旧值并续期 24 小时。</FieldDescription>
                <FieldError>{form.formState.errors.key?.message}</FieldError>
              </Field>
              <Field data-disabled={busy} data-invalid={Boolean(form.formState.errors.value)}>
                <FieldLabel htmlFor="session-secret-value">密钥值</FieldLabel>
                <PasswordInput name={valueName} autoComplete="off" disabled={busy}>
                  <PasswordInputControl
                    id="session-secret-value"
                    placeholder="输入临时凭证或 Token"
                    aria-invalid={Boolean(form.formState.errors.value)}
                    {...valueField}
                  />
                  <PasswordInputToggle />
                </PasswordInput>
                <FieldError>{form.formState.errors.value?.message}</FieldError>
              </Field>
              <div className="flex justify-end">
                <Button type="submit" size="sm" disabled={busy} aria-busy={upsertMut.isPending}>
                  <Plus data-icon="inline-start" aria-hidden="true" />
                  {upsertMut.isPending ? '保存中…' : '保存密钥'}
                </Button>
              </div>
            </FieldGroup>
          </form>
        )}

        <div className="flex min-w-0 flex-col gap-2.5">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-medium text-muted-foreground">已配置的临时密钥（{items.length}）</h2>
          </div>

          {!p.conversationId ? (
            <EmptyState
              variant="idle"
              scale="panel"
              icon={<KeyRound className="size-5" aria-hidden="true" />}
              title="发送消息后可配置会话密钥"
              description="请先发起对话创建会话，再为当前会话添加临时 MCP 密钥。"
            />
          ) : list.isPending ? (
            <LoadingState rows={3} />
          ) : list.isError ? (
            <ErrorState error={list.error} onRetry={() => void list.refetch()} />
          ) : items.length === 0 ? (
            <EmptyState
              variant="idle"
              scale="panel"
              icon={<KeyRound className="size-5" aria-hidden="true" />}
              title="暂无会话密钥"
              description="添加后可在 HTTP MCP 请求头中使用 ${SESSION_SECRET:KEY} 占位符引用。"
            />
          ) : (
            <ul className="flex min-w-0 flex-col gap-2">
              {items.map((item) => {
                const refExpr = `\${SESSION_SECRET:${item.key}}`;
                const isDeleting = deletingKey === item.key && deleteMut.isPending;
                return (
                  <li
                    key={item.key}
                    className="flex min-w-0 flex-col gap-2 rounded-card border border-line bg-surface px-3.5 py-3"
                  >
                    <div className="flex min-w-0 items-center justify-between gap-2">
                      <span className="min-w-0 truncate font-mono text-xs font-medium text-fg">{item.key}</span>
                      <div className="flex shrink-0 items-center gap-1">
                        <CopyButton value={refExpr} label={`复制引用 ${refExpr}`} variant="ghost" />
                        {p.canManage && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`删除会话密钥 ${item.key}`}
                            disabled={busy}
                            aria-busy={isDeleting}
                            onClick={() => {
                              setDeletingKey(item.key);
                              deleteMut.mutate(item.key, { onSettled: () => setDeletingKey(null) });
                            }}
                          >
                            <Trash2 className="size-3.5 text-danger" aria-hidden="true" />
                          </Button>
                        )}
                      </div>
                    </div>
                    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-2xs text-muted-foreground">
                      <span className="rounded-tag bg-sunken px-1.5 py-0.5 font-mono text-fg">{item.maskedValue}</span>
                      <span className="inline-flex items-center gap-1 tabular-nums">
                        <Clock className="size-3 shrink-0" aria-hidden="true" />
                        {formatDateTime(item.updatedAt)}
                      </span>
                    </div>
                    <p className="truncate font-mono text-2xs text-muted-foreground" title={refExpr}>
                      {refExpr}
                    </p>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </InspectorSheet>
  );
}
