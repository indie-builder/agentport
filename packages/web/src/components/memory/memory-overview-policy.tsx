import {
  type AgentMemoryAssembly,
  DEFAULT_MEMORY_POLICY,
  type MemoryHealth,
  type MemoryPolicy,
  memoryPolicySchema,
} from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { FileText, Gauge, History, UserRound } from 'lucide-react';
import { type ReactNode, useEffect, useRef } from 'react';
import { Controller } from 'react-hook-form';

import { formatBytes, formatDateTime } from '../../lib/format.js';
import { agentMemoryAssemblyQuery, agentMemoryOverviewQuery, useUpdateAgentMemoryPolicy } from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useEditStateNotify } from '../../lib/use-edit-state-notify.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { col, DataTable } from '../data-table.js';
import { SwitchField } from '../form-dialog.js';
import { MetricCard, MetricGrid } from '../metric-card.js';
import { EmptyState, ErrorState, LoadingState } from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { Field, FieldContent, FieldDescription, FieldError, FieldGroup, FieldLabel } from '../ui/field.js';
import {
  NumberInput,
  NumberInputControl,
  NumberInputDecrement,
  NumberInputGroup,
  NumberInputIncrement,
} from '../ui/number-input.js';
import { RadioGroup, RadioGroupItem } from '../ui/radio-group.js';

const HEALTH_META: Record<MemoryHealth['level'], ['success' | 'warn' | 'danger', string]> = {
  ok: ['success', '正常'],
  warn: ['warn', '注意'],
  danger: ['danger', '异常'],
};
const TRIGGERS: Record<AgentMemoryAssembly['blocks'][number]['trigger'], string> = {
  'every-run': '每轮加载',
  'on-demand': '按需加载',
  skipped: '已跳过',
};
const WRITE_MODES: Array<[MemoryPolicy['writeMode'], string, string]> = [
  ['native_auto', '模型自动写入', '模型运行中可改记忆，改动不进版本账本。'],
  ['proposal_only', '仅提案', '运行期不可写，只能通过记忆提案写入并记账。'],
];
const POLICY_SWITCHES = [
  [
    'enabled',
    '启用专家记忆',
    '仅管主会话记忆，子智能体记忆独立。关闭后运行期不加载、不写入专家记忆，手工浏览与编辑仍然可用。',
  ],
  ['injectPersonalMemory', '注入个人记忆', '仅私有会话生效，频道与服务主体固定不注入。'],
  ['injectRules', '加载项目规则', '关闭后 .claude/rules 不渲染。'],
] as const;

type Block = AgentMemoryAssembly['blocks'][number];
const ASSEMBLY_COLS = [
  col<Block>('name', '对象', (b) => (
    <div>
      <div className="break-all font-mono text-xs" title={b.path}>
        {b.name}
      </div>
      {b.trigger === 'skipped' && b.reason && (
        <div className="mt-0.5 break-words text-xs text-muted-foreground">{b.reason}</div>
      )}
    </div>
  )),
  col<Block>('trigger', '触发方式', (b) => (
    <span className="text-xs text-muted-foreground">{TRIGGERS[b.trigger]}</span>
  )),
  col<Block>(
    'size',
    '大小',
    (b) => (b.trigger === 'skipped' ? '—' : b.kind === 'personal' ? `${b.chars} 字符` : formatBytes(b.chars)),
    { numeric: true },
  ),
];

const Sec = (p: { id: string; title: string; meta?: ReactNode; children: ReactNode }) => (
  <section aria-labelledby={p.id} className="flex flex-col gap-2">
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <h2 id={p.id} className="text-sm font-medium text-fg">
        {p.title}
      </h2>
      {p.meta}
    </div>
    {p.children}
  </section>
);

export function MemoryOverview({ agentId, onOpenFiles }: { agentId: string; onOpenFiles: () => void }) {
  const ov = useQuery(agentMemoryOverviewQuery(agentId));
  const asm = useQuery(agentMemoryAssemblyQuery(agentId));
  if (ov.isPending) return <LoadingState rows={4} />;
  if (!ov.data) return <ErrorState error={ov.error} onRetry={() => void ov.refetch()} />;

  const d = ov.data;
  const share = Math.round(Math.max(d.index.lines / d.index.maxLines, d.index.bytes / d.index.maxBytes) * 100);
  const recent = d.recentChanges.slice(0, 3);
  const rest = d.changesTotal - recent.length;
  const metrics = [
    ['主题文件数', `${d.topics.count} 个`, `共 ${formatBytes(d.topics.bytes)}`, FileText],
    [
      '索引占用',
      `${d.index.lines} 行`,
      `占上限 ${share}% · 上限 ${d.index.maxLines} 行 / ${formatBytes(d.index.maxBytes)}`,
      Gauge,
    ],
    ['当前个人记忆', `${d.personal.chars} 字符`, `上限 ${d.personal.maxChars} 字符`, UserRound],
  ] as const;

  return (
    <div className="flex flex-col gap-5">
      {ov.isError && <ErrorState error={ov.error} onRetry={() => void ov.refetch()} />}
      <div className="flex flex-col gap-2">
        <MetricGrid>
          {metrics.map(([label, value, hint, icon]) => (
            <MetricCard key={label} label={label} value={value} hint={hint} icon={icon} />
          ))}
        </MetricGrid>
        {!d.policy.enabled && (
          <p className="text-xs text-muted-foreground">
            专家主会话记忆已停用，运行期不加载也不写入；子智能体记忆不受此开关影响
          </p>
        )}
      </div>

      <Sec id="memory-health-title" title="健康检查">
        <ul className="divide-y border-y">
          {d.health.map((h) => {
            const [tone, label] = HEALTH_META[h.level];
            return (
              <li key={h.code} className="flex items-start gap-3 py-2.5">
                <StatusBadge tone={tone} className="mt-0.5 shrink-0">
                  {label}
                </StatusBadge>
                <div className="min-w-0 flex-1">
                  <div className="text-sm text-fg">{h.title}</div>
                  <div className="mt-0.5 break-words text-xs text-muted-foreground">{h.detail}</div>
                </div>
              </li>
            );
          })}
        </ul>
        {d.health.some((i) => i.code === 'index_missing') && (
          <div className="flex justify-end">
            <Button variant="outline" size="sm" onClick={onOpenFiles}>
              去文件视图初始化
            </Button>
          </div>
        )}
      </Sec>

      <Sec id="memory-assembly-title" title="装配预览">
        {asm.isPending && <LoadingState rows={3} />}
        {!asm.isPending && !asm.data && <ErrorState error={asm.error} onRetry={() => void asm.refetch()} />}
        {asm.data && (
          <>
            {asm.isError && <ErrorState error={asm.error} onRetry={() => void asm.refetch()} />}
            <DataTable
              label="装配预览"
              rows={asm.data.blocks}
              rowKey={(b) => `${b.kind}-${b.path}`}
              columns={ASSEMBLY_COLS}
            />
            <p className="text-xs tabular-nums text-muted-foreground">
              {`个人 ${asm.data.totals.personalChars} 字符 · 索引 ${formatBytes(asm.data.totals.indexBytes)} · 规则 ${formatBytes(asm.data.totals.rulesBytes)} · 主题 ${formatBytes(asm.data.totals.topicBytes)}`}
            </p>
            {asm.data.notes.length > 0 && (
              <ul className="flex flex-col gap-1 text-xs text-muted-foreground">
                {asm.data.notes.map((n) => (
                  <li key={n} className="break-words">
                    {n}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </Sec>

      <Sec
        id="memory-recent-title"
        title="最近变更"
        meta={
          d.changesTotal > 0 && (
            <span className="text-xs tabular-nums text-muted-foreground">共 {d.changesTotal} 条</span>
          )
        }
      >
        {d.changesTotal === 0 ? (
          <EmptyState
            variant="idle"
            scale="section"
            icon={<History className="size-5" aria-hidden="true" />}
            title="尚无记忆变更"
            description="保存记忆或采纳记忆提案后会写入版本账本。"
          />
        ) : (
          <>
            <ul className="divide-y border-y">
              {recent.map((c) => (
                <li key={`${c.createdAt}-${c.name}`} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2.5">
                  <span className="min-w-0 truncate font-mono text-xs text-fg">{c.name}</span>
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    {formatDateTime(c.createdAt)}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={c.summary}>
                    {c.summary}
                  </span>
                </li>
              ))}
            </ul>
            {rest > 0 && (
              <div className="flex justify-end">
                <Button variant="outline" size="sm" onClick={onOpenFiles}>
                  其余 {rest} 条在文件视图查看
                </Button>
              </div>
            )}
          </>
        )}
      </Sec>
    </div>
  );
}

export function MemoryPolicyPanel(p: {
  agentId: string;
  canWrite?: boolean;
  onDirtyChange?: ((dirty: boolean) => void) | undefined;
  onPendingChange?: ((pending: boolean) => void) | undefined;
}) {
  const ov = useQuery(agentMemoryOverviewQuery(p.agentId));
  const save = useUpdateAgentMemoryPolicy();
  const canWrite = p.canWrite ?? true;
  const policy = ov.data?.policy;
  const { control, handleSubmit, reset, formState } = useZodForm(memoryPolicySchema, {
    defaultValues: policy ?? DEFAULT_MEMORY_POLICY,
  });
  const dirty = formState.isDirty;
  const pending = save.isPending;
  const disabled = pending || !canWrite;
  const synced = useRef<MemoryPolicy | undefined>(undefined);
  useEffect(() => {
    if (policy && synced.current !== policy) {
      synced.current = policy;
      if (!dirty) reset(policy);
    }
  }, [policy, dirty, reset]);
  useEditStateNotify(dirty, pending, p.onDirtyChange, p.onPendingChange);

  if (ov.isPending) return <LoadingState rows={3} />;
  if (!policy) return <ErrorState error={ov.error} onRetry={() => void ov.refetch()} />;

  const renderSwitch = ([name, label, description]: (typeof POLICY_SWITCHES)[number]) => (
    <SwitchField
      key={name}
      control={control}
      name={name}
      label={label}
      description={description}
      disabled={disabled}
      className="items-start gap-3"
    />
  );

  return (
    <form
      className="flex flex-col gap-5"
      noValidate
      onSubmit={handleSubmit((next) => {
        if (disabled) return;
        save.mutate(
          { agentId: p.agentId, policy: next },
          {
            onSuccess: (s) => {
              synced.current = s.policy;
              reset(s.policy);
              toastSuccess('记忆策略已保存');
            },
            onError: toastError,
          },
        );
      })}
    >
      {ov.isError && <ErrorState error={ov.error} onRetry={() => void ov.refetch()} />}
      <FieldGroup className="gap-5">
        {renderSwitch(POLICY_SWITCHES[0])}
        <Field className="gap-2" data-disabled={disabled}>
          <FieldLabel id="memory-policy-write-mode">运行期写入方式</FieldLabel>
          <Controller
            control={control}
            name="writeMode"
            render={({ field }) => (
              <RadioGroup
                aria-labelledby="memory-policy-write-mode"
                {...(field.value === undefined ? {} : { value: field.value })}
                disabled={disabled}
                className="sm:grid-cols-2"
                onValueChange={field.onChange}
              >
                {WRITE_MODES.map(([val, title, desc]) => (
                  <FieldLabel key={val} variant="option">
                    <RadioGroupItem value={val} aria-label={title} className="mt-0.5" />
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span className="text-sm font-medium text-fg">{title}</span>
                      <span className="text-xs text-muted-foreground">{desc}</span>
                    </span>
                  </FieldLabel>
                ))}
              </RadioGroup>
            )}
          />
        </Field>
        {POLICY_SWITCHES.slice(1).map(renderSwitch)}
        <Field
          orientation="horizontal"
          className="items-start gap-3"
          data-disabled={disabled}
          data-invalid={Boolean(formState.errors.topicLimit)}
        >
          <FieldContent>
            <FieldLabel htmlFor="memory-policy-topic-limit">主题数量上限（3–48）</FieldLabel>
            <FieldDescription>超出时新建主题与提案采纳会被拒绝。</FieldDescription>
            <FieldError>{formState.errors.topicLimit?.message}</FieldError>
          </FieldContent>
          <Controller
            control={control}
            name="topicLimit"
            render={({ field }) => (
              <NumberInput
                value={Number.isFinite(field.value) ? field.value : null}
                step={1}
                disabled={disabled}
                className="w-32 shrink-0"
                onValueChange={(n, d) => (d.reason === 'input-commit' ? d.cancel() : field.onChange(n ?? Number.NaN))}
              >
                <NumberInputGroup>
                  <NumberInputDecrement />
                  <NumberInputControl
                    ref={field.ref}
                    id="memory-policy-topic-limit"
                    inputMode="numeric"
                    onBlur={field.onBlur}
                  />
                  <NumberInputIncrement />
                </NumberInputGroup>
              </NumberInput>
            )}
          />
        </Field>
      </FieldGroup>
      {canWrite && (
        <div className="flex justify-end">
          <Button type="submit" disabled={disabled || !dirty} aria-busy={pending}>
            {pending ? '保存中…' : '保存策略'}
          </Button>
        </div>
      )}
    </form>
  );
}
