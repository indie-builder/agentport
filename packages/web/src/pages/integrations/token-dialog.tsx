import type { ApiToken } from '@agentport/shared';
import { type ApiTokenCreateResult, apiTokenCreateInputSchema } from '@agentport/shared';
import { useState } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import { FormDialog, FormField } from '../../components/form-fields.js';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import { MappedStatusBadge, type StatusMapEntry } from '../../components/list-scaffold.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import { createDateInputController, DateInput } from '../../components/ui/date-input.js';
import { FieldGroup } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { errorMessage } from '../../lib/api.js';
import { formatDateTime } from '../../lib/format.js';
import { useCreateApiToken } from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import {
  CheckboxGroupField,
  CopyableValue,
  CopyInputField,
  DetailList,
  SCOPE_LABEL,
  SCOPE_OPTIONS,
} from './shared.js';

export type TokenState = 'active' | 'expired' | 'revoked';

export const TOKEN_STATUS_MAP: Record<TokenState, StatusMapEntry & { rank: number }> = {
  active: { label: '有效', tone: 'success', rank: 0 },
  expired: { label: '已过期', tone: 'warn', rank: 1 },
  revoked: { label: '已撤销', tone: 'danger', rank: 2 },
};

export function getTokenState(token: ApiToken): TokenState {
  if (token.revokedAt) return 'revoked';
  if (token.expiresAt && Date.parse(token.expiresAt) <= Date.now()) return 'expired';
  return 'active';
}

export function formatTokenExpiry(expiresAt: string | null) {
  return expiresAt ? formatDateTime(expiresAt) : '永不过期';
}

const tokenFormSchema = z.object({
  name: apiTokenCreateInputSchema.shape.name,
  scopes: apiTokenCreateInputSchema.shape.scopes,
  expiresAt: z
    .string()
    .optional()
    .refine((v) => !v || !Number.isNaN(Date.parse(v)), '请输入合法的日期时间'),
});

export function ApiTokenDialog({ onClose }: { onClose: () => void }) {
  const create = useCreateApiToken();
  const { register, control, handleSubmit, formState } = useZodForm(tokenFormSchema, {
    defaultValues: { name: '', scopes: [], expiresAt: '' },
  });
  const { errors, isDirty } = formState;
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<ApiTokenCreateResult | null>(null);
  const [expiresController] = useState(createDateInputController);
  const pending = create.isPending && !created;

  const submit = handleSubmit(
    async (values) => {
      if (pending) return;
      setError(null);
      try {
        const result = await create.mutateAsync({
          name: values.name,
          scopes: values.scopes,
          ...(values.expiresAt ? { expiresAt: new Date(values.expiresAt).toISOString() } : {}),
        });
        setCreated(result);
        create.reset();
        toastSuccess('令牌已创建');
      } catch (cause) {
        setError(errorMessage(cause));
      }
    },
    () => setError(null),
  );

  return (
    <FormDialog
      onClose={onClose}
      title={created ? '复制令牌' : '新建令牌'}
      description={
        created ? '令牌只显示一次，关闭后无法再次查看。' : '令牌用于外部系统调用开放 API。'
      }
      size="md"
      isDirty={!created && isDirty}
      isSubmitting={pending}
      {...(created ? {} : { onSubmit: submit })}
      submitLabel="新建令牌"
      submittingLabel="正在创建…"
      error={error}
      {...(created
        ? {
            footer: (controls) => (
              <div className="flex justify-end">
                <Button onClick={controls.finish}>完成</Button>
              </div>
            ),
          }
        : {})}
    >
      {created ? (
        <FieldGroup className="gap-5">
          <CopyInputField
            id="api-token-value"
            label="令牌"
            value={created.token}
            copyLabel="复制令牌"
            secret
          />
        </FieldGroup>
      ) : (
        <FieldGroup className="gap-5">
          <FormField
            label="名称"
            htmlFor="api-token-name"
            required
            disabled={pending}
            error={errors.name?.message}
            errorId="api-token-name-error"
          >
            <Input
              id="api-token-name"
              autoComplete="off"
              disabled={pending}
              aria-invalid={Boolean(errors.name)}
              aria-describedby={errors.name ? 'api-token-name-error' : undefined}
              {...register('name')}
            />
          </FormField>
          <CheckboxGroupField
            control={control}
            name="scopes"
            idPrefix="api-token-scope"
            legend="权限范围"
            options={SCOPE_OPTIONS}
            disabled={pending}
            error={errors.scopes?.message}
            errorId="api-token-scopes-error"
          />
          <FormField
            label="过期时间"
            htmlFor="api-token-expires"
            disabled={pending}
            description="留空表示永不过期。"
            error={errors.expiresAt?.message}
            errorId="api-token-expires-error"
          >
            <Controller
              control={control}
              name="expiresAt"
              render={({ field }) => (
                <DateInput
                  controller={expiresController}
                  ref={(node) =>
                    field.ref(node ? { focus: () => expiresController.focus() } : null)
                  }
                  id="api-token-expires"
                  granularity="minute"
                  hourCycle={24}
                  value={field.value || null}
                  onValueChange={(next) => field.onChange(next ?? '')}
                  onBlur={(e) => {
                    if (
                      !(
                        e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)
                      )
                    )
                      field.onBlur();
                  }}
                  disabled={pending}
                  aria-invalid={Boolean(errors.expiresAt)}
                  aria-describedby={errors.expiresAt ? 'api-token-expires-error' : undefined}
                />
              )}
            />
          </FormField>
        </FieldGroup>
      )}
    </FormDialog>
  );
}

export function TokenInspectorSheet({
  token,
  open,
  onOpenChange,
  onOpenChangeComplete,
  canManage,
  finalFocus,
  onRevoke,
}: {
  token: ApiToken | null;
  open: boolean;
  onOpenChange: (next: boolean) => void;
  onOpenChangeComplete: (next: boolean) => void;
  canManage: boolean;
  finalFocus: () => HTMLElement | null;
  onRevoke: (token: ApiToken) => void;
}) {
  return (
    <InspectorSheet
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={onOpenChangeComplete}
      size="md"
      title={token?.name ?? '令牌详情'}
      eyebrow={
        token ? <MappedStatusBadge value={getTokenState(token)} map={TOKEN_STATUS_MAP} /> : null
      }
      description={token ? `创建于 ${formatDateTime(token.createdAt)}` : undefined}
      finalFocus={finalFocus}
      footer={
        canManage && token && !token.revokedAt ? (
          <div className="flex items-center justify-end gap-2">
            <Button variant="destructive" size="sm" onClick={() => onRevoke(token)}>
              撤销令牌
            </Button>
          </div>
        ) : undefined
      }
    >
      {token ? (
        <div className="flex flex-col gap-6">
          <section className="flex flex-col gap-3">
            <h2 className="text-sm font-medium text-fg">基本信息</h2>
            <DetailList
              rows={[
                {
                  label: '令牌 ID',
                  value: <CopyableValue value={token.id} copyLabel="复制令牌 ID" />,
                },
                { label: '前缀', value: <span className="font-mono">{token.tokenPrefix}…</span> },
                {
                  label: '请求头',
                  value: (
                    <span className="[overflow-wrap:anywhere] font-mono">
                      Authorization: Bearer &lt;token&gt;
                    </span>
                  ),
                },
                {
                  label: '过期时间',
                  value: <span className="tabular-nums">{formatTokenExpiry(token.expiresAt)}</span>,
                },
                {
                  label: '最近使用',
                  value: <span className="tabular-nums">{formatDateTime(token.lastUsedAt)}</span>,
                },
                {
                  label: '创建时间',
                  value: <span className="tabular-nums">{formatDateTime(token.createdAt)}</span>,
                },
                ...(token.revokedAt
                  ? [
                      {
                        label: '撤销时间',
                        value: (
                          <span className="tabular-nums text-danger">
                            {formatDateTime(token.revokedAt)}
                          </span>
                        ),
                      },
                    ]
                  : []),
              ]}
            />
          </section>
          <section className="flex flex-col gap-3 border-t border-line pt-5">
            <h2 className="text-sm font-medium text-fg">权限范围</h2>
            <ul className="flex flex-col gap-2">
              {token.scopes.map((s) => (
                <li key={s} className="flex items-center justify-between gap-2 text-xs">
                  <span className="text-fg">{SCOPE_LABEL[s]}</span>
                  <StatusBadge tone="mono">{s}</StatusBadge>
                </li>
              ))}
            </ul>
          </section>
          <section className="flex flex-col gap-2 border-t border-line pt-5">
            <h2 className="text-sm font-medium text-fg">密钥策略</h2>
            <p className="text-xs leading-relaxed text-muted-foreground">
              完整令牌仅在创建完成时展示一次，系统不保存明文。如密钥遗失或怀疑泄漏，请立即撤销当前令牌并重新创建。
            </p>
          </section>
        </div>
      ) : null}
    </InspectorSheet>
  );
}
