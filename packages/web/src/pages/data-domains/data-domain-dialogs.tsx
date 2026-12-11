import * as S from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { type RefObject, useEffect, useState } from 'react';
import type { UseFormReturn } from 'react-hook-form';
import { z } from 'zod';

import { FormDialog, FormField, SelectField, TextareaField } from '../../components/form-dialog.js';
import { RequiredMark } from '../../components/required-mark.js';
import { SearchInput } from '../../components/search-input.js';
import * as St from '../../components/states.js';
import * as Fd from '../../components/ui/field.js';
import * as IG from '../../components/ui/input-group.js';
import { Input } from '../../components/ui/input.js';
import { Listbox, ListboxItem, ListboxItemIndicator } from '../../components/ui/listbox.js';
import { defined } from '../../components/ui/part-class.js';
import * as PW from '../../components/ui/password-input.js';
import * as Sel from '../../components/ui/select.js';
import type {
  DataDomain,
  DataDomainIdentity,
  DataDomainInput,
  DataDomainPatch,
  DataDomainQueryApproval,
} from '../../lib/api.js';
import { errorMessage } from '../../lib/api.js';
import { shortId } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useDebouncedValue } from '../../lib/use-debounced-value.js';
import {
  type DupFn,
  firstMsg,
  KeyValueRows,
  type KvRow,
  kvRowSchema,
  PRE_CLS,
  refineKv,
  scanKv,
  SmBtn,
} from './data-domain-shared.js';

const DATASOURCES: ReadonlyArray<{ value: S.DataDomainDatasource; label: string }> = [
  { value: 'postgres', label: 'PostgreSQL' },
  { value: 'duckdb', label: 'DuckDB' },
];
const APPROVAL_MODES = [
  { value: 'off', label: '关闭' },
  { value: 'all', label: '每次查询需审批' },
];
const PG_KEYS = new Set(['host', 'port', 'database', 'user', 'password']);
const DUCK_KEYS = new Set(['url', 'format']);
const connDup: DupFn = (i, p) => `第 ${i + 1} 行：与第 ${p + 1} 行重复，请合并`;

type ConnFieldValues = {
  datasource: S.DataDomainDatasource;
  pgHost: string;
  pgPort: string;
  pgDatabase: string;
  pgUser: string;
  pgPassword: string;
  duckUrl: string;
  duckFormat: string;
  extraConnection: KvRow[];
};

function buildConnectionRecord(v: ConnFieldValues): Record<string, string> {
  const extra = scanKv(v.extraConnection, '参数名', connDup).record;
  if (v.datasource === 'postgres') {
    return {
      ...extra,
      ...(v.pgHost.trim() ? { host: v.pgHost.trim() } : {}),
      ...(v.pgPort.trim() ? { port: v.pgPort.trim() } : {}),
      ...(v.pgDatabase.trim() ? { database: v.pgDatabase.trim() } : {}),
      ...(v.pgUser.trim() ? { user: v.pgUser.trim() } : {}),
      ...(v.pgPassword ? { password: v.pgPassword } : {}),
    };
  }
  return {
    ...extra,
    ...(v.duckUrl.trim() ? { url: v.duckUrl.trim() } : {}),
    ...(v.duckFormat.trim() ? { format: v.duckFormat.trim() } : {}),
  };
}

const sameRecord = (a: Record<string, string>, b: Record<string, string>) => {
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  return ak.length === bk.length && ak.every((k) => Object.hasOwn(b, k) && a[k] === b[k]);
};

const domainSchema = (initialDatasource: S.DataDomainDatasource | null) =>
  z
    .object({
      name: S.dataDomainInputSchema.shape.name,
      slug: S.dataDomainInputSchema.shape.slug,
      description: S.dataDomainInputSchema.shape.description.unwrap(),
      datasource: S.dataDomainInputSchema.shape.datasource,
      pgHost: z.string(),
      pgPort: z.string(),
      pgDatabase: z.string(),
      pgUser: z.string(),
      pgPassword: z.string(),
      duckUrl: z.string(),
      duckFormat: z.string(),
      extraConnection: kvRowSchema,
      queryApprovalMode: S.dataDomainQueryApprovalModeSchema,
    })
    .superRefine((v, ctx) => {
      const guided = v.datasource === 'postgres' ? PG_KEYS : DUCK_KEYS;
      refineKv(
        ctx,
        'extraConnection',
        v.extraConnection,
        '参数名',
        connDup,
        null,
        S.dataDomainInputSchema.shape.connection,
        true,
      );
      for (const [i, row] of v.extraConnection.entries()) {
        const k = row.key.trim();
        if (k && guided.has(k)) {
          ctx.addIssue({
            code: 'custom',
            path: ['extraConnection', i, 'key'],
            message: `第 ${i + 1} 行：「${k}」已由上方表单项管理，请勿重复填写`,
          });
        }
      }
      const extra = scanKv(v.extraConnection, '参数名', connDup).record;
      if (v.datasource === 'postgres') {
        const hasUrl = Boolean(extra.connection_url?.trim() || extra.connectionUrl?.trim() || extra.dsn?.trim());
        if (!v.pgHost.trim() && !hasUrl) {
          ctx.addIssue({
            code: 'custom',
            path: ['pgHost'],
            message: '请填写主机地址（或在额外参数中填写 connection_url）',
          });
        }
        const port = v.pgPort.trim();
        if (port && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)) {
          ctx.addIssue({ code: 'custom', path: ['pgPort'], message: '端口必须是 1 到 65535 之间的整数' });
        }
      } else {
        const url = v.duckUrl.trim();
        if (!url) {
          ctx.addIssue({ code: 'custom', path: ['duckUrl'], message: '请填写 DuckDB 文件或目录路径' });
        } else if (url.includes('\0') || url.replaceAll('\\', '/').split('/').includes('..')) {
          ctx.addIssue({ code: 'custom', path: ['duckUrl'], message: 'DuckDB 路径不能包含空字节或 .. 目录穿越' });
        }
      }
      const parsed = S.dataDomainInputSchema.shape.connection.safeParse(buildConnectionRecord(v));
      if (!parsed.success && (initialDatasource === null || initialDatasource !== v.datasource)) {
        ctx.addIssue({
          code: 'custom',
          path: ['extraConnection'],
          message: firstMsg(parsed.error.issues, '请至少填写一项连接配置'),
        });
      }
    });
type DomainForm = z.infer<ReturnType<typeof domainSchema>>;

function DomainFields(p: {
  form: UseFormReturn<DomainForm>;
  domain: DataDomain | null;
  canTest: boolean;
  canTestSaved: boolean;
  pending: boolean;
  onTesting: (b: boolean) => void;
}) {
  const testDraft = Q.useTestDataDomainConnection();
  const testSaved = Q.useTestSavedDataDomainConnection(p.domain?.id ?? '');
  const [res, setRes] = useState<{ ok: boolean; error?: string | undefined } | null>(null);
  const { form, domain, onTesting, pending: d } = p;
  const c = form.control;
  const ds = form.watch('datasource');
  const testingNow = testDraft.isPending || testSaved.isPending;

  useEffect(() => onTesting(testingNow), [onTesting, testingNow]);
  useEffect(() => {
    const sub = form.watch((_v, { name }) => {
      if (
        name === 'datasource' ||
        name?.startsWith('pg') ||
        name?.startsWith('duck') ||
        name?.startsWith('extraConnection')
      ) {
        setRes(null);
      }
    });
    return () => sub.unsubscribe();
  }, [form]);

  const handleDatasourceChange = (next: S.DataDomainDatasource) => {
    if (next === form.getValues('datasource')) return;
    form.setValue('datasource', next, { shouldDirty: true });
    form.setValue('pgHost', '', { shouldDirty: true });
    form.setValue('pgPort', next === 'postgres' ? '5432' : '', { shouldDirty: true });
    form.setValue('pgDatabase', '', { shouldDirty: true });
    form.setValue('pgUser', '', { shouldDirty: true });
    form.setValue('pgPassword', '', { shouldDirty: true });
    form.setValue('duckUrl', '', { shouldDirty: true });
    form.setValue('duckFormat', '', { shouldDirty: true });
    form.setValue('extraConnection', [], { shouldDirty: true });
    form.clearErrors([
      'pgHost',
      'pgPort',
      'pgDatabase',
      'pgUser',
      'pgPassword',
      'duckUrl',
      'duckFormat',
      'extraConnection',
    ]);
    setRes(null);
  };

  const v = form.watch();
  const connChanged =
    !domain || v.datasource !== domain.datasource || !sameRecord(buildConnectionRecord(v), domain.maskedConnection);
  const showTestBtn = domain && !connChanged ? p.canTestSaved : p.canTest;

  const runTest = async () => {
    const cur = form.getValues();
    const unchangedSaved =
      domain !== null &&
      cur.datasource === domain.datasource &&
      sameRecord(buildConnectionRecord(cur), domain.maskedConnection);
    if (unchangedSaved) {
      setRes(null);
      try {
        setRes(await testSaved.mutateAsync());
      } catch (err) {
        setRes({ ok: false, error: errorMessage(err) });
      }
      return;
    }
    const { issues } = scanKv(cur.extraConnection, '参数名', connDup);
    if (issues[0]) return setRes({ ok: false, error: issues[0].message });
    const record = buildConnectionRecord(cur);
    if (Object.keys(record).length === 0) return setRes({ ok: false, error: '请先填写连接配置' });
    if (Object.values(record).some((val) => val === S.SECRET_MASK)) {
      return setRes({ ok: false, error: '请重新填写脱敏密码，或先保存更改后再测试已保存连接' });
    }
    const parsed = S.dataDomainConnectionTestInputSchema.safeParse({
      datasource: cur.datasource,
      connection: record,
    });
    if (!parsed.success) return setRes({ ok: false, error: firstMsg(parsed.error.issues, '请检查连接配置') });
    setRes(null);
    try {
      setRes(await testDraft.mutateAsync(parsed.data));
    } catch (err) {
      setRes({ ok: false, error: errorMessage(err) });
    }
  };

  return (
    <>
      <FormField control={c} name="name" label="名称" required disabled={d} />
      <FormField
        control={c}
        name="slug"
        label="标识"
        required
        mono
        placeholder="sales-db"
        description="小写字母、数字、- 和 _。"
        disabled={d}
      />
      <TextareaField control={c} name="description" label="描述" rows={3} disabled={d} />
      <FormField
        control={c}
        name="datasource"
        label="数据源"
        required
        disabled={d}
        description={domain ? '切换数据源类型会清空当前连接配置并需要重新填写。' : undefined}
      >
        {(field, { id, invalid, describedBy }) => (
          <Sel.Select
            value={field.value}
            items={[...DATASOURCES]}
            disabled={d}
            onValueChange={(next) => next !== null && handleDatasourceChange(next as S.DataDomainDatasource)}
          >
            <Sel.SelectTrigger id={id} className="w-full" aria-invalid={invalid} aria-describedby={describedBy}>
              <Sel.SelectValue />
            </Sel.SelectTrigger>
            <Sel.SelectContent>
              <Sel.SelectGroup>
                {DATASOURCES.map((o) => (
                  <Sel.SelectItem key={o.value} value={o.value}>
                    {o.label}
                  </Sel.SelectItem>
                ))}
              </Sel.SelectGroup>
            </Sel.SelectContent>
          </Sel.Select>
        )}
      </FormField>

      {ds === 'postgres' ? (
        <Fd.FieldGroup className="grid gap-3 sm:grid-cols-2">
          <FormField
            control={c}
            name="pgHost"
            label="主机 (host)"
            required
            mono
            placeholder="db.example.com"
            disabled={d}
          />
          <FormField control={c} name="pgPort" label="端口 (port)" mono placeholder="5432" disabled={d} />
          <FormField
            control={c}
            name="pgDatabase"
            label="数据库 (database)"
            mono
            placeholder="analytics"
            disabled={d}
          />
          <FormField control={c} name="pgUser" label="用户名 (user)" mono placeholder="readonly_user" disabled={d} />
          <FormField
            control={c}
            name="pgPassword"
            label="密码 (password)"
            disabled={d}
            className="sm:col-span-2"
            description={domain ? '保持 •••• 即沿用现有密码；清除后留空将移除已保存密码。' : undefined}
          >
            {(field, { id, invalid, describedBy }) =>
              field.value === S.SECRET_MASK ? (
                <IG.InputGroup data-disabled={d}>
                  <IG.InputGroupInput
                    id={id}
                    value={S.SECRET_MASK}
                    readOnly
                    disabled={d}
                    aria-invalid={invalid}
                    aria-describedby={describedBy}
                    data-agent-secret
                  />
                  <IG.InputGroupAddon align="inline-end">
                    <IG.InputGroupButton disabled={d} onClick={() => field.onChange('')}>
                      清除重设
                    </IG.InputGroupButton>
                  </IG.InputGroupAddon>
                </IG.InputGroup>
              ) : (
                <PW.PasswordInput
                  name={field.name}
                  autoComplete="new-password"
                  value={field.value ?? ''}
                  onValueChange={field.onChange}
                  disabled={d}
                >
                  <PW.PasswordInputControl
                    id={id}
                    ref={field.ref}
                    onBlur={field.onBlur}
                    placeholder="输入密码（可选）"
                    aria-invalid={invalid}
                    aria-describedby={describedBy}
                    data-agent-secret
                  />
                  <PW.PasswordInputToggle />
                </PW.PasswordInput>
              )
            }
          </FormField>
        </Fd.FieldGroup>
      ) : (
        <Fd.FieldGroup className="grid gap-3 sm:grid-cols-2">
          <FormField
            control={c}
            name="duckUrl"
            label="文件路径 (url)"
            required
            mono
            placeholder="/data/warehouse"
            disabled={d}
          />
          <FormField control={c} name="duckFormat" label="格式 (format)" mono placeholder="duckdb" disabled={d} />
        </Fd.FieldGroup>
      )}

      <Fd.Field data-disabled={d} data-invalid={Boolean(form.formState.errors.extraConnection)}>
        <Fd.FieldLabel>额外连接参数（可选）</Fd.FieldLabel>
        <KeyValueRows
          form={form}
          name="extraConnection"
          prefix="dd-conn"
          labels={['参数名', '参数值', '连接参数', '添加额外参数']}
          disabled={d}
          secret
          extra={
            showTestBtn && (
              <SmBtn type="button" disabled={d} aria-busy={testingNow} onClick={() => void runTest()}>
                {testingNow ? '测试中…' : '测试连接'}
              </SmBtn>
            )
          }
        />
        {res && (
          <p role="status" className={res.ok ? 'text-sm text-success' : 'text-sm text-danger'}>
            {res.ok ? '连接成功' : `连接失败：${res.error ?? '未知错误'}`}
          </p>
        )}
        {domain && <Fd.FieldDescription>敏感字段以 •••• 脱敏显示；保持 •••• 不动即保留原配置。</Fd.FieldDescription>}
      </Fd.Field>
      <SelectField control={c} name="queryApprovalMode" label="查询审批" options={APPROVAL_MODES} disabled={d} />
    </>
  );
}

function defaultsFromDomain(dm: DataDomain | null): DomainForm {
  const ds = dm?.datasource ?? 'duckdb';
  const mc = dm?.maskedConnection ?? {};
  const guided = ds === 'postgres' ? PG_KEYS : DUCK_KEYS;
  const extraConnection = Object.entries(mc)
    .filter(([k]) => !guided.has(k))
    .map(([key, value]) => ({ key, value }));
  return {
    name: dm?.name ?? '',
    slug: dm?.slug ?? '',
    description: dm?.description ?? '',
    datasource: ds,
    pgHost: ds === 'postgres' ? (mc.host ?? '') : '',
    pgPort: ds === 'postgres' ? (dm ? (mc.port ?? '') : '5432') : '5432',
    pgDatabase: ds === 'postgres' ? (mc.database ?? '') : '',
    pgUser: ds === 'postgres' ? (mc.user ?? '') : '',
    pgPassword: ds === 'postgres' ? (mc.password ?? '') : '',
    duckUrl: ds === 'duckdb' ? (mc.url ?? '') : '',
    duckFormat: ds === 'duckdb' ? (mc.format ?? '') : '',
    extraConnection,
    queryApprovalMode: dm?.queryApprovalMode ?? 'off',
  };
}

export function DataDomainFormDialog(p: {
  domain: DataDomain | null;
  canTest: boolean;
  canTestSaved?: boolean;
  triggerRef?: RefObject<HTMLElement | null> | undefined;
  onClose: () => void;
}) {
  const [create, update] = [Q.useCreateDataDomain(), Q.useUpdateDataDomain()];
  const [testing, setTesting] = useState(false);
  const dm = p.domain;
  const defaults = defaultsFromDomain(dm);
  return (
    <FormDialog
      onClose={p.onClose}
      title={dm ? `编辑「${dm.name}」` : '新建数据域'}
      schema={domainSchema(dm?.datasource ?? null)}
      defaultValues={defaults}
      submitLabel={dm ? '保存更改' : '创建'}
      pending={testing}
      draft="填写的内容会丢失。"
      {...defined({ triggerRef: p.triggerRef })}
      onSubmit={async (v) => {
        const connection = buildConnectionRecord(v);
        const base = {
          name: v.name,
          slug: v.slug,
          description: v.description,
          datasource: v.datasource,
          queryApprovalMode: v.queryApprovalMode,
        };
        if (dm) {
          const connModified = v.datasource !== dm.datasource || !sameRecord(connection, dm.maskedConnection);
          const patch: DataDomainPatch = {
            ...base,
            ...(connModified ? { connection } : {}),
          };
          await update.mutateAsync({ id: dm.id, patch });
          toastSuccess('已保存');
        } else {
          const input: DataDomainInput = { ...base, connection };
          const created = await create.mutateAsync(input);
          toastSuccess(`已创建「${created.name}」`);
        }
      }}
    >
      {(form, { pending }) => (
        <DomainFields
          form={form}
          domain={dm}
          canTest={p.canTest}
          canTestSaved={p.canTestSaved ?? p.canTest}
          pending={pending}
          onTesting={setTesting}
        />
      )}
    </FormDialog>
  );
}

const idDup: DupFn = (i) => `第 ${i + 1} 行：属性名重复，请合并`;
const idSchema = z
  .object({ businessId: S.businessIdSchema, properties: kvRowSchema })
  .superRefine((v, ctx) =>
    refineKv(
      ctx,
      'properties',
      v.properties,
      '属性名',
      idDup,
      '请至少填写一项属性',
      S.dataDomainIdentityInputSchema.shape.properties,
      false,
    ),
  );
type IdForm = z.infer<typeof idSchema>;

function IdentityFields(p: {
  form: UseFormReturn<IdForm>;
  identity: DataDomainIdentity | null;
  canReadAccounts: boolean;
  pending: boolean;
}) {
  const [query, setQuery] = useState('');
  const acc = useQuery({
    ...Q.accountQuery({ q: useDebouncedValue(query.trim(), 300), limit: 20, offset: 0 }),
    enabled: !p.identity && p.canReadAccounts,
  });
  const err = p.form.formState.errors.businessId?.message;
  const d = p.pending;
  return (
    <>
      {!p.identity && p.canReadAccounts ? (
        <Fd.FieldSet data-disabled={d} className="gap-2">
          <Fd.FieldLegend variant="label" tone={err ? 'danger' : 'default'} className="mb-0">
            业务用户
            <RequiredMark />
          </Fd.FieldLegend>
          <SearchInput
            inputId="dd-id-biz"
            label="搜索业务用户"
            placeholder="搜索姓名或业务 ID…"
            value={query}
            onChange={setQuery}
          />
          {acc.isPending && <St.LoadingState rows={2} />}
          {acc.isError && <St.ErrorState error={acc.error} onRetry={() => void acc.refetch()} />}
          {acc.data?.items.length === 0 && <St.EmptyState variant="filter" scale="inline" title="没有匹配的业务用户" />}
          {acc.data && acc.data.items.length > 0 && (
            <Listbox
              aria-label="可选择的业务用户"
              value={p.form.watch('businessId') || null}
              disabled={d}
              aria-invalid={Boolean(err) || undefined}
              aria-describedby={err ? 'dd-id-biz-err' : undefined}
              onValueChange={(n) =>
                n !== null && p.form.setValue('businessId', n, { shouldDirty: true, shouldValidate: true })
              }
              className="max-h-48 overflow-y-auto"
            >
              {acc.data.items.map((a) => (
                <ListboxItem key={a.businessId} value={a.businessId} label={a.name || a.businessId} size="md">
                  <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5 text-start">
                    <span className="truncate">{a.name || a.businessId}</span>
                    <span className="truncate font-mono text-xs text-muted-foreground">
                      {a.businessId}
                      {a.status === 'active' ? '' : ' · 已停用'}
                    </span>
                  </span>
                  <ListboxItemIndicator />
                </ListboxItem>
              ))}
            </Listbox>
          )}
          <Fd.FieldError id="dd-id-biz-err">{err}</Fd.FieldError>
        </Fd.FieldSet>
      ) : p.identity ? (
        <Fd.Field data-disabled={d}>
          <Fd.FieldLabel htmlFor="dd-id-biz">
            业务用户
            <RequiredMark />
          </Fd.FieldLabel>
          <Input id="dd-id-biz" value={p.identity.businessId} readOnly className="font-mono" />
        </Fd.Field>
      ) : (
        <FormField
          control={p.form.control}
          name="businessId"
          label="业务用户"
          required
          mono
          placeholder="业务 ID"
          disabled={d}
        />
      )}
      <Fd.Field data-disabled={d} data-invalid={Boolean(p.form.formState.errors.properties)}>
        <Fd.FieldLabel>属性</Fd.FieldLabel>
        <KeyValueRows
          form={p.form}
          name="properties"
          prefix="dd-id"
          labels={['属性名', '属性值', '属性', '添加属性']}
          disabled={d}
        />
        <Fd.FieldDescription>属性用于把业务用户映射到数据域中的身份过滤条件；属性名不能重复。</Fd.FieldDescription>
      </Fd.Field>
    </>
  );
}

export function IdentityDialog(p: {
  dataDomainId: string;
  identity: DataDomainIdentity | null;
  canReadAccounts: boolean;
  triggerRef?: RefObject<HTMLElement | null> | undefined;
  onClose: () => void;
}) {
  const upsert = Q.useUpsertDataDomainIdentity();
  const rows = p.identity ? Object.entries(p.identity.properties).map(([key, value]) => ({ key, value })) : [];
  return (
    <FormDialog
      onClose={p.onClose}
      title={p.identity ? `编辑身份 · ${p.identity.businessId}` : '新增身份'}
      schema={idSchema}
      defaultValues={{
        businessId: p.identity?.businessId ?? '',
        properties: rows.length > 0 ? rows : [{ key: '', value: '' }],
      }}
      submitLabel={p.identity ? '保存更改' : '添加'}
      draft="填写的内容会丢失。"
      {...defined({ triggerRef: p.triggerRef })}
      onSubmit={async (v) => {
        await upsert.mutateAsync({
          id: p.dataDomainId,
          businessId: v.businessId,
          properties: scanKv(v.properties, '属性名', idDup).record,
        });
        toastSuccess(p.identity ? '已保存身份属性' : '已添加身份属性');
      }}
    >
      {(form, { pending }) => (
        <IdentityFields form={form} identity={p.identity} canReadAccounts={p.canReadAccounts} pending={pending} />
      )}
    </FormDialog>
  );
}

const decisionSchema = z.object({ note: S.dataDomainApprovalDecisionSchema.shape.note.unwrap() });
export function ApprovalDecisionDialog(p: {
  dataDomainId: string;
  approval: DataDomainQueryApproval;
  decision: 'approve' | 'reject';
  triggerRef?: RefObject<HTMLElement | null> | undefined;
  onClose: () => void;
}) {
  const decide = Q.useDecideDataDomainApproval();
  const ok = p.decision === 'approve';
  return (
    <FormDialog
      onClose={p.onClose}
      title={ok ? '批准查询' : '拒绝查询'}
      description={`运行 ${shortId(p.approval.runId)} 发起的查询`}
      className="max-w-3xl sm:max-w-3xl"
      schema={decisionSchema}
      defaultValues={{ note: '' }}
      submitLabel={ok ? '批准' : '拒绝'}
      pendingLabel="提交中…"
      {...defined({ triggerRef: p.triggerRef })}
      onSubmit={async (v) => {
        await decide.mutateAsync({
          id: p.dataDomainId,
          approvalId: p.approval.id,
          decision: p.decision,
          note: v.note,
        });
        toastSuccess(ok ? '已批准查询' : '已拒绝查询');
      }}
    >
      {(form, { pending }) => (
        <>
          <TextareaField
            control={form.control}
            name="note"
            label="决策说明"
            rows={3}
            placeholder="可选，说明批准或拒绝的原因"
            description="会记录在审批历史中，最长 2000 个字符。"
            disabled={pending}
          />
          <Fd.Field>
            <Fd.FieldLabel>SQL</Fd.FieldLabel>
            <pre className={PRE_CLS}>{p.approval.sqlText}</pre>
          </Fd.Field>
        </>
      )}
    </FormDialog>
  );
}
