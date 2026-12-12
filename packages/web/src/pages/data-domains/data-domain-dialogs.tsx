import {
  businessIdSchema,
  dataDomainApprovalDecisionSchema,
  dataDomainConnectionTestInputSchema,
  type DataDomainDatasource,
  dataDomainIdentityInputSchema,
  dataDomainInputSchema,
  dataDomainQueryApprovalModeSchema,
  SECRET_MASK,
} from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { type RefObject, useEffect, useState } from 'react';
import {
  type ArrayPath,
  type FieldArray,
  type FieldError as RhfErr,
  type FieldPath,
  type FieldValues,
  type UseFormReturn,
  useWatch,
  Watch,
} from 'react-hook-form';
import { z } from 'zod';

import { toOpts } from '../../components/crud-collection.js';
import { FormDialog, FormField, FormFieldArray, SelectField, TextareaField } from '../../components/form-dialog.js';
import { RequiredMark } from '../../components/required-mark.js';
import { SearchInput } from '../../components/search-input.js';
import * as St from '../../components/states.js';
import * as Fd from '../../components/ui/field.js';
import * as IG from '../../components/ui/input-group.js';
import { Input } from '../../components/ui/input.js';
import * as Lb from '../../components/ui/listbox.js';
import { defined } from '../../components/ui/part-class.js';
import * as PW from '../../components/ui/password-input.js';
import { type DataDomain, type DataDomainIdentity, type DataDomainQueryApproval, errorMessage } from '../../lib/api.js';
import { shortId } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useDebouncedValue } from '../../lib/use-debounced-value.js';
import { OptionSelect, PRE_CLS, SmBtn } from './data-domain-shared.js';

const DATASOURCES = toOpts({ postgres: 'PostgreSQL', duckdb: 'DuckDB' });
const APPROVAL_MODES = toOpts({ off: '关闭', all: '每次查询需审批' });
const GUIDED = {
  postgres: [
    ['host', '主机 (host)', 'db.example.com', true],
    ['port', '端口 (port)', '5432', false],
    ['database', '数据库 (database)', 'analytics', false],
    ['user', '用户名 (user)', 'readonly_user', false],
  ],
  duckdb: [
    ['url', '文件路径 (url)', '/data/warehouse', true],
    ['format', '格式 (format)', 'duckdb', false],
  ],
} as const;
const GUIDED_KEYS = {
  postgres: new Set<string>(['host', 'port', 'database', 'user', 'password']),
  duckdb: new Set<string>(['url', 'format']),
};
const str = z.string();
const connObjSchema = z.object({
  host: str,
  port: str,
  database: str,
  user: str,
  password: str,
  url: str,
  format: str,
});
type ConnObj = z.infer<typeof connObjSchema>;
const emptyConn = (ds: DataDomainDatasource): ConnObj => ({
  host: '',
  port: ds === 'postgres' ? '5432' : '',
  database: '',
  user: '',
  password: '',
  url: '',
  format: '',
});
type KvRow = { key: string; value: string };
const kvSchema = z.array(z.object({ key: str, value: str }));
type TrigRef = RefObject<HTMLElement | null> | undefined;

function parseKv(
  rows: KvRow[],
  keyName: string,
  opts?: {
    rec?: { keyType: z.ZodType<string>; valueType: z.ZodType<string> };
    blocked?: Set<string>;
    emptyMsg?: string;
  },
) {
  const issues: Array<{ path: (string | number)[]; message: string }> = [];
  const seen = new Map<string, number>();
  const entries: Array<[string, string]> = [];
  for (const [i, { key, value }] of rows.entries()) {
    const k = key.trim();
    if (!k && !value) continue;
    if (!k) issues.push({ path: [i, 'key'], message: `第 ${i + 1} 行：请填写${keyName}` });
    else if (seen.has(k))
      issues.push({ path: [i, 'key'], message: `第 ${i + 1} 行：与第 ${(seen.get(k) ?? 0) + 1} 行重复，请合并` });
    else if (opts?.blocked?.has(k))
      issues.push({ path: [i, 'key'], message: `第 ${i + 1} 行：「${k}」已由上方表单项管理，请勿重复填写` });
    else {
      seen.set(k, i);
      entries.push([k, value]);
      if (opts?.rec) {
        for (const [k2, t, val] of [
          ['key', opts.rec.keyType, k],
          ['value', opts.rec.valueType, value],
        ] as const) {
          const r = t.safeParse(val);
          if (!r.success) issues.push({ path: [i, k2], message: r.error.issues[0]?.message ?? '格式无效' });
        }
      }
    }
  }
  if (!entries.length && !issues.length && opts?.emptyMsg) issues.push({ path: [], message: opts.emptyMsg });
  return { issues, record: Object.fromEntries(entries) as Record<string, string> };
}

function KvFieldArray<T extends FieldValues, N extends ArrayPath<T>>(p: {
  form: UseFormReturn<T>;
  name: N;
  label: string;
  addLabel: string;
  keyLabel: string;
  valLabel: string;
  description?: string | undefined;
  disabled: boolean;
  secret?: boolean | undefined;
}) {
  const err = p.form.formState.errors[p.name] as
    ({ root?: RhfErr; message?: string } & Record<number, { key?: RhfErr; value?: RhfErr }>) | undefined;
  return (
    <FormFieldArray
      control={p.form.control}
      name={p.name}
      label={p.label}
      addLabel={p.addLabel}
      description={p.description}
      defaultItem={{ key: '', value: '' } as FieldArray<T, N>}
      disabled={p.disabled}
      error={err?.root?.message ?? err?.message}
      renderRow={(_item, i, { disabled }) => {
        const [ke, ve] = [err?.[i]?.key?.message, err?.[i]?.value?.message];
        return (
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-2">
              {(
                [
                  ['key', p.keyLabel, 'w-40 shrink-0', ke, false],
                  ['value', p.valLabel, 'min-w-0 flex-1', ve, p.secret],
                ] as const
              ).map(([f, lbl, cls, msg, sec]) => (
                <Input
                  key={f}
                  {...p.form.register(`${p.name}.${i}.${f}` as FieldPath<T>)}
                  aria-label={`第 ${i + 1} 项${lbl}`}
                  placeholder={f}
                  className={`${cls} font-mono text-xs`}
                  autoComplete="off"
                  disabled={disabled}
                  aria-invalid={Boolean(msg)}
                  {...(sec ? { 'data-agent-secret': true } : {})}
                />
              ))}
            </div>
            {ke && <Fd.FieldError>{ke}</Fd.FieldError>}
            {ve && <Fd.FieldError>{ve}</Fd.FieldError>}
          </div>
        );
      }}
    />
  );
}

const sameRecord = (a: Record<string, string>, b: Record<string, string>) => {
  const ak = Object.keys(a);
  return ak.length === Object.keys(b).length && ak.every((k) => Object.hasOwn(b, k) && a[k] === b[k]);
};

const ddShape = dataDomainInputSchema.shape;
const domainSchema = (initialDs: DataDomainDatasource | null) =>
  z
    .object({
      name: ddShape.name,
      slug: ddShape.slug,
      description: ddShape.description.unwrap(),
      datasource: ddShape.datasource,
      conn: connObjSchema,
      extraConnection: kvSchema,
      queryApprovalMode: dataDomainQueryApprovalModeSchema,
    })
    .superRefine((v, ctx) => {
      const add = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path, message });
      const { issues, record: extra } = parseKv(v.extraConnection, '参数名', {
        rec: ddShape.connection,
        blocked: GUIDED_KEYS[v.datasource],
      });
      for (const i of issues) add(['extraConnection', ...i.path], i.message);
      if (v.datasource === 'postgres') {
        if (!v.conn.host.trim() && !(extra.connection_url?.trim() || extra.connectionUrl?.trim() || extra.dsn?.trim()))
          add(['conn', 'host'], '请填写主机地址（或在额外参数中填写 connection_url）');
        const port = v.conn.port.trim();
        if (port && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535))
          add(['conn', 'port'], '端口必须是 1 到 65535 之间的整数');
      } else {
        const url = v.conn.url.trim();
        if (!url) add(['conn', 'url'], '请填写 DuckDB 文件或目录路径');
        else if (url.includes('\0') || url.replaceAll('\\', '/').split('/').includes('..'))
          add(['conn', 'url'], 'DuckDB 路径不能包含空字节或 .. 目录穿越');
      }
      const parsed = ddShape.connection.safeParse(buildConnection(v));
      if (!parsed.success && (initialDs === null || initialDs !== v.datasource))
        add(['extraConnection'], parsed.error.issues[0]?.message ?? '请至少填写一项连接配置');
    });

type DomainForm = z.infer<ReturnType<typeof domainSchema>>;

type ConnDraft = Pick<DomainForm, 'datasource' | 'conn' | 'extraConnection'>;

function buildConnection(v: ConnDraft): Record<string, string> {
  const out = { ...parseKv(v.extraConnection, '参数名').record };
  for (const [k] of GUIDED[v.datasource]) {
    const val = v.conn[k].trim();
    if (val) out[k] = val;
  }
  if (v.datasource === 'postgres' && v.conn.password) out.password = v.conn.password;
  return out;
}

const isConnModified = (v: ConnDraft, dm: DataDomain | null) =>
  !dm || v.datasource !== dm.datasource || !sameRecord(buildConnection(v), dm.maskedConnection);

function defaultsFromDomain(dm: DataDomain | null): DomainForm {
  const ds = dm?.datasource ?? 'duckdb';
  const mc = dm?.maskedConnection ?? {};
  const guided = GUIDED_KEYS[ds];
  const conn: ConnObj = { ...emptyConn(ds), ...(ds === 'postgres' && dm ? { port: mc.port ?? '' } : {}) };
  for (const k of guided) if (mc[k] !== undefined) conn[k as keyof ConnObj] = mc[k];
  return {
    name: dm?.name ?? '',
    slug: dm?.slug ?? '',
    description: dm?.description ?? '',
    datasource: ds,
    conn,
    extraConnection: Object.entries(mc)
      .filter(([k]) => !guided.has(k))
      .map(([key, value]) => ({ key, value })),
    queryApprovalMode: dm?.queryApprovalMode ?? 'off',
  };
}

function DomainFields({
  form,
  domain,
  canTest,
  canTestSaved,
  pending: d,
  onTesting,
}: {
  form: UseFormReturn<DomainForm>;
  domain: DataDomain | null;
  canTest: boolean;
  canTestSaved: boolean;
  pending: boolean;
  onTesting: (b: boolean) => void;
}) {
  const testDraft = Q.useTestDataDomainConnection();
  const testSaved = Q.useTestSavedDataDomainConnection(domain?.id ?? '');
  const [res, setRes] = useState<{ ok: boolean; error?: string | undefined } | null>(null);
  const c = form.control;
  const datasource = useWatch({ control: c, name: 'datasource' });
  const testingNow = testDraft.isPending || testSaved.isPending;

  useEffect(() => onTesting(testingNow), [onTesting, testingNow]);
  useEffect(() => {
    const sub = form.watch((_val, { name }) => {
      if (name === 'datasource' || name?.startsWith('conn') || name?.startsWith('extraConnection')) setRes(null);
    });
    return () => sub.unsubscribe();
  }, [form]);

  const handleDsChange = (next: DataDomainDatasource) => {
    if (next === form.getValues('datasource')) return;
    const dirty = { shouldDirty: true };
    form.setValue('datasource', next, dirty);
    form.setValue('conn', emptyConn(next), dirty);
    form.setValue('extraConnection', [], dirty);
    form.clearErrors(['conn', 'extraConnection']);
    setRes(null);
  };

  const runTest = async () => {
    const cur = form.getValues();
    setRes(null);
    const saved = domain !== null && !isConnModified(cur, domain);
    let draftInput: { datasource: DataDomainDatasource; connection: Record<string, string> } | undefined;
    if (!saved) {
      const { issues } = parseKv(cur.extraConnection, '参数名');
      if (issues[0]) return setRes({ ok: false, error: issues[0].message });
      const connection = buildConnection(cur);
      if (!Object.keys(connection).length) return setRes({ ok: false, error: '请先填写连接配置' });
      if (Object.values(connection).some((val) => val === SECRET_MASK))
        return setRes({ ok: false, error: '请重新填写脱敏密码，或先保存更改后再测试已保存连接' });
      const parsed = dataDomainConnectionTestInputSchema.safeParse({ datasource: cur.datasource, connection });
      if (!parsed.success) return setRes({ ok: false, error: parsed.error.issues[0]?.message ?? '请检查连接配置' });
      draftInput = parsed.data;
    }
    try {
      setRes(draftInput ? await testDraft.mutateAsync(draftInput) : await testSaved.mutateAsync());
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
          <OptionSelect
            id={id}
            value={field.value}
            options={DATASOURCES}
            disabled={d}
            invalid={invalid}
            describedBy={describedBy}
            onValueChange={(next) => handleDsChange(next as DataDomainDatasource)}
          />
        )}
      </FormField>
      <Fd.FieldGroup className="grid gap-3 sm:grid-cols-2">
        {GUIDED[datasource].map(([k, label, placeholder, required]) => (
          <FormField
            key={k}
            control={c}
            name={`conn.${k}`}
            label={label}
            mono
            placeholder={placeholder}
            required={required}
            disabled={d}
          />
        ))}
        {datasource === 'postgres' && (
          <FormField
            control={c}
            name="conn.password"
            label="密码 (password)"
            disabled={d}
            className="sm:col-span-2"
            description={domain ? '保持 •••• 即沿用现有密码；清除后留空将移除已保存密码。' : undefined}
          >
            {(field, { id, invalid, describedBy }) => {
              const a11y = { id, 'aria-invalid': invalid, 'aria-describedby': describedBy, 'data-agent-secret': true };
              return field.value === SECRET_MASK ? (
                <IG.InputGroup data-disabled={d}>
                  <IG.InputGroupInput {...a11y} value={SECRET_MASK} readOnly disabled={d} />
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
                    {...a11y}
                    ref={field.ref}
                    onBlur={field.onBlur}
                    placeholder="输入密码（可选）"
                  />
                  <PW.PasswordInputToggle />
                </PW.PasswordInput>
              );
            }}
          </FormField>
        )}
      </Fd.FieldGroup>
      <KvFieldArray
        form={form}
        name="extraConnection"
        label="额外连接参数（可选）"
        addLabel="添加额外参数"
        keyLabel="参数名"
        valLabel="参数值"
        description={domain ? '敏感字段以 •••• 脱敏显示；保持 •••• 不动即保留原配置。' : undefined}
        disabled={d}
        secret
      />
      <Watch
        control={c}
        name={['datasource', 'conn', 'extraConnection']}
        render={([ds, conn, extraConnection]) => {
          const showTestBtn =
            domain && !isConnModified({ datasource: ds, conn, extraConnection }, domain) ? canTestSaved : canTest;
          return showTestBtn || res ? (
            <div className="flex flex-wrap items-center gap-3">
              {showTestBtn && (
                <SmBtn type="button" disabled={d} aria-busy={testingNow} onClick={() => void runTest()}>
                  {testingNow ? '测试中…' : '测试连接'}
                </SmBtn>
              )}
              {res && (
                <p role="status" className={res.ok ? 'text-sm text-success' : 'text-sm text-danger'}>
                  {res.ok ? '连接成功' : `连接失败：${res.error ?? '未知错误'}`}
                </p>
              )}
            </div>
          ) : null;
        }}
      />
      <SelectField control={c} name="queryApprovalMode" label="查询审批" options={APPROVAL_MODES} disabled={d} />
    </>
  );
}

export function DataDomainFormDialog(p: {
  domain: DataDomain | null;
  canTest: boolean;
  canTestSaved?: boolean;
  triggerRef?: TrigRef;
  onClose: () => void;
}) {
  const [create, update] = [Q.useCreateDataDomain(), Q.useUpdateDataDomain()];
  const [testing, setTesting] = useState(false);
  const dm = p.domain;
  return (
    <FormDialog
      onClose={p.onClose}
      title={dm ? `编辑「${dm.name}」` : '新建数据域'}
      schema={domainSchema(dm?.datasource ?? null)}
      defaultValues={defaultsFromDomain(dm)}
      submitLabel={dm ? '保存更改' : '创建'}
      pending={testing}
      draft="填写的内容会丢失。"
      {...defined({ triggerRef: p.triggerRef })}
      onSubmit={async (v) => {
        const { conn: _c, extraConnection: _e, ...base } = v;
        if (dm) {
          await update.mutateAsync({
            id: dm.id,
            patch: { ...base, ...(isConnModified(v, dm) ? { connection: buildConnection(v) } : {}) },
          });
          toastSuccess('已保存');
        } else {
          const created = await create.mutateAsync({ ...base, connection: buildConnection(v) });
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

const idSchema = z.object({ businessId: businessIdSchema, properties: kvSchema }).superRefine((v, ctx) => {
  const { issues } = parseKv(v.properties, '属性名', {
    rec: dataDomainIdentityInputSchema.shape.properties,
    emptyMsg: '请至少填写一项属性',
  });
  for (const i of issues) ctx.addIssue({ code: 'custom', path: ['properties', ...i.path], message: i.message });
});
type IdForm = z.infer<typeof idSchema>;

function IdentityFields({
  form,
  identity,
  canReadAccounts,
  pending: d,
}: {
  form: UseFormReturn<IdForm>;
  identity: DataDomainIdentity | null;
  canReadAccounts: boolean;
  pending: boolean;
}) {
  const [query, setQuery] = useState('');
  const acc = useQuery({
    ...Q.accountQuery({ q: useDebouncedValue(query.trim(), 300), limit: 20, offset: 0 }),
    enabled: !identity && canReadAccounts,
  });
  const err = form.formState.errors.businessId?.message;
  return (
    <>
      {!identity && canReadAccounts ? (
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
            <Watch
              control={form.control}
              name="businessId"
              render={(businessId) => (
                <Lb.Listbox
                  aria-label="可选择的业务用户"
                  value={businessId || null}
                  disabled={d}
                  aria-invalid={Boolean(err) || undefined}
                  aria-describedby={err ? 'dd-id-biz-err' : undefined}
                  className="max-h-48 overflow-y-auto"
                  onValueChange={(n) =>
                    n !== null && form.setValue('businessId', n, { shouldDirty: true, shouldValidate: true })
                  }
                >
                  {acc.data.items.map((a) => (
                    <Lb.ListboxItem key={a.businessId} value={a.businessId} label={a.name || a.businessId} size="md">
                      <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5 text-start">
                        <span className="truncate">{a.name || a.businessId}</span>
                        <span className="truncate font-mono text-xs text-muted-foreground">
                          {a.businessId}
                          {a.status === 'active' ? '' : ' · 已停用'}
                        </span>
                      </span>
                      <Lb.ListboxItemIndicator />
                    </Lb.ListboxItem>
                  ))}
                </Lb.Listbox>
              )}
            />
          )}
          <Fd.FieldError id="dd-id-biz-err">{err}</Fd.FieldError>
        </Fd.FieldSet>
      ) : identity ? (
        <Fd.Field data-disabled={d}>
          <Fd.FieldLabel htmlFor="dd-id-biz">
            业务用户
            <RequiredMark />
          </Fd.FieldLabel>
          <Input id="dd-id-biz" value={identity.businessId} readOnly className="font-mono" />
        </Fd.Field>
      ) : (
        <FormField
          control={form.control}
          name="businessId"
          label="业务用户"
          required
          mono
          placeholder="业务 ID"
          disabled={d}
        />
      )}
      <KvFieldArray
        form={form}
        name="properties"
        label="属性"
        addLabel="添加属性"
        keyLabel="属性名"
        valLabel="属性值"
        description="属性用于把业务用户映射到数据域中的身份过滤条件；属性名不能重复。"
        disabled={d}
      />
    </>
  );
}

export function IdentityDialog(p: {
  dataDomainId: string;
  identity: DataDomainIdentity | null;
  canReadAccounts: boolean;
  triggerRef?: TrigRef;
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
          properties: parseKv(v.properties, '属性名').record,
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

const decisionSchema = z.object({ note: dataDomainApprovalDecisionSchema.shape.note.unwrap() });

export function ApprovalDecisionDialog(p: {
  dataDomainId: string;
  approval: DataDomainQueryApproval;
  decision: 'approve' | 'reject';
  triggerRef?: TrigRef;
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
        await decide.mutateAsync({ id: p.dataDomainId, approvalId: p.approval.id, decision: p.decision, note: v.note });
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
