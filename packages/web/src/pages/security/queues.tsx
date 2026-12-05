import * as S from '@agentport/shared';
import { Link } from '@tanstack/react-router';
import { ArrowUpRight, ShieldCheck } from 'lucide-react';
import { type ComponentProps, type ReactNode, type RefObject, useState } from 'react';
import { z } from 'zod';
import { CopyButton } from '../../components/copy-button.js';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import { DetailInspector, useInspector } from '../../components/detail-inspector.js';
import { DraftGuardDialogs, useDraftGuard } from '../../components/draft-guard.js';
import { FilterSelect } from '../../components/filter-select.js';
import * as FD from '../../components/form-dialog.js';
import type { RecordRow } from '../../components/record-rows.js';
import * as St from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import { Field, FieldError, FieldGroup, FieldLabel } from '../../components/ui/field.js';
import { Textarea } from '../../components/ui/textarea.js';
import { errorMessage } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { formatDateTime as dt, formatRelative as relFmt, shortId } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import type { securitySearchSchema } from '../../routes/-search.js';

type Tone = Exclude<ComponentProps<typeof StatusBadge>['tone'], undefined>;
type Pair = readonly [string, Tone];
export type SecSearch = z.infer<typeof securitySearchSchema>;
export type SecCtx = { s: SecSearch; go: (p: Partial<SecSearch>) => void; backTo: string };

export const DIR: Record<S.ContentPolicyDirection, string> = { inbound: '入站', outbound: '出站' };
export const ACT: Record<S.ContentPolicyAction, Pair> = {
  block: ['拦截', 'danger'],
  redact: ['脱敏', 'default'],
  require_approval: ['人工审批', 'warn'],
};
export const MATCH: Record<S.ContentPolicyMatchType, string> = {
  keyword: '关键词',
  regex: '正则',
  secret: '密钥',
  pii: 'PII',
};
export const SRC: Record<S.PolicySourceKind, string> = {
  run_prompt: '运行输入',
  channel_message: '频道消息',
  model_request: '模型请求',
  assistant_output: '助手输出',
};
const APPR: Record<S.PolicyApprovalStatus, Pair> = {
  pending: ['待审批', 'warn'],
  approved: ['已批准', 'success'],
  rejected: ['已拒绝', 'danger'],
  expired: ['已过期', 'default'],
};
const VIOL: Record<S.ViolationCaseStatus, Pair> = {
  open: ['待处理', 'warn'],
  investigating: ['调查中', 'brand'],
  resolved: ['已解决', 'success'],
  dismissed: ['已忽略', 'default'],
};
const SEV: Record<S.ViolationSeverity, Pair> = {
  low: ['低', 'default'],
  medium: ['中', 'warn'],
  high: ['高', 'danger'],
};
const SUBJ: Record<S.ViolationCase['subjectKind'], string> = {
  user: '用户',
  agent: '专家',
  channel: '频道',
};

export const opts = (m: Record<string, string | Pair>, all?: string) => [
  ...(all ? [{ value: 'all', label: all }] : []),
  ...Object.entries(m).map(([value, v]) => ({ value, label: typeof v === 'string' ? v : v[0] })),
];

type ColSpec<T> = [string, string, (r: T) => ReactNode, string, string?, (keyof T)?];
const pw = (w: string) =>
  w.includes('/') ? `minmax(${w.split('/')[0]}px,${w.split('/')[1]}fr)` : `${w}px`;
const mkCols = <T,>(xs: ColSpec<T>[]): DataColumn<T>[] =>
  xs.map(([id, header, cell, w, f = '', sort]) => ({
    id,
    header,
    cell,
    width: pw(w),
    ...(f.includes('L') && { locked: true }),
    ...(f.includes('H') && { hiddenByDefault: true }),
    ...(f.includes('N') && { numeric: true }),
    ...(f.includes('E') && { align: 'end' as const }),
    ...(sort && { sortValue: (r: T) => r[sort] as string | number | null }),
  }));

export const bdg = (p: Pair | boolean) => {
  const [l, t]: Pair =
    typeof p === 'boolean' ? [p ? '启用' : '停用', p ? 'success' : 'default'] : p;
  return <StatusBadge tone={t}>{l}</StatusBadge>;
};
export const txt = (v?: string | null, k: 0 | 1 | 2 = 0, fb = '—') => {
  const cls =
    k === 1
      ? 'font-medium text-fg'
      : k === 2
        ? 'font-mono text-xs text-fg'
        : 'text-muted-foreground';
  return v ? (
    <span className={cn('block truncate', cls)} title={v}>
      {v}
    </span>
  ) : (
    <span className="text-muted-foreground">{fb}</span>
  );
};
export const t1 = (v?: string | null) => txt(v, 1);
export const t2 = (v?: string | null, fb?: string) => txt(v, 2, fb);
export const rel = (v: string, xs?: 1) => (
  <span
    className={cn('font-mono tabular-nums text-muted-foreground', xs && 'text-xs')}
    title={dt(v)}
  >
    {relFmt(v)}
  </span>
);
const cpBtn = (value: string, label: string) => (
  <CopyButton value={value} label={label} className="-my-1 -mr-1.5 shrink-0" />
);
export const cp = (v: string, l: string) => (
  <span className="inline-flex min-w-0 items-center justify-end gap-1.5">
    <span className="min-w-0 break-all font-mono text-xs text-fg">{v}</span>
    {cpBtn(v, l)}
  </span>
);
export const rLink = (runId: string | null, backTo: string) =>
  runId ? (
    <span className="inline-flex min-w-0 items-center justify-end gap-1.5">
      <Link
        to="/runs/$runId"
        params={{ runId }}
        search={{ backTo }}
        className="inline-flex min-w-0 items-center gap-1 font-mono text-xs text-link underline underline-offset-4 hover:text-fg"
      >
        <span className="break-all">{runId}</span>
        <ArrowUpRight className="size-3.5 shrink-0" aria-hidden="true" />
      </Link>
      {cpBtn(runId, '复制运行 ID')}
    </span>
  ) : (
    '—'
  );
export const sub = (a: string, b: string) => (
  <>
    {a}
    <span className="ml-2 font-mono text-xs text-muted-foreground">{b}</span>
  </>
);
export const pol = (n: string, v: number) => (
  <span className="flex min-w-0 flex-col">
    {t1(n)}
    <span className="text-xs text-muted-foreground">v{v}</span>
  </span>
);
export const codeSec = (title: string, v: string, cpLabel?: string) => ({
  title,
  badge: cpLabel && v ? cpBtn(v, cpLabel) : undefined,
  content: (
    <pre className="overflow-x-auto rounded-item border border-code-line bg-code p-3 font-mono text-xs leading-5 whitespace-pre-wrap text-fg [overflow-wrap:anywhere]">
      {v || '—'}
    </pre>
  ),
});
const box = (t: string) => (
  <p className="rounded-item border border-line bg-sunken p-3 text-sm leading-6 text-fg [overflow-wrap:anywhere]">
    {t}
  </p>
);
export const rec = (xs: (readonly [string, ReactNode, boolean?] | false)[]): RecordRow[] =>
  xs
    .filter((x): x is readonly [string, ReactNode, boolean?] => Boolean(x))
    .map(([label, value, mono]) => ({ label, value, ...(mono ? { mono } : {}) }));
export const runCol = <T extends { runId: string | null }>(): ColSpec<T> => [
  'runId',
  '运行',
  (r) =>
    r.runId ? (
      <code className="font-mono text-xs text-muted-foreground" title={r.runId}>
        {shortId(r.runId)}
      </code>
    ) : (
      <span className="text-muted-foreground">—</span>
    ),
  '96',
  'H',
];
export const actCol = <T,>(
  lbl: (r: T) => string,
  fn: (r: T, el: HTMLElement) => void,
  text = '查看',
): ColSpec<T> => [
  'actions',
  '操作',
  (r) => (
    <div className="flex justify-end">
      <Button variant="ghost" size="sm" aria-label={lbl(r)} onClick={(e) => fn(r, e.currentTarget)}>
        {text}
      </Button>
    </div>
  ),
  '80',
  'E',
];

type FilterT = [
  keyof SecSearch,
  string,
  string,
  string,
  { value: string; label: string }[],
  string,
];
type PagedQ = ComponentProps<typeof CursorListFooter>['query'];
type BaseQ = {
  isPending: boolean;
  isError: boolean;
  error: unknown;
  data: unknown;
  refetch: () => Promise<unknown>;
};

export function useLive<T extends { id: string }>(rows: T[]) {
  const insp = useInspector<T>();
  const active = insp.item ? (rows.find((r) => r.id === insp.item?.id) ?? insp.item) : null;
  return {
    ...insp,
    active,
    base: { item: active, onClose: insp.close, triggerRef: insp.triggerRef },
  };
}

export function SecList<T extends { id: string }>({
  ctx,
  q,
  rows,
  cols,
  meta: [label, key, unit, errTitle],
  empty: [eTitle, eDesc, fTitle, fBtn = '清除全部筛选'],
  filters = [],
  stageAction,
  rowLabel,
  onRow,
}: {
  ctx?: SecCtx;
  q: BaseQ & Partial<PagedQ>;
  rows: T[];
  cols: ColSpec<T>[];
  meta: [string, string, string, string];
  empty: [string, string, string?, string?];
  filters?: FilterT[];
  stageAction?: ReactNode;
  rowLabel: (r: T) => string;
  onRow: (r: T, el: HTMLElement) => void;
}) {
  const isPaged = 'fetchNextPage' in q && typeof q.fetchNextPage === 'function';
  const clear = () => ctx?.go(Object.fromEntries(filters.map(([k]) => [k, undefined])));
  const chips: St.EmptyFilterChip[] = ctx
    ? filters.flatMap(([k, def, , chip, o]) => {
        const val = (ctx.s[k] as string | undefined) ?? def;
        return val === def
          ? []
          : [
              {
                key: k,
                label: chip,
                value: o.find((x) => x.value === val)?.label ?? val,
                onRemove: () => ctx.go({ [k]: undefined }),
              },
            ];
      })
    : [];
  const cnt = q.isPending
    ? '加载中…'
    : q.isError
      ? '数量不可用'
      : `${q.hasNextPage ? '已加载' : '共'} ${rows.length} ${unit}`;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {(filters.length > 0 || rows.length > 0) && (
        <div className="flex flex-wrap items-center gap-2">
          {ctx &&
            filters.map(([k, def, lbl, , o, w]) => (
              <FilterSelect
                key={k}
                value={(ctx.s[k] as string | undefined) ?? def}
                options={o}
                label={lbl}
                className={w}
                onValueChange={(v) => ctx.go({ [k]: v === def ? undefined : v })}
              />
            ))}
          <span role="status" className="ml-auto text-xs tabular-nums text-muted-foreground">
            {cnt}
          </span>
        </div>
      )}
      {!(Boolean(q.data) && rows.length === 0) && chips.length > 0 && (
        <St.ActiveFilterChips filters={chips} onClearAll={clear} />
      )}
      {q.isPending && <St.LoadingState rows={4} />}
      {q.isError && (
        <St.ErrorState error={q.error} onRetry={() => void q.refetch()} title={errTitle} />
      )}
      {Boolean(q.data) &&
        rows.length === 0 &&
        (chips.length > 0 ? (
          <St.EmptyState
            variant="filter"
            scale="section"
            title={fTitle ?? ''}
            activeFilters={chips}
            action={
              <Button variant="outline" size="sm" onClick={clear}>
                {fBtn}
              </Button>
            }
          />
        ) : stageAction !== undefined ? (
          <St.EmptyState
            variant="stage"
            scale="section"
            specimen="security"
            title={eTitle}
            description={eDesc}
            action={stageAction}
          />
        ) : (
          <St.EmptyState
            variant="clear"
            scale="section"
            icon={<ShieldCheck className="size-5" aria-hidden="true" />}
            title={eTitle}
            description={eDesc}
          />
        ))}
      {rows.length > 0 && (
        <>
          <DataTable
            rows={rows}
            columns={mkCols(cols)}
            rowKey={(r) => r.id}
            rowLabel={rowLabel}
            label={label}
            storageKey={key}
            hideRowCount
            onRowClick={onRow}
          />
          {isPaged && (
            <CursorListFooter
              query={q as PagedQ}
              errorTitle="下一页加载失败，保留已加载的记录"
              showEndLabel
            />
          )}
        </>
      )}
    </div>
  );
}

export function ApprovalsSection({ canManage, ctx }: { canManage: boolean; ctx: SecCtx }) {
  const status = ctx.s.approvalStatus ?? 'pending';
  const q = Q.useSecurityApprovals(status);
  const decide = Q.useDecideSecurityApproval();
  const rows = q.data?.pages.flatMap((p) => p.items) ?? [];
  const insp = useLive(rows);
  const [note, setNote] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const open = (a: S.PolicyApproval, el: HTMLElement) => {
    setNote('');
    setErr(null);
    insp.open(a, el);
  };
  const act = async (a: S.PolicyApproval, decision: 'approve' | 'reject') => {
    if (decide.isPending) return;
    setErr(null);
    try {
      await decide.mutateAsync({
        id: a.id,
        input: { decision, ...(note.trim() ? { note: note.trim() } : {}) },
      });
      toastSuccess(decision === 'approve' ? '已批准' : '已拒绝');
      insp.close();
    } catch (e) {
      setErr(errorMessage(e));
    }
  };

  return (
    <>
      <SecList
        ctx={ctx}
        q={q}
        rows={rows}
        rowLabel={(a) => `${a.policyName} · ${a.requestedBy}`}
        onRow={open}
        meta={['外发审批', 'pace.security.approvals-columns', '条审批', '审批列表没有加载出来']}
        empty={[
          '没有待审批的外发内容',
          '命中人工审批策略的请求会在此排队。',
          `没有${APPR[status][0]}的外发审批`,
          '查看待审批',
        ]}
        filters={[['approvalStatus', 'pending', '按审批状态筛选', '审批状态', opts(APPR), 'w-36']]}
        cols={[
          ['requestedAt', '请求时间', (a) => rel(a.requestedAt), '112', 'L', 'requestedAt'],
          [
            'policy',
            '策略',
            (a) => pol(a.policyName, a.policyVersion),
            '150/1.3',
            '',
            'policyName',
          ],
          ['requestedBy', '申请人', (a) => t2(a.requestedBy), '110/1'],
          ['destination', '目标', (a) => txt(a.destination), '120/1'],
          ['status', '状态', (a) => bdg(APPR[a.status]), '88'],
          ['source', '来源', (a) => SRC[a.sourceKind], '96', 'H'],
          ['expiresAt', '到期时间', (a) => rel(a.expiresAt, 1), '112', 'H', 'expiresAt'],
          ['decidedBy', '决策人', (a) => t2(a.decidedBy), '100/1', 'H'],
          runCol(),
          ['payloadHash', '载荷哈希', (a) => t2(a.payloadHash), '120/1', 'H'],
          actCol((a) => `查看审批 ${a.policyName} · ${a.requestedBy}`, open),
        ]}
      />
      <DetailInspector
        {...insp.base}
        closeDisabled={decide.isPending}
        title={(a) => a.policyName}
        eyebrow={(a) => bdg(APPR[a.status])}
        description={(a) => `v${a.policyVersion} · 请求于 ${dt(a.requestedAt)}`}
        footer={(a) =>
          canManage && a.status === 'pending' ? (
            <div className="flex items-center justify-end gap-2">
              <Button variant="outline" size="sm" disabled={decide.isPending} onClick={insp.close}>
                关闭
              </Button>
              <Button
                variant="destructive"
                size="sm"
                disabled={decide.isPending}
                aria-busy={decide.isPending}
                data-agent-confirm="拒绝这条外发审批请求"
                onClick={() => void act(a, 'reject')}
              >
                拒绝
              </Button>
              <Button
                size="sm"
                disabled={decide.isPending}
                aria-busy={decide.isPending}
                data-agent-confirm="批准这条外发审批请求"
                onClick={() => void act(a, 'approve')}
              >
                批准
              </Button>
            </div>
          ) : undefined
        }
        sections={(a) => [
          {
            title: '请求上下文',
            rows: rec([
              ['审批 ID', cp(a.id, '复制审批 ID')],
              ['命中策略', sub(a.policyName, `v${a.policyVersion}`)],
              ['来源', sub(SRC[a.sourceKind], a.sourceId)],
              ['目标', a.destination ?? '—'],
              ['申请人', a.requestedBy, true],
              ['请求时间', dt(a.requestedAt), true],
              ['到期时间', dt(a.expiresAt), true],
              ['关联运行', rLink(a.runId, ctx.backTo)],
              a.channelId ? ['关联频道', a.channelId, true] : false,
              a.consumedAt ? ['消费时间', dt(a.consumedAt), true] : false,
            ]),
          },
          codeSec('载荷哈希', a.payloadHash, '复制载荷哈希'),
          ...(a.decidedBy || a.decidedAt || a.note
            ? [
                {
                  title: '决策记录',
                  rows: rec([
                    a.decidedBy ? ['决策人', a.decidedBy, true] : false,
                    a.decidedAt ? ['决策时间', dt(a.decidedAt), true] : false,
                    a.note ? ['审批说明', a.note] : false,
                  ]),
                },
              ]
            : []),
          ...(canManage && a.status === 'pending'
            ? [
                {
                  title: '审批决策',
                  content: (
                    <Field data-invalid={Boolean(err)} data-disabled={decide.isPending}>
                      <FieldLabel htmlFor="approval-note">备注</FieldLabel>
                      <Textarea
                        id="approval-note"
                        rows={3}
                        maxLength={500}
                        placeholder="可选，填写批准或拒绝原因…"
                        disabled={decide.isPending}
                        value={note}
                        onChange={(e) => setNote(e.target.value)}
                      />
                      <FieldError>{err ?? undefined}</FieldError>
                    </Field>
                  ),
                },
              ]
            : []),
        ]}
      />
    </>
  );
}

const violSchema = z.object({
  status: S.violationCaseStatusSchema,
  assigneeBusinessId: z.string().max(160),
  resolution: S.violationCaseUpdateSchema.shape.resolution.unwrap().unwrap(),
});

function ViolationInspector({
  v,
  canManage,
  backTo,
  triggerRef,
  onClose,
}: {
  v: S.ViolationCase;
  canManage: boolean;
  backTo: string;
  triggerRef: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const update = Q.useUpdateSecurityViolation();
  const form = useZodForm(violSchema, {
    defaultValues: {
      status: v.status,
      assigneeBusinessId: v.assigneeBusinessId ?? '',
      resolution: v.resolution ?? '',
    },
  });
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const pending = update.isPending && !saved;
  const guard = useDraftGuard(canManage && !saved && form.formState.isDirty, pending, onClose);
  const f = { control: form.control, disabled: pending };
  const formId = 'security-violation-form';
  const submit = form.handleSubmit(
    async (vals) => {
      if (!canManage || pending) return;
      setErr(null);
      try {
        await update.mutateAsync({
          id: v.id,
          input: {
            status: vals.status,
            assigneeBusinessId: vals.assigneeBusinessId.trim() || null,
            resolution: vals.resolution.trim() || null,
          },
        });
        toastSuccess('处置已保存');
        setSaved(true);
        guard.finish();
      } catch (e) {
        setErr(errorMessage(e));
      }
    },
    () => setErr(null),
  );

  return (
    <>
      <DetailInspector
        item={v}
        onClose={guard.close}
        triggerRef={triggerRef}
        closeDisabled={pending}
        title={v.policyName}
        eyebrow={
          <div className="flex items-center gap-1.5">
            {bdg(SEV[v.severity])}
            {bdg(VIOL[v.status])}
          </div>
        }
        description={`${SUBJ[v.subjectKind]} · ${v.subjectId}`}
        footer={
          canManage ? (
            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pending}
                onClick={guard.close}
              >
                取消
              </Button>
              <Button type="submit" form={formId} size="sm" disabled={pending} aria-busy={pending}>
                {pending ? '正在保存…' : '保存处置'}
              </Button>
            </div>
          ) : undefined
        }
        sections={() => [
          {
            title: '违规信息',
            rows: rec([
              ['状态', bdg(VIOL[v.status])],
              ['严重度', bdg(SEV[v.severity])],
              ['主体', sub(SUBJ[v.subjectKind], v.subjectId)],
              ['负责人', v.assigneeBusinessId ?? '未指派', Boolean(v.assigneeBusinessId)],
              ['创建时间', dt(v.createdAt), true],
              ['更新时间', dt(v.updatedAt), true],
              ['记录 ID', cp(v.id, '复制记录 ID')],
              v.eventId ? ['关联事件', cp(v.eventId, '复制事件 ID')] : false,
              v.runId ? ['关联运行', rLink(v.runId, backTo)] : false,
            ]),
          },
          { title: '违规摘要', content: box(v.summary) },
          canManage
            ? {
                title: '处置更新',
                content: (
                  <form
                    id={formId}
                    aria-label="违规处置"
                    noValidate
                    onSubmit={(e) => {
                      e.preventDefault();
                      void submit();
                    }}
                  >
                    <FieldGroup className="gap-4">
                      <div className="grid gap-4 sm:grid-cols-2">
                        <FD.SelectField {...f} name="status" label="状态" options={opts(VIOL)} />
                        <FD.FormField
                          {...f}
                          name="assigneeBusinessId"
                          label="负责人"
                          placeholder="业务 ID"
                        />
                      </div>
                      <FD.TextareaField
                        {...f}
                        name="resolution"
                        label="处置说明"
                        rows={4}
                        placeholder="记录核查过程与最终处理结论…"
                      />
                      <FieldError>{err ?? undefined}</FieldError>
                    </FieldGroup>
                  </form>
                ),
              }
            : {
                title: '处置说明',
                content: v.resolution ? (
                  box(v.resolution)
                ) : (
                  <p className="text-xs text-muted-foreground">暂无处置说明</p>
                ),
              },
        ]}
      />
      <DraftGuardDialogs guard={guard} draft="填写的处置内容会丢失。" pending={pending} />
    </>
  );
}

export function ViolationsSection({ canManage, ctx }: { canManage: boolean; ctx: SecCtx }) {
  const q = Q.useSecurityViolations(ctx.s.violationStatus ?? 'all');
  const rows = q.data?.pages.flatMap((p) => p.items) ?? [];
  const insp = useLive(rows);
  return (
    <>
      <SecList
        ctx={ctx}
        q={q}
        rows={rows}
        rowLabel={(v) => `${v.policyName} · ${v.subjectId}`}
        onRow={insp.open}
        meta={['违规处置', 'pace.security.violations-columns', '条违规', '违规记录没有加载出来']}
        empty={[
          '当前没有违规记录',
          '严重违规会生成处置记录并跟踪处理结论。',
          '没有匹配该状态的违规记录',
        ]}
        filters={[
          ['violationStatus', 'all', '按处置状态筛选', '处置状态', opts(VIOL, '全部状态'), 'w-36'],
        ]}
        cols={[
          ['createdAt', '时间', (v) => rel(v.createdAt), '112', 'L', 'createdAt'],
          ['policy', '策略', (v) => t1(v.policyName), '140/1.2', '', 'policyName'],
          [
            'subject',
            '主体',
            (v) => (
              <span className="flex min-w-0 flex-col">
                <span className="text-fg">{SUBJ[v.subjectKind]}</span>
                {t2(v.subjectId)}
              </span>
            ),
            '120/1',
          ],
          ['severity', '严重度', (v) => bdg(SEV[v.severity]), '76', '', 'severity'],
          ['status', '状态', (v) => bdg(VIOL[v.status]), '88'],
          ['assignee', '负责人', (v) => t2(v.assigneeBusinessId, '未指派'), '100/1', 'H'],
          ['summary', '摘要', (v) => txt(v.summary), '160/1.4', 'H'],
          ['resolution', '处置说明', (v) => txt(v.resolution), '160/1.4', 'H'],
          runCol(),
          ['updatedAt', '更新时间', (v) => rel(v.updatedAt, 1), '112', 'H', 'updatedAt'],
          actCol((v) => `查看违规 ${v.policyName} · ${v.subjectId}`, insp.open),
        ]}
      />
      {insp.active && (
        <ViolationInspector
          key={insp.active.id}
          v={insp.active}
          canManage={canManage}
          backTo={ctx.backTo}
          triggerRef={insp.triggerRef}
          onClose={insp.close}
        />
      )}
    </>
  );
}
