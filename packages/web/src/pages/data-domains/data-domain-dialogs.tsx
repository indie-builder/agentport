import {
  businessIdSchema,
  dataDomainIdentityInputSchema,
  dataDomainInputSchema,
  dataDomainQueryApprovalModeSchema,
} from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { type UseFormRegisterReturn, useFieldArray } from 'react-hook-form';
import { z } from 'zod';
import { FormDialog, FormField, RhfInput, RhfTextarea } from '../../components/form-fields.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { RequiredMark } from '../../components/required-mark.js';
import { SearchInput } from '../../components/search-input.js';
import { Button } from '../../components/ui/button.js';
import { FieldDescription, FieldError, FieldLegend, FieldSet } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { Listbox, ListboxItem, ListboxItemIndicator } from '../../components/ui/listbox.js';
import { ToggleGroup, ToggleGroupItem } from '../../components/ui/toggle-group.js';
import type { DataDomain, DataDomainIdentity } from '../../lib/api.js';
import { errorMessage } from '../../lib/api.js';
import { fieldErrors } from '../../lib/form.js';
import {
  accountQuery,
  useCreateDataDomain,
  useTestDataDomainConnection,
  useUpdateDataDomain,
  useUpsertDataDomainIdentity,
} from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useDebouncedValue } from '../../lib/use-debounced-value.js';
import { useZodForm } from '../../lib/use-zod-form.js';

type KeyValueRow = { key: string; value: string };
type KeyValueMessages = {
  emptyKey: (i: number) => string;
  duplicate: (i: number, prev: number) => string;
};

const firstIssueMsg = (schema: z.ZodType, value: unknown, fallback: string) => {
  const parsed = schema.safeParse(value);
  if (parsed.success) return null;
  const issue = parsed.error.issues[0];
  return issue ? (Object.values(fieldErrors([issue]))[0] ?? issue.message) : fallback;
};

function keyValueRowIssues(rows: KeyValueRow[], msg: KeyValueMessages) {
  const issues: Array<{ index: number; message: string }> = [];
  const seen = new Map<string, number>();
  for (const [index, row] of rows.entries()) {
    const key = row.key.trim();
    if (key === '' && row.value === '') continue;
    if (key === '') issues.push({ index, message: msg.emptyKey(index) });
    else if (seen.has(key))
      issues.push({ index, message: msg.duplicate(index, seen.get(key) ?? 0) });
    else seen.set(key, index);
  }
  return issues;
}

const rowsToRecord = (rows: KeyValueRow[]): Record<string, string> =>
  Object.fromEntries(rows.flatMap((r) => (r.key.trim() ? [[r.key.trim(), r.value] as const] : [])));

function refineKeyValueRows(
  ctx: z.RefinementCtx,
  opts: {
    path: string;
    rows: KeyValueRow[];
    messages: KeyValueMessages;
    emptyMessage: string | null;
    keyType: z.ZodType<string>;
    valueType: z.ZodType<string>;
    skipEmptyRows: boolean;
  },
) {
  const issues = keyValueRowIssues(opts.rows, opts.messages);
  for (const issue of issues)
    ctx.addIssue({ code: 'custom', path: [opts.path, issue.index, 'key'], message: issue.message });
  if (!opts.rows.some((r) => r.key.trim() !== '' || r.value !== '')) {
    if (opts.emptyMessage !== null)
      ctx.addIssue({ code: 'custom', path: [opts.path], message: opts.emptyMessage });
    return;
  }
  if (issues.length > 0) return;
  for (const [index, row] of opts.rows.entries()) {
    if (opts.skipEmptyRows && row.key.trim() === '' && row.value === '') continue;
    for (const [field, schema, val] of [
      ['key', opts.keyType, row.key.trim()],
      ['value', opts.valueType, row.value],
    ] as const) {
      const msg = firstIssueMsg(schema, val, '');
      if (msg) ctx.addIssue({ code: 'custom', path: [opts.path, index, field], message: msg });
    }
  }
}

type KeyValueFieldErrors = {
  root?: { message?: string | undefined } | undefined;
  message?: string | undefined;
  [index: number]:
    | {
        key?: { message?: string | undefined } | undefined;
        value?: { message?: string | undefined } | undefined;
      }
    | undefined;
};

function KeyValueRowEditor(p: {
  fields: readonly { id: string }[];
  onAppend: () => void;
  onRemove: (index: number) => void;
  registerField: (index: number, field: 'key' | 'value') => UseFormRegisterReturn;
  fieldErr: KeyValueFieldErrors | undefined;
  prefix: string;
  keyAriaLabel: string;
  valueAriaLabel: string;
  removeLabel: string;
  addLabel: string;
  rootErrorId: string;
  disabled: boolean;
  secretValue?: boolean;
  extraActions?: ReactNode;
}) {
  const rootError = p.fieldErr?.root?.message ?? p.fieldErr?.message;

  return (
    <>
      <div className="flex flex-col gap-2">
        {p.fields.map((row, index) => {
          const ke = p.fieldErr?.[index]?.key?.message;
          const ve = p.fieldErr?.[index]?.value?.message;
          return (
            <div key={row.id} className="flex flex-col gap-1">
              <div className="flex items-center gap-2">
                <Input
                  {...p.registerField(index, 'key')}
                  aria-label={`第 ${index + 1} 项${p.keyAriaLabel}`}
                  placeholder="key"
                  className="w-40 shrink-0 font-mono text-xs"
                  autoComplete="off"
                  disabled={p.disabled}
                  aria-invalid={Boolean(ke)}
                  aria-describedby={
                    ke
                      ? `${p.prefix}-${index}-key-error`
                      : index === 0 && rootError
                        ? p.rootErrorId
                        : undefined
                  }
                />
                <Input
                  {...p.registerField(index, 'value')}
                  aria-label={`第 ${index + 1} 项${p.valueAriaLabel}`}
                  placeholder="value"
                  className="min-w-0 flex-1 font-mono text-xs"
                  autoComplete="off"
                  disabled={p.disabled}
                  aria-invalid={Boolean(ve)}
                  aria-describedby={ve ? `${p.prefix}-${index}-value-error` : undefined}
                  {...(p.secretValue ? { 'data-agent-secret': true } : {})}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`移除第 ${index + 1} 项${p.removeLabel}`}
                  disabled={p.disabled}
                  onClick={() => p.onRemove(index)}
                >
                  <Trash2 />
                </Button>
              </div>
              <FieldError id={`${p.prefix}-${index}-key-error`}>{ke}</FieldError>
              <FieldError id={`${p.prefix}-${index}-value-error`}>{ve}</FieldError>
            </div>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={p.disabled}
          aria-invalid={Boolean(rootError)}
          aria-describedby={rootError ? p.rootErrorId : undefined}
          onClick={p.onAppend}
        >
          <Plus data-icon="inline-start" /> {p.addLabel}
        </Button>
        {p.extraActions}
      </div>
      <FieldError id={p.rootErrorId}>{rootError}</FieldError>
    </>
  );
}

const connectionRowMessages: KeyValueMessages = {
  emptyKey: (i) => `第 ${i + 1} 行：请填写配置项名称`,
  duplicate: (i, prev) => `第 ${i + 1} 行：与第 ${prev + 1} 行重复，请合并`,
};

const dataDomainFormSchema = (requireConnection: boolean) =>
  z
    .object({
      name: dataDomainInputSchema.shape.name,
      slug: dataDomainInputSchema.shape.slug,
      description: dataDomainInputSchema.shape.description,
      datasource: dataDomainInputSchema.shape.datasource,
      connection: z.array(z.object({ key: z.string(), value: z.string() })),
      queryApprovalMode: dataDomainQueryApprovalModeSchema,
    })
    .superRefine((values, ctx) =>
      refineKeyValueRows(ctx, {
        path: 'connection',
        rows: values.connection,
        messages: connectionRowMessages,
        emptyMessage: requireConnection ? '请至少填写一项连接配置' : null,
        ...dataDomainInputSchema.shape.connection,
        skipEmptyRows: true,
      }),
    );

type DomainFormValues = z.infer<ReturnType<typeof dataDomainFormSchema>>;

const domainToForm = (d?: DataDomain | null): DomainFormValues => ({
  name: d?.name ?? '',
  slug: d?.slug ?? '',
  description: d?.description ?? '',
  datasource: d?.datasource ?? 'duckdb',
  connection: [{ key: '', value: '' }],
  queryApprovalMode: d?.queryApprovalMode ?? 'off',
});

export function DataDomainFormDialog(p: {
  domain: DataDomain | null;
  canTest: boolean;
  onClose: () => void;
  onSaved: (domain: DataDomain, created: boolean) => void;
  getReturnFocus: () => HTMLElement | null;
}) {
  const creating = p.domain === null;
  const create = useCreateDataDomain();
  const update = useUpdateDataDomain();
  const test = useTestDataDomainConnection();
  const { register, control, getValues, setValue, reset, watch, handleSubmit, formState } =
    useZodForm(dataDomainFormSchema(creating), { defaultValues: domainToForm(p.domain) });
  const connectionArray = useFieldArray({ control, name: 'connection' });
  const { errors, isDirty } = formState;
  const [testResult, setTestResult] = useState<{ ok: boolean; error?: string | undefined } | null>(
    null,
  );
  const [submitError, setSubmitError] = useState<string | null>(null);
  const busy = create.isPending || update.isPending || test.isPending;

  useEffect(() => {
    const sub = watch((_values, { name }) => {
      if (name === 'datasource' || name?.startsWith('connection')) setTestResult(null);
    });
    return () => sub.unsubscribe();
  }, [watch]);

  const runTest = async () => {
    const values = getValues();
    const rowIssue = keyValueRowIssues(values.connection, connectionRowMessages)[0];
    if (rowIssue) return setTestResult({ ok: false, error: rowIssue.message });
    const connection = rowsToRecord(values.connection);
    if (Object.keys(connection).length === 0)
      return setTestResult({ ok: false, error: '请先填写连接配置' });
    const err =
      firstIssueMsg(dataDomainInputSchema.shape.connection, connection, '请检查连接配置') ??
      firstIssueMsg(dataDomainInputSchema.shape.datasource, values.datasource, '请填写数据源');
    if (err) return setTestResult({ ok: false, error: err });
    setTestResult(null);
    try {
      setTestResult(await test.mutateAsync({ datasource: values.datasource, connection }));
    } catch (error) {
      setTestResult({ ok: false, error: errorMessage(error) });
    }
  };

  const submit = handleSubmit(async (values) => {
    if (busy) return;
    const connection = rowsToRecord(values.connection);
    const base = {
      name: values.name,
      slug: values.slug,
      description: values.description,
      datasource: values.datasource,
      queryApprovalMode: values.queryApprovalMode,
    };
    setSubmitError(null);
    try {
      const saved = p.domain
        ? await update.mutateAsync({
            id: p.domain.id,
            patch: { ...base, ...(Object.keys(connection).length > 0 ? { connection } : {}) },
          })
        : await create.mutateAsync({ ...base, connection });
      reset(domainToForm(saved));
      toastSuccess(p.domain ? '已保存' : `已创建「${saved.name}」`);
      p.onSaved(saved, !p.domain);
    } catch (error) {
      setSubmitError(errorMessage(error));
    }
  });

  return (
    <FormDialog
      open
      onClose={p.onClose}
      title={creating ? '新建数据域' : `编辑「${p.domain?.name ?? ''}」`}
      formId="data-domain-form"
      finalFocus={p.getReturnFocus}
      isDirty={isDirty}
      isSubmitting={busy}
      submitLabel={creating ? '创建' : '保存更改'}
      submittingLabel="保存中…"
      submitDisabled={!creating && !isDirty}
      onSubmit={submit}
      error={submitError}
      confirmDiscard={{ closeDraft: '填写的内容会丢失。', draft: '填写的内容会丢失。' }}
    >
      <RhfInput
        control={control}
        name="name"
        id="data-domain-name"
        label="名称"
        required
        disabled={busy}
        autoComplete="off"
      />
      <RhfInput
        control={control}
        name="slug"
        id="data-domain-slug"
        label="标识"
        required
        disabled={busy}
        autoComplete="off"
        placeholder="sales-db"
        inputClassName="font-mono"
        description={errors.slug ? undefined : '小写字母、数字、- 和 _。'}
      />
      <RhfTextarea
        control={control}
        name="description"
        id="data-domain-description"
        label="描述"
        rows={3}
        disabled={busy}
      />
      <RhfInput
        control={control}
        name="datasource"
        id="data-domain-datasource"
        label="数据源"
        required
        disabled={busy}
        autoComplete="off"
        inputClassName="font-mono"
      />
      <FormField label="连接配置" required={creating} disabled={busy}>
        <KeyValueRowEditor
          fields={connectionArray.fields}
          onAppend={() => connectionArray.append({ key: '', value: '' })}
          onRemove={connectionArray.remove}
          registerField={(index, field) => register(`connection.${index}.${field}`)}
          fieldErr={errors.connection}
          prefix="data-domain-connection"
          keyAriaLabel="配置名"
          valueAriaLabel="配置值"
          removeLabel="连接配置"
          addLabel="添加配置项"
          rootErrorId="data-domain-connection-error"
          disabled={busy}
          secretValue
          extraActions={
            p.canTest ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                aria-busy={test.isPending}
                onClick={() => void runTest()}
              >
                {test.isPending ? '测试中…' : '测试连接'}
              </Button>
            ) : null
          }
        />
        {testResult ? (
          <p
            role="status"
            className={testResult.ok ? 'text-sm text-success' : 'text-sm text-danger'}
          >
            {testResult.ok ? '连接成功' : `连接失败：${testResult.error ?? '未知错误'}`}
          </p>
        ) : null}
        {p.domain ? (
          <FieldDescription>连接配置不回显；留空则保留现有配置。</FieldDescription>
        ) : null}
      </FormField>
      <FormField label="查询审批" disabled={busy}>
        <ToggleGroup
          disabled={busy}
          aria-label="查询审批模式"
          variant="outline"
          value={[watch('queryApprovalMode')]}
          onValueChange={(values) => {
            const next = values[0];
            if (next === 'off' || next === 'all')
              setValue('queryApprovalMode', next, { shouldDirty: true });
          }}
        >
          <ToggleGroupItem value="off">关闭</ToggleGroupItem>
          <ToggleGroupItem value="all">每次查询需审批</ToggleGroupItem>
        </ToggleGroup>
      </FormField>
    </FormDialog>
  );
}

const identityFormSchema = z
  .object({
    businessId: businessIdSchema,
    properties: z.array(z.object({ key: z.string(), value: z.string() })),
  })
  .superRefine((values, ctx) =>
    refineKeyValueRows(ctx, {
      path: 'properties',
      rows: values.properties,
      messages: {
        emptyKey: (i) => `第 ${i + 1} 行：请填写属性名`,
        duplicate: (i) => `第 ${i + 1} 行：属性名重复，请合并`,
      },
      emptyMessage: '请至少填写一项属性',
      ...dataDomainIdentityInputSchema.shape.properties,
      skipEmptyRows: false,
    }),
  );

function BusinessUserPicker(p: {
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
    enabled: p.enabled,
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
          value={p.selected || null}
          disabled={p.disabled}
          aria-invalid={p.invalid ? true : undefined}
          aria-describedby={p.invalid ? p.errorId : undefined}
          onValueChange={(next) => next !== null && p.onSelect(next)}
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

export function IdentityDialog(p: {
  dataDomainId: string;
  identity: DataDomainIdentity | null;
  canReadAccounts: boolean;
  getReturnFocus: () => HTMLElement | null;
  onClose: () => void;
}) {
  const upsert = useUpsertDataDomainIdentity();
  const rows = p.identity
    ? Object.entries(p.identity.properties).map(([key, value]) => ({ key, value }))
    : [];
  const { register, control, setValue, watch, handleSubmit, reset, formState } = useZodForm(
    identityFormSchema,
    {
      defaultValues: {
        businessId: p.identity?.businessId ?? '',
        properties: rows.length > 0 ? rows : [{ key: '', value: '' }],
      },
    },
  );
  const propertiesArray = useFieldArray({ control, name: 'properties' });
  const { errors, isDirty } = formState;
  const [submitError, setSubmitError] = useState<string | null>(null);
  const pending = upsert.isPending;

  const submit = handleSubmit(async (values) => {
    if (pending) return;
    setSubmitError(null);
    try {
      await upsert.mutateAsync({
        id: p.dataDomainId,
        businessId: values.businessId,
        properties: rowsToRecord(values.properties),
      });
      reset(values);
      toastSuccess(p.identity ? '已保存身份属性' : '已添加身份属性');
      p.onClose();
    } catch (error) {
      setSubmitError(errorMessage(error));
    }
  });

  return (
    <FormDialog
      open
      onClose={p.onClose}
      title={p.identity ? `编辑身份 · ${p.identity.businessId}` : '新增身份'}
      formId="data-domain-identity-form"
      finalFocus={p.getReturnFocus}
      isDirty={isDirty}
      isSubmitting={pending}
      submitLabel={p.identity ? '保存更改' : '添加'}
      submitDisabled={p.identity !== null && !isDirty}
      onSubmit={submit}
      error={submitError}
      confirmDiscard={{ closeDraft: '填写的内容会丢失。', draft: '填写的内容会丢失。' }}
    >
      {!p.identity && p.canReadAccounts ? (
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
            selected={watch('businessId')}
            enabled={p.canReadAccounts}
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
      ) : p.identity ? (
        <FormField label="业务用户" htmlFor="data-domain-identity-business" required>
          <Input
            id="data-domain-identity-business"
            value={p.identity.businessId}
            readOnly
            className="font-mono"
          />
        </FormField>
      ) : (
        <RhfInput
          control={control}
          name="businessId"
          id="data-domain-identity-business"
          label="业务用户"
          required
          disabled={pending}
          placeholder="业务 ID"
          autoComplete="off"
          inputClassName="font-mono"
        />
      )}
      <FormField
        label="属性"
        disabled={pending}
        description="属性用于把业务用户映射到数据域中的身份过滤条件；属性名不能重复。"
      >
        <KeyValueRowEditor
          fields={propertiesArray.fields}
          onAppend={() => propertiesArray.append({ key: '', value: '' })}
          onRemove={propertiesArray.remove}
          registerField={(index, field) => register(`properties.${index}.${field}`)}
          fieldErr={errors.properties}
          prefix="data-domain-identity"
          keyAriaLabel="属性名"
          valueAriaLabel="属性值"
          removeLabel="属性"
          addLabel="添加属性"
          rootErrorId="data-domain-identity-properties-error"
          disabled={pending}
        />
      </FormField>
    </FormDialog>
  );
}
