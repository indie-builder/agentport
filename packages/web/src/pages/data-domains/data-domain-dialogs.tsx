import * as S from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import {
  type ComponentProps,
  type MouseEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useState,
} from 'react';
import {
  type FieldArrayPath,
  type FieldValues,
  type FieldError as RhfErr,
  type UseFormReturn,
  useFieldArray,
} from 'react-hook-form';
import { z } from 'zod';
import type { DataColumn } from '../../components/data-table.js';
import { FormDialog, FormField, SelectField, TextareaField } from '../../components/form-dialog.js';
import { RequiredMark } from '../../components/required-mark.js';
import { SearchInput } from '../../components/search-input.js';
import * as St from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import * as Fd from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { Listbox, ListboxItem, ListboxItemIndicator } from '../../components/ui/listbox.js';
import { defined } from '../../components/ui/part-class.js';
import type {
  DataDomain,
  DataDomainIdentity,
  DataDomainInput,
  DataDomainPatch,
  DataDomainQueryApproval,
} from '../../lib/api.js';
import { errorMessage } from '../../lib/api.js';
import { fieldErrors } from '../../lib/form.js';
import { shortId } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useDebouncedValue } from '../../lib/use-debounced-value.js';

export const PRE_CLS =
  'max-h-60 max-w-full overflow-y-auto overscroll-contain rounded-lg bg-chip p-3 font-mono text-xs leading-5 break-words whitespace-pre-wrap text-fg';
export type BadgeTone = NonNullable<ComponentProps<typeof StatusBadge>['tone']>;

export const muted = (v: ReactNode) => <span className="text-muted-foreground">{v}</span>;
export const mono = (v: string, cls = 'text-muted-foreground') => (
  <code className={`font-mono text-xs ${cls}`} title={v}>
    {v}
  </code>
);
export const sb = (tone: BadgeTone, children: ReactNode) => (
  <StatusBadge tone={tone}>{children}</StatusBadge>
);
export const col = <T,>(
  id: string,
  header: string,
  width: string,
  cell: (row: T) => ReactNode,
  o?: Omit<DataColumn<T>, 'id' | 'header' | 'width' | 'cell'>,
): DataColumn<T> => ({ id, header, width, cell, ...o });
export const onlineBadge = (id: string | null) =>
  id ? (
    <Badge variant="secondary">在线 {shortId(id)}</Badge>
  ) : (
    <Badge variant="outline">未发布</Badge>
  );
export const focusOf = (ref: RefObject<HTMLElement | null>) => () =>
  ref.current?.isConnected ? ref.current : null;
export const pickTrigger =
  <T,>(ref: RefObject<HTMLElement | null>, set: (v: T) => void, v: T) =>
  (e: MouseEvent<HTMLElement>) => {
    ref.current = e.currentTarget;
    set(v);
  };
export const SmBtn = ({ variant = 'outline', ...p }: ComponentProps<typeof Button>) => (
  <Button variant={variant} size="sm" {...p} />
);

type KvRow = { key: string; value: string };
type KvErr = { key?: RhfErr; value?: RhfErr } | undefined;
type DupFn = (i: number, prev: number) => string;
const kvRowSchema = z.array(z.object({ key: z.string(), value: z.string() }));
const firstMsg = (issues: z.ZodIssue[], fb: string) =>
  issues[0] ? (Object.values(fieldErrors([issues[0]]))[0] ?? issues[0].message) : fb;

function scanKv(rows: KvRow[], keyName: string, dup: DupFn) {
  const issues: Array<{ index: number; message: string }> = [];
  const seen = new Map<string, number>();
  const entries: Array<[string, string]> = [];
  for (const [i, { key, value }] of rows.entries()) {
    const k = key.trim();
    if (!k && !value) continue;
    if (!k) issues.push({ index: i, message: `第 ${i + 1} 行：请填写${keyName}` });
    else if (seen.has(k)) issues.push({ index: i, message: dup(i, seen.get(k) ?? 0) });
    else {
      seen.set(k, i);
      entries.push([k, value]);
    }
  }
  return { issues, record: Object.fromEntries(entries) as Record<string, string> };
}

function refineKv(
  ctx: z.RefinementCtx,
  path: string,
  rows: KvRow[],
  keyName: string,
  dup: DupFn,
  emptyMsg: string | null,
  rec: { keyType: z.ZodType<string>; valueType: z.ZodType<string> },
  skipEmpty: boolean,
) {
  const { issues } = scanKv(rows, keyName, dup);
  for (const iss of issues)
    ctx.addIssue({ code: 'custom', path: [path, iss.index, 'key'], message: iss.message });
  if (!rows.some((r) => r.key.trim() || r.value)) {
    if (emptyMsg) ctx.addIssue({ code: 'custom', path: [path], message: emptyMsg });
    return;
  }
  if (issues.length > 0) return;
  for (const [i, row] of rows.entries()) {
    if (skipEmpty && !row.key.trim() && !row.value) continue;
    for (const [f, s] of [
      ['key', rec.keyType],
      ['value', rec.valueType],
    ] as const) {
      const p = s.safeParse(f === 'key' ? row.key.trim() : row.value);
      if (!p.success)
        ctx.addIssue({
          code: 'custom',
          path: [path, i, f],
          message: firstMsg(p.error.issues, '格式无效'),
        });
    }
  }
}

function KeyValueRows<T extends FieldValues>(p: {
  form: UseFormReturn<T>;
  name: FieldArrayPath<T>;
  prefix: string;
  labels: readonly [string, string, string, string];
  disabled: boolean;
  secret?: boolean;
  extra?: ReactNode;
}) {
  const { fields, append, remove } = useFieldArray({ control: p.form.control, name: p.name });
  const [kLbl, vLbl, rmLbl, addLbl] = p.labels;
  const err = p.form.formState.errors[p.name as keyof T] as
    | ({ root?: RhfErr; message?: string } & Record<number, KvErr>)
    | undefined;
  const rootErr = err?.root?.message ?? err?.message;
  const rootId = `${p.prefix}-err`;
  return (
    <>
      <div className="flex flex-col gap-2">
        {fields.map((row, i) => {
          const [ke, ve] = [err?.[i]?.key?.message, err?.[i]?.value?.message];
          const kd = ke ? `${p.prefix}-${i}-k` : i === 0 && rootErr ? rootId : undefined;
          const parts = [
            ['key', kLbl, 'w-40 shrink-0', ke, kd, false],
            ['value', vLbl, 'min-w-0 flex-1', ve, ve ? `${p.prefix}-${i}-v` : undefined, p.secret],
          ] as const;
          return (
            <div key={row.id} className="flex flex-col gap-1">
              <div className="flex items-center gap-2">
                {parts.map(([f, lbl, cls, msg, desc, sec]) => (
                  <Input
                    key={f}
                    {...p.form.register(`${p.name}.${i}.${f}` as never)}
                    aria-label={`第 ${i + 1} 项${lbl}`}
                    placeholder={f}
                    className={`${cls} font-mono text-xs`}
                    autoComplete="off"
                    disabled={p.disabled}
                    aria-invalid={Boolean(msg)}
                    aria-describedby={desc}
                    {...(sec ? { 'data-agent-secret': true } : {})}
                  />
                ))}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`移除第 ${i + 1} 项${rmLbl}`}
                  disabled={p.disabled}
                  onClick={() => remove(i)}
                >
                  <Trash2 />
                </Button>
              </div>
              <Fd.FieldError id={`${p.prefix}-${i}-k`}>{ke}</Fd.FieldError>
              <Fd.FieldError id={`${p.prefix}-${i}-v`}>{ve}</Fd.FieldError>
            </div>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <SmBtn
          type="button"
          disabled={p.disabled}
          aria-invalid={Boolean(rootErr)}
          aria-describedby={rootErr ? rootId : undefined}
          onClick={() => append({ key: '', value: '' } as never)}
        >
          <Plus data-icon="inline-start" /> {addLbl}
        </SmBtn>
        {p.extra}
      </div>
      <Fd.FieldError id={rootId}>{rootErr}</Fd.FieldError>
    </>
  );
}

const APPROVAL_MODES = [
  { value: 'off', label: '关闭' },
  { value: 'all', label: '每次查询需审批' },
];
const connDup: DupFn = (i, p) => `第 ${i + 1} 行：与第 ${p + 1} 行重复，请合并`;
const domainSchema = (reqConn: boolean) =>
  z
    .object({
      name: S.dataDomainInputSchema.shape.name,
      slug: S.dataDomainInputSchema.shape.slug,
      description: S.dataDomainInputSchema.shape.description.unwrap(),
      datasource: S.dataDomainInputSchema.shape.datasource,
      connection: kvRowSchema,
      queryApprovalMode: S.dataDomainQueryApprovalModeSchema,
    })
    .superRefine((v, ctx) =>
      refineKv(
        ctx,
        'connection',
        v.connection,
        '配置项名称',
        connDup,
        reqConn ? '请至少填写一项连接配置' : null,
        S.dataDomainInputSchema.shape.connection,
        true,
      ),
    );
type DomainForm = z.infer<ReturnType<typeof domainSchema>>;

function DomainFields(p: {
  form: UseFormReturn<DomainForm>;
  editing: boolean;
  canTest: boolean;
  pending: boolean;
  onTesting: (b: boolean) => void;
}) {
  const test = Q.useTestDataDomainConnection();
  const [res, setRes] = useState<{ ok: boolean; error?: string | undefined } | null>(null);
  const { form, onTesting, pending: d } = p;
  const c = form.control;
  useEffect(() => onTesting(test.isPending), [onTesting, test.isPending]);
  useEffect(() => {
    const sub = form.watch((_v, { name }) => {
      if (name === 'datasource' || name?.startsWith('connection')) setRes(null);
    });
    return () => sub.unsubscribe();
  }, [form]);

  const runTest = async () => {
    const v = form.getValues();
    const { issues, record } = scanKv(v.connection, '配置项名称', connDup);
    if (issues[0]) return setRes({ ok: false, error: issues[0].message });
    if (Object.keys(record).length === 0) return setRes({ ok: false, error: '请先填写连接配置' });
    const parsed = S.dataDomainConnectionTestInputSchema.safeParse({
      datasource: v.datasource,
      connection: record,
    });
    if (!parsed.success)
      return setRes({ ok: false, error: firstMsg(parsed.error.issues, '请检查连接配置') });
    setRes(null);
    try {
      setRes(await test.mutateAsync(parsed.data));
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
      <FormField control={c} name="datasource" label="数据源" required mono disabled={d} />
      <Fd.Field data-disabled={d} data-invalid={Boolean(form.formState.errors.connection)}>
        <Fd.FieldLabel>连接配置{!p.editing && <RequiredMark />}</Fd.FieldLabel>
        <KeyValueRows
          form={form}
          name="connection"
          prefix="dd-conn"
          labels={['配置名', '配置值', '连接配置', '添加配置项']}
          disabled={d}
          secret
          extra={
            p.canTest && (
              <SmBtn
                type="button"
                disabled={d}
                aria-busy={test.isPending}
                onClick={() => void runTest()}
              >
                {test.isPending ? '测试中…' : '测试连接'}
              </SmBtn>
            )
          }
        />
        {res && (
          <p role="status" className={res.ok ? 'text-sm text-success' : 'text-sm text-danger'}>
            {res.ok ? '连接成功' : `连接失败：${res.error ?? '未知错误'}`}
          </p>
        )}
        {p.editing && (
          <Fd.FieldDescription>连接配置不回显；留空则保留现有配置。</Fd.FieldDescription>
        )}
      </Fd.Field>
      <SelectField
        control={c}
        name="queryApprovalMode"
        label="查询审批"
        options={APPROVAL_MODES}
        disabled={d}
      />
    </>
  );
}

export function DataDomainFormDialog(p: {
  domain: DataDomain | null;
  canTest: boolean;
  triggerRef?: RefObject<HTMLElement | null> | undefined;
  onClose: () => void;
}) {
  const [create, update] = [Q.useCreateDataDomain(), Q.useUpdateDataDomain()];
  const [testing, setTesting] = useState(false);
  const dm = p.domain;
  const defaults: DomainForm = {
    name: dm?.name ?? '',
    slug: dm?.slug ?? '',
    description: dm?.description ?? '',
    datasource: dm?.datasource ?? 'duckdb',
    connection: [{ key: '', value: '' }],
    queryApprovalMode: dm?.queryApprovalMode ?? 'off',
  };
  return (
    <FormDialog
      onClose={p.onClose}
      title={dm ? `编辑「${dm.name}」` : '新建数据域'}
      schema={domainSchema(!dm)}
      defaultValues={defaults}
      submitLabel={dm ? '保存更改' : '创建'}
      pending={testing}
      draft="填写的内容会丢失。"
      {...defined({ triggerRef: p.triggerRef })}
      onSubmit={async (v) => {
        const connection = scanKv(v.connection, '配置项名称', connDup).record;
        const { connection: _, ...base } = v;
        if (dm) {
          const patch: DataDomainPatch = {
            ...base,
            ...(Object.keys(connection).length > 0 ? { connection } : {}),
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
          editing={Boolean(dm)}
          canTest={p.canTest}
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
          {acc.data?.items.length === 0 && (
            <St.EmptyState variant="filter" scale="inline" title="没有匹配的业务用户" />
          )}
          {acc.data && acc.data.items.length > 0 && (
            <Listbox
              aria-label="可选择的业务用户"
              value={p.form.watch('businessId') || null}
              disabled={d}
              aria-invalid={Boolean(err) || undefined}
              aria-describedby={err ? 'dd-id-biz-err' : undefined}
              onValueChange={(n) =>
                n !== null &&
                p.form.setValue('businessId', n, { shouldDirty: true, shouldValidate: true })
              }
              className="max-h-48 overflow-y-auto"
            >
              {acc.data.items.map((a) => (
                <ListboxItem
                  key={a.businessId}
                  value={a.businessId}
                  label={a.name || a.businessId}
                  size="md"
                >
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
        <Fd.FieldDescription>
          属性用于把业务用户映射到数据域中的身份过滤条件；属性名不能重复。
        </Fd.FieldDescription>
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
  const rows = p.identity
    ? Object.entries(p.identity.properties).map(([key, value]) => ({ key, value }))
    : [];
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
        <IdentityFields
          form={form}
          identity={p.identity}
          canReadAccounts={p.canReadAccounts}
          pending={pending}
        />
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
