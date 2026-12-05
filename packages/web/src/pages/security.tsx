import * as S from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { ArrowUpRight, Plus } from 'lucide-react';
import { useEffect, useState } from 'react';
import { type UseFormReturn, useWatch } from 'react-hook-form';
import { z } from 'zod';
import { ConfirmDialog } from '../components/confirm-dialog.js';
import { DetailInspector } from '../components/detail-inspector.js';
import * as FD from '../components/form-dialog.js';
import { Page, PageBody, PageHeader, PageToolbar, PageTopbar } from '../components/page.js';
import { Button, buttonVariants } from '../components/ui/button.js';
import * as Num from '../components/ui/number-input.js';
import { defined } from '../components/ui/part-class.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs.js';
import { can } from '../lib/access.js';
import { formatDateTime as dt } from '../lib/format.js';
import * as Q from '../lib/queries.js';
import { toastError, toastSuccess } from '../lib/toast.js';
import {
  ACT,
  ApprovalsSection,
  actCol,
  bdg,
  codeSec,
  cp,
  DIR,
  MATCH,
  opts,
  pol,
  rec,
  rel,
  rLink,
  runCol,
  type SecCtx,
  SecList,
  type SecSearch,
  SRC,
  sub,
  t1,
  t2,
  txt,
  useLive,
  ViolationsSection,
} from './security/queues.js';

const TABS = [
  ['policies', '策略'],
  ['approvals', '外发审批'],
  ['events', '事件'],
  ['violations', '违规处置'],
] as const;
const ACT_O = opts(ACT);

const policySchema = S.contentPolicyCreateSchema
  .pick({ name: true, direction: true, action: true, matchType: true, pattern: true })
  .extend({
    description: S.contentPolicyCreateSchema.shape.description.unwrap(),
    priority: S.contentPolicyCreateSchema.shape.priority.unwrap(),
    enabled: S.contentPolicyCreateSchema.shape.enabled.unwrap(),
    caseSensitive: z.boolean(),
    agentId: z.string().max(160),
  });
type PolicyVals = z.infer<typeof policySchema>;

function PolicyFields({ form, pending }: { form: UseFormReturn<PolicyVals>; pending: boolean }) {
  const f = { control: form.control, disabled: pending };
  const dir = useWatch({ control: form.control, name: 'direction' });
  useEffect(() => {
    if (dir === 'outbound' && form.getValues('action') === 'require_approval')
      form.setValue('action', 'block', { shouldDirty: true, shouldValidate: true });
  }, [dir, form]);
  const actOpts = dir === 'outbound' ? ACT_O.filter((o) => o.value !== 'require_approval') : ACT_O;
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2">
        <FD.FormField {...f} name="name" label="名称" required />
        <FD.FormField {...f} name="priority" label="优先级">
          {(fld, { id, invalid, describedBy }) => (
            <Num.NumberInput
              name={fld.name}
              value={Number.isFinite(fld.value) ? fld.value : null}
              step={1}
              disabled={pending}
              onValueChange={(n, d) => {
                if (d?.reason === 'input-commit') {
                  d.cancel();
                  return;
                }
                fld.onChange(n ?? Number.NaN);
              }}
            >
              <Num.NumberInputGroup>
                <Num.NumberInputDecrement />
                <Num.NumberInputControl
                  ref={fld.ref}
                  id={id}
                  inputMode="numeric"
                  onBlur={fld.onBlur}
                  aria-invalid={invalid}
                  {...defined({ 'aria-describedby': describedBy })}
                />
                <Num.NumberInputIncrement />
              </Num.NumberInputGroup>
            </Num.NumberInput>
          )}
        </FD.FormField>
      </div>
      <FD.TextareaField {...f} name="description" label="描述" rows={2} />
      <div className="grid gap-4 sm:grid-cols-3">
        <FD.SelectField {...f} name="direction" label="方向" options={opts(DIR)} />
        <FD.SelectField {...f} name="action" label="动作" options={actOpts} />
        <FD.SelectField {...f} name="matchType" label="匹配类型" options={opts(MATCH)} />
      </div>
      <FD.FormField
        {...f}
        name="pattern"
        label="匹配规则"
        required
        description="关键词用原文，正则或密钥按所选匹配类型填写。"
      />
      <div className="grid gap-4 sm:grid-cols-2">
        <FD.FormField
          {...f}
          name="agentId"
          label="专家范围"
          placeholder="全部专家"
          description="填写专家 ID 时只作用于该专家，留空表示全部专家。"
        />
        <div className="flex flex-col gap-4">
          <FD.SwitchField {...f} name="caseSensitive" label="区分大小写" />
          <FD.SwitchField {...f} name="enabled" label="启用" />
        </div>
      </div>
    </>
  );
}

function PoliciesSection({
  canManage,
  creating,
  onCreating,
}: {
  canManage: boolean;
  creating: boolean;
  onCreating: (v: boolean) => void;
}) {
  const q = Q.useSecurityPolicies();
  const create = Q.useCreateSecurityPolicy();
  const update = Q.useUpdateSecurityPolicy();
  const remove = Q.useDeleteSecurityPolicy();
  const rows = q.data ?? [];
  const insp = useLive(rows);
  const [editing, setEditing] = useState<S.ContentPolicy | null>(null);
  const [deleting, setDeleting] = useState<S.ContentPolicy | null>(null);
  const [toggling, setToggling] = useState(false);

  const toggle = async (p: S.ContentPolicy) => {
    if (toggling) return;
    setToggling(true);
    try {
      await update.mutateAsync({ id: p.id, input: { enabled: !p.enabled } });
      toastSuccess(p.enabled ? '策略已停用' : '策略已启用');
    } catch (e) {
      toastError(e);
    } finally {
      setToggling(false);
    }
  };

  const m = editing ?? (creating ? undefined : null);
  const stageBtn = canManage ? (
    <Button variant="outline" size="sm" onClick={() => onCreating(true)}>
      新建策略
    </Button>
  ) : null;

  return (
    <>
      <SecList
        q={q}
        rows={rows}
        rowLabel={(p) => p.name}
        onRow={insp.open}
        stageAction={stageBtn}
        meta={['内容策略', 'pace.security.policies-columns', '条策略', '内容策略没有加载出来']}
        empty={['建立内容安全策略', '定义入站与出站检测规则，支持拦截、脱敏或转交人工审批。']}
        cols={[
          ['name', '名称', (p) => t1(p.name), '180/1.5', 'L', 'name'],
          ['direction', '方向', (p) => DIR[p.direction], '72'],
          ['action', '动作', (p) => bdg(ACT[p.action]), '96'],
          ['matchType', '匹配类型', (p) => MATCH[p.matchType], '88'],
          ['enabled', '状态', (p) => bdg(p.enabled), '76'],
          ['pattern', '匹配规则', (p) => t2(p.pattern), '160/1.2', 'H'],
          ['agentId', '专家范围', (p) => t2(p.agentId, '全部专家'), '120/1', 'H'],
          ['priority', '优先级', (p) => p.priority, '76', 'HN', 'priority'],
          ['version', '版本', (p) => `v${p.version}`, '64', 'HN', 'version'],
          ['updatedAt', '更新时间', (p) => rel(p.updatedAt, 1), '112', 'H', 'updatedAt'],
          actCol((p) => `查看策略 ${p.name} 详情`, insp.open, '详情'),
        ]}
      />
      <DetailInspector
        {...insp.base}
        closeDisabled={toggling}
        title={(p) => p.name}
        eyebrow={(p) => bdg(p.enabled)}
        description={(p) => `v${p.version} · 更新于 ${dt(p.updatedAt)}`}
        footer={(p) =>
          canManage ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button
                variant="destructive"
                size="sm"
                disabled={toggling}
                onClick={() => setDeleting(p)}
              >
                删除
              </Button>
              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={toggling}
                  aria-busy={toggling}
                  onClick={() => void toggle(p)}
                >
                  {p.enabled ? '停用' : '启用'}
                </Button>
                <Button size="sm" disabled={toggling} onClick={() => setEditing(p)}>
                  编辑
                </Button>
              </div>
            </div>
          ) : undefined
        }
        sections={(p) => [
          {
            title: '基础信息',
            rows: rec([
              ['方向', DIR[p.direction]],
              ['动作', bdg(ACT[p.action])],
              ['匹配类型', MATCH[p.matchType]],
              ['优先级', p.priority, true],
              ['区分大小写', p.caseSensitive ? '是' : '否'],
              ['专家范围', p.agentId ? cp(p.agentId, '复制专家 ID') : '全部专家'],
              ['策略 ID', cp(p.id, '复制策略 ID')],
              ['创建时间', dt(p.createdAt), true],
              ['更新时间', dt(p.updatedAt), true],
            ]),
          },
          codeSec('匹配规则', p.pattern, '复制规则'),
          ...(p.description
            ? [
                {
                  title: '描述',
                  content: (
                    <p className="text-sm leading-6 text-fg [overflow-wrap:anywhere]">
                      {p.description}
                    </p>
                  ),
                },
              ]
            : []),
        ]}
      />
      {m !== null && (
        <FD.FormDialog
          title={m ? '编辑策略' : '新建策略'}
          description="策略按优先级从高到低匹配，命中后执行所选动作。"
          className="max-w-xl sm:max-w-xl"
          submitLabel={m ? '保存更改' : '创建策略'}
          pendingLabel="正在保存…"
          draft="填写的内容会丢失。"
          schema={policySchema}
          defaultValues={{
            name: m?.name ?? '',
            description: m?.description ?? '',
            direction: m?.direction ?? 'inbound',
            action:
              m?.direction === 'outbound' && m.action === 'require_approval'
                ? 'block'
                : (m?.action ?? 'block'),
            matchType: m?.matchType ?? 'keyword',
            pattern: m?.pattern ?? '',
            caseSensitive: m?.caseSensitive ?? false,
            agentId: m?.agentId ?? '',
            priority: m?.priority ?? 100,
            enabled: m?.enabled ?? true,
          }}
          onClose={() => (m ? setEditing(null) : onCreating(false))}
          onSubmit={async (v) => {
            const input = { ...v, agentId: v.agentId.trim() || null };
            if (m) {
              await update.mutateAsync({ id: m.id, input });
              toastSuccess('策略已更新');
            } else {
              await create.mutateAsync(input);
              toastSuccess('策略已创建');
            }
          }}
        >
          {(form, { pending }) => <PolicyFields form={form} pending={pending} />}
        </FD.FormDialog>
      )}
      {deleting && (
        <ConfirmDialog
          open
          title="删除内容策略"
          description={`删除「${deleting.name}」后，新请求不再按此策略检查；已有事件记录保留。`}
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            const id = deleting.id;
            await remove.mutateAsync(id);
            toastSuccess('策略已删除');
            if (insp.item?.id === id) insp.close();
          }}
        />
      )}
    </>
  );
}

function EventsSection({ ctx }: { ctx: SecCtx }) {
  const q = Q.useSecurityEvents(
    defined({ action: ctx.s.eventAction, sourceKind: ctx.s.eventSource }),
  );
  const rows = q.data?.pages.flatMap((p) => p.items) ?? [];
  const insp = useLive(rows);
  return (
    <>
      <SecList
        ctx={ctx}
        q={q}
        rows={rows}
        rowLabel={(e) => `${e.policyName} · ${dt(e.createdAt)}`}
        onRow={insp.open}
        meta={['策略事件', 'pace.security.events-columns', '条事件', '策略事件没有加载出来']}
        empty={['还没有触发策略事件', '命中策略的请求会记录脱敏摘要。', '没有匹配的策略事件']}
        filters={[
          ['eventAction', 'all', '按动作筛选', '动作', opts(ACT, '全部动作'), 'w-32'],
          ['eventSource', 'all', '按来源筛选', '来源', opts(SRC, '全部来源'), 'w-32'],
        ]}
        cols={[
          ['createdAt', '时间', (e) => rel(e.createdAt), '112', 'L', 'createdAt'],
          [
            'policy',
            '策略',
            (e) => pol(e.policyName, e.policyVersion),
            '140/1.2',
            '',
            'policyName',
          ],
          ['action', '动作', (e) => bdg(ACT[e.action]), '92'],
          ['source', '来源', (e) => SRC[e.sourceKind], '96'],
          ['snippet', '摘要', (e) => txt(e.snippet), '160/1.5'],
          ['direction', '方向', (e) => DIR[e.direction], '68', 'H'],
          ['actor', '操作者', (e) => t2(e.actor), '110/1', 'H'],
          runCol(),
          ['destination', '目标', (e) => txt(e.destination), '110/1', 'H'],
          actCol((e) => `查看事件 ${e.policyName} · ${dt(e.createdAt)}`, insp.open),
        ]}
      />
      <DetailInspector
        {...insp.base}
        title={(e) => e.policyName}
        eyebrow={(e) => bdg(ACT[e.action])}
        description={(e) => `v${e.policyVersion} · ${dt(e.createdAt)}`}
        footer={(e) =>
          e.runId ? (
            <div className="flex items-center justify-end gap-2">
              <Link
                to="/runs/$runId"
                params={{ runId: e.runId }}
                search={{ backTo: ctx.backTo }}
                className={buttonVariants({ variant: 'outline', size: 'sm' })}
              >
                查看关联运行 <ArrowUpRight data-icon="inline-end" aria-hidden="true" />
              </Link>
            </div>
          ) : undefined
        }
        sections={(e) => [
          {
            title: '事件信息',
            rows: rec([
              ['命中策略', sub(e.policyName, `v${e.policyVersion}`)],
              ['动作', bdg(ACT[e.action])],
              ['方向', DIR[e.direction]],
              ['来源', sub(SRC[e.sourceKind], e.sourceId)],
              ['操作者', e.actor ?? '—', Boolean(e.actor)],
              ['目标', e.destination ?? '—'],
              ['触发时间', dt(e.createdAt), true],
              ['事件 ID', cp(e.id, '复制事件 ID')],
              ['关联运行', rLink(e.runId, ctx.backTo)],
              e.channelId ? ['关联频道', e.channelId, true] : false,
            ]),
          },
          codeSec('脱敏内容摘要', e.snippet, '复制摘要'),
        ]}
      />
    </>
  );
}

const TabBadge = ({
  q,
}: {
  q: { data?: { pages: { items: unknown[] }[] } | undefined; hasNextPage?: boolean | undefined };
}) => {
  const n = q.data?.pages.reduce((s, p) => s + p.items.length, 0) ?? 0;
  return n > 0 ? (
    <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-pill bg-warning-soft px-1.5 font-mono text-2xs font-medium leading-none text-warning tabular-nums">
      {q.hasNextPage ? `${n}+` : n}
    </span>
  ) : null;
};
const PendingApprBadge = () => <TabBadge q={Q.useSecurityApprovals('pending')} />;
const OpenViolBadge = () => <TabBadge q={Q.useSecurityViolations('open')} />;

export function SecurityPage() {
  const s = useSearch({ from: '/_shell/security' });
  const nav = useNavigate({ from: '/security' });
  const loc = useLocation();
  const me = useQuery(Q.meQuery);
  const canRead = can(me.data, 'security.read');
  const canManage = can(me.data, 'security.manage');
  const tab = s.tab ?? 'policies';
  const [creating, setCreating] = useState(false);
  const go = (p: Partial<SecSearch>) =>
    void nav({ to: '/security', search: { ...s, ...p }, replace: true });
  const ctx: SecCtx = { s, go, backTo: `${loc.pathname}${loc.searchStr}` };

  return (
    <Page>
      <Tabs
        value={tab}
        onValueChange={(n, d) => {
          d.cancel();
          if (n !== tab && TABS.some(([v]) => v === n)) go({ tab: n as (typeof TABS)[number][0] });
        }}
        className="min-h-0 flex-1 gap-4"
      >
        <PageTopbar>
          <PageHeader
            title="安全运营"
            {...defined({
              actions:
                tab === 'policies' && canManage ? (
                  <Button onClick={() => setCreating(true)}>
                    <Plus data-icon="inline-start" aria-hidden="true" />
                    新建策略
                  </Button>
                ) : undefined,
            })}
          />
          <PageToolbar>
            <TabsList variant="line" aria-label="安全运营分区">
              {TABS.map(([v, lbl]) => (
                <TabsTrigger key={v} value={v}>
                  {lbl}
                  {canRead && v === 'approvals' && <PendingApprBadge />}
                  {canRead && v === 'violations' && <OpenViolBadge />}
                </TabsTrigger>
              ))}
            </TabsList>
          </PageToolbar>
        </PageTopbar>
        <PageBody>
          <TabsContent value={tab} className="min-w-0">
            {tab === 'policies' && (
              <PoliciesSection canManage={canManage} creating={creating} onCreating={setCreating} />
            )}
            {tab === 'approvals' && <ApprovalsSection canManage={canManage} ctx={ctx} />}
            {tab === 'events' && <EventsSection ctx={ctx} />}
            {tab === 'violations' && <ViolationsSection canManage={canManage} ctx={ctx} />}
          </TabsContent>
        </PageBody>
      </Tabs>
    </Page>
  );
}
