import { businessIdSchema, dataDomainIdentityInputSchema } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useFieldArray } from 'react-hook-form';
import { z } from 'zod';
import { FormDialog, FormField } from '../../components/form-fields.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { RequiredMark } from '../../components/required-mark.js';
import { SearchInput } from '../../components/search-input.js';
import { FieldError, FieldLegend, FieldSet } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { Listbox, ListboxItem, ListboxItemIndicator } from '../../components/ui/listbox.js';
import type { DataDomainIdentity } from '../../lib/api.js';
import { errorMessage } from '../../lib/api.js';
import { accountQuery, useUpsertDataDomainIdentity } from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useDebouncedValue } from '../../lib/use-debounced-value.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import {
  KeyValueRowEditor,
  keyValueRowIssues,
  refineKeyValueRows,
  rowsToRecord,
} from './key-value-rows.js';

const propertyRowMessages = {
  emptyKey: (index: number) => `第 ${index + 1} 行：请填写属性名`,
  duplicate: (index: number) => `第 ${index + 1} 行：属性名重复，请合并`,
};

const identityFormSchema = z
  .object({
    businessId: businessIdSchema,
    properties: z.array(z.object({ key: z.string(), value: z.string() })),
  })
  .superRefine((values, ctx) => {
    const { keyType, valueType } = dataDomainIdentityInputSchema.shape.properties;
    refineKeyValueRows(ctx, {
      path: 'properties',
      rows: values.properties,
      issues: keyValueRowIssues(values.properties, propertyRowMessages),
      emptyMessage: '请至少填写一项属性',
      keyType,
      valueType,
      skipEmptyRows: false,
    });
  });

type FormValues = z.infer<typeof identityFormSchema>;

function identityToForm(identity: DataDomainIdentity): FormValues {
  const rows = Object.entries(identity.properties).map(([key, value]) => ({ key, value }));
  return {
    businessId: identity.businessId,
    properties: rows.length > 0 ? rows : [{ key: '', value: '' }],
  };
}

const emptyForm: FormValues = {
  businessId: '',
  properties: [{ key: '', value: '' }],
};

function BusinessUserPicker({
  selected,
  enabled,
  disabled,
  invalid,
  errorId,
  onSelect,
}: {
  selected: string;
  enabled: boolean;
  disabled: boolean;
  invalid: boolean;
  errorId: string;
  onSelect: (businessId: string) => void;
}) {
  const [query, setQuery] = useState('');
  const settled = useDebouncedValue(query.trim(), 300);
  const accounts = useQuery({
    ...accountQuery({ q: settled, limit: 20, offset: 0 }),
    enabled,
  });
  const items = accounts.data?.items ?? [];
  return (
    <div className="flex flex-col gap-2">
      <SearchInput
        inputId="data-domain-identity-business"
        label="搜索业务用户"
        placeholder="搜索姓名或业务 ID…"
        value={query}
        onChange={setQuery}
      />
      <ListStateBoundary
        isLoading={accounts.isPending}
        error={accounts.error}
        onRetry={() => void accounts.refetch()}
        loadingRows={2}
        isEmpty={items.length === 0}
        isFiltered
        filteredEmpty={{ title: '没有匹配的业务用户', scale: 'inline' }}
      >
        <Listbox
          aria-label="可选择的业务用户"
          value={selected || null}
          disabled={disabled}
          aria-invalid={invalid ? true : undefined}
          aria-describedby={invalid ? errorId : undefined}
          onValueChange={(next) => {
            if (next !== null) onSelect(next);
          }}
          className="max-h-48 overflow-y-auto"
        >
          {items.map((account) => (
            <ListboxItem
              key={account.businessId}
              value={account.businessId}
              label={account.name || account.businessId}
              size="md"
            >
              <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5 text-start">
                <span className="truncate">{account.name || account.businessId}</span>
                <span className="truncate font-mono text-xs text-muted-foreground">
                  {account.businessId}
                  {account.status === 'active' ? '' : ' · 已停用'}
                </span>
              </span>
              <ListboxItemIndicator />
            </ListboxItem>
          ))}
        </Listbox>
      </ListStateBoundary>
    </div>
  );
}

export function IdentityDialog({
  dataDomainId,
  identity,
  canReadAccounts,
  getReturnFocus,
  onClose,
}: {
  dataDomainId: string;
  identity: DataDomainIdentity | null;
  canReadAccounts: boolean;
  getReturnFocus: () => HTMLElement | null;
  onClose: () => void;
}) {
  const upsert = useUpsertDataDomainIdentity();
  const form = useZodForm(identityFormSchema, {
    defaultValues: identity ? identityToForm(identity) : emptyForm,
  });
  const { register, control, setValue, watch, handleSubmit, reset, formState } = form;
  const { fields, append, remove } = useFieldArray({ control, name: 'properties' });
  const { errors, isDirty } = formState;
  const businessId = watch('businessId');
  const [submitError, setSubmitError] = useState<string | null>(null);
  const pending = upsert.isPending;

  const submit = handleSubmit(async (values) => {
    if (pending) return;
    setSubmitError(null);
    try {
      await upsert.mutateAsync({
        id: dataDomainId,
        businessId: values.businessId,
        properties: rowsToRecord(values.properties),
      });
      reset(values);
      toastSuccess(identity ? '已保存身份属性' : '已添加身份属性');
      onClose();
    } catch (error) {
      setSubmitError(errorMessage(error));
    }
  });

  const propertiesError = errors.properties?.root?.message ?? errors.properties?.message;

  return (
    <FormDialog
      open
      onClose={onClose}
      title={identity ? `编辑身份 · ${identity.businessId}` : '新增身份'}
      formId="data-domain-identity-form"
      finalFocus={getReturnFocus}
      isDirty={isDirty}
      isSubmitting={pending}
      submitLabel={identity ? '保存更改' : '添加'}
      submitDisabled={identity !== null && !isDirty}
      onSubmit={submit}
      error={submitError}
      confirmDiscard={{ closeDraft: '填写的内容会丢失。', draft: '填写的内容会丢失。' }}
    >
      {!identity && canReadAccounts ? (
        <FieldSet data-disabled={pending} className="gap-2">
          <FieldLegend
            variant="label"
            tone={errors.businessId ? 'danger' : 'default'}
            className="mb-0"
          >
            业务用户
            <RequiredMark />
          </FieldLegend>
          <BusinessUserPicker
            selected={businessId}
            enabled={canReadAccounts}
            disabled={pending}
            invalid={Boolean(errors.businessId)}
            errorId="data-domain-identity-business-error"
            onSelect={(next) =>
              setValue('businessId', next, { shouldDirty: true, shouldValidate: true })
            }
          />
          <FieldError id="data-domain-identity-business-error">
            {errors.businessId?.message}
          </FieldError>
        </FieldSet>
      ) : (
        <FormField
          label="业务用户"
          htmlFor="data-domain-identity-business"
          required
          disabled={pending}
          error={errors.businessId?.message}
        >
          {identity ? (
            <Input
              id="data-domain-identity-business"
              value={identity.businessId}
              readOnly
              className="font-mono"
            />
          ) : (
            <Input
              {...register('businessId')}
              id="data-domain-identity-business"
              placeholder="业务 ID"
              autoComplete="off"
              className="font-mono"
              disabled={pending}
              aria-invalid={Boolean(errors.businessId)}
            />
          )}
        </FormField>
      )}
      <FormField
        label="属性"
        disabled={pending}
        description="属性用于把业务用户映射到数据域中的身份过滤条件；属性名不能重复。"
      >
        <KeyValueRowEditor
          rows={fields}
          prefix="data-domain-identity"
          keyAriaLabel="属性名"
          valueAriaLabel="属性值"
          removeLabel="属性"
          addLabel="添加属性"
          rootErrorId="data-domain-identity-properties-error"
          rootError={propertiesError}
          disabled={pending}
          registerKey={(index) => register(`properties.${index}.key` as const)}
          registerValue={(index) => register(`properties.${index}.value` as const)}
          keyError={(index) => errors.properties?.[index]?.key?.message}
          valueError={(index) => errors.properties?.[index]?.value?.message}
          onAppend={() => append({ key: '', value: '' })}
          onRemove={remove}
        />
      </FormField>
    </FormDialog>
  );
}
