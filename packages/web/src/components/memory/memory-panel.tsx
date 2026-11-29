import {
  type AgentMemoryAssembly,
  type AgentMemoryOverview,
  type MemoryHealth,
  type MemoryPolicy,
  memoryPolicySchema,
} from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { FileText, Gauge, History, UserRound } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Controller } from 'react-hook-form';
import { type MemoryView, memoryViews } from '../../lib/detail-tabs.js';
import { formatBytes, formatDateTime } from '../../lib/format.js';
import {
  agentMemoryAssemblyQuery,
  agentMemoryOverviewQuery,
  useUpdateAgentMemoryPolicy,
} from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useEditStateNotify } from '../../lib/use-edit-state-notify.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { ConfirmDialog } from '../confirm-dialog.js';
import { RhfNumber, RhfSwitch } from '../form-fields.js';
import { MappedStatusBadge } from '../list-scaffold.js';
import { MetricCard, MetricGrid } from '../metric-card.js';
import { EmptyState, ErrorState, LoadingState } from '../states.js';
import { Button } from '../ui/button.js';
import { Field, FieldGroup, FieldLabel } from '../ui/field.js';
import { RadioGroup, RadioGroupItem } from '../ui/radio-group.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs.js';
import { HEALTH_STATUS_MAP } from './health-status.js';
import { MemoryFilesPanel } from './panel/memory-files-panel.js';
import { type DraftCallbacks, useSwitchGuard } from './panel/shared.js';

export { OutputStylesPanel, RulesPanel } from './panel/instructions-panels.js';

const TRIGGER_LABEL: Record<AgentMemoryAssembly['blocks'][number]['trigger'], string> = {
  'every-run': '每轮加载',
  'on-demand': '按需加载',
  skipped: '已跳过',
};

const WRITE_MODES: Array<{ value: MemoryPolicy['writeMode']; title: string; description: string }> =
  [
    {
      value: 'native_auto',
      title: '模型自动写入',
      description: '模型运行中可改记忆，改动不进版本账本。',
    },
    {
      value: 'proposal_only',
      title: '仅提案',
      description: '运行期不可写，只能通过记忆提案写入并记账。',
    },
  ];

function HealthSection({
  items,
  onOpenFiles,
}: {
  items: MemoryHealth[];
  onOpenFiles?: () => void;
}) {
  return (
    <section aria-labelledby="memory-health-title" className="flex flex-col gap-2">
      <h2 id="memory-health-title" className="text-sm font-medium text-fg">
        健康检查
      </h2>
      <ul className="divide-y border-y">
        {items.map((item) => (
          <li key={item.code} className="flex items-start gap-3 py-2.5">
            <MappedStatusBadge
              value={item.level}
              map={HEALTH_STATUS_MAP}
              className="mt-0.5 shrink-0"
            />
            <div className="min-w-0 flex-1">
              <div className="text-sm text-fg">{item.title}</div>
              <div className="mt-0.5 break-words text-xs text-muted-foreground">{item.detail}</div>
            </div>
          </li>
        ))}
      </ul>
      {items.some((i) => i.code === 'index_missing') && onOpenFiles ? (
        <div className="flex justify-end">
          <Button variant="outline" size="sm" onClick={onOpenFiles}>
            去文件视图初始化
          </Button>
        </div>
      ) : null}
    </section>
  );
}

function AssemblySection({ agentId }: { agentId: string }) {
  const assembly = useQuery(agentMemoryAssemblyQuery(agentId));
  return (
    <section aria-labelledby="memory-assembly-title" className="flex flex-col gap-2">
      <h2 id="memory-assembly-title" className="text-sm font-medium text-fg">
        装配预览
      </h2>
      {assembly.isPending ? <LoadingState rows={3} /> : null}
      {assembly.data === undefined && !assembly.isPending ? (
        <ErrorState error={assembly.error} onRetry={() => void assembly.refetch()} />
      ) : null}
      {assembly.data ? (
        <>
          {assembly.isError ? (
            <ErrorState error={assembly.error} onRetry={() => void assembly.refetch()} />
          ) : null}
          <Table>
            <TableHeader>
              <TableRow hover="none">
                <TableHead>对象</TableHead>
                <TableHead>触发方式</TableHead>
                <TableHead className="text-right">大小</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {assembly.data.blocks.map((block) => {
                const skipped = block.trigger === 'skipped';
                return (
                  <TableRow key={`${block.kind}-${block.path}`} hover="none" muted={skipped}>
                    <TableCell className="whitespace-normal">
                      <div className="break-all font-mono text-xs" title={block.path}>
                        {block.name}
                      </div>
                      {skipped && block.reason ? (
                        <div className="mt-0.5 break-words text-xs text-muted-foreground">
                          {block.reason}
                        </div>
                      ) : null}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {TRIGGER_LABEL[block.trigger]}
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums">
                      {skipped ? (
                        <span aria-hidden="true">—</span>
                      ) : block.kind === 'personal' ? (
                        `${block.chars} 字符`
                      ) : (
                        formatBytes(block.chars)
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
          <p className="text-xs tabular-nums text-muted-foreground">
            {`个人 ${assembly.data.totals.personalChars} 字符 · 索引 ${formatBytes(assembly.data.totals.indexBytes)} · 规则 ${formatBytes(assembly.data.totals.rulesBytes)} · 主题 ${formatBytes(assembly.data.totals.topicBytes)}`}
          </p>
          {assembly.data.notes.length > 0 ? (
            <ul className="flex flex-col gap-1 text-xs text-muted-foreground">
              {assembly.data.notes.map((note) => (
                <li key={note} className="break-words">
                  {note}
                </li>
              ))}
            </ul>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

function RecentChanges({
  changes,
  changesTotal,
  onOpenFiles,
}: {
  changes: AgentMemoryOverview['recentChanges'];
  changesTotal: number;
  onOpenFiles?: () => void;
}) {
  const visible = changes.slice(0, 3);
  const remaining = changesTotal - visible.length;
  return (
    <section aria-labelledby="memory-recent-title" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <h2 id="memory-recent-title" className="text-sm font-medium text-fg">
          最近变更
        </h2>
        {changesTotal > 0 ? (
          <span className="text-xs tabular-nums text-muted-foreground">共 {changesTotal} 条</span>
        ) : null}
      </div>
      {changesTotal === 0 ? (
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
            {visible.map((c) => (
              <li
                key={`${c.createdAt}-${c.name}`}
                className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2.5"
              >
                <span className="min-w-0 truncate font-mono text-xs text-fg">{c.name}</span>
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                  {formatDateTime(c.createdAt)}
                </span>
                <span
                  className="min-w-0 flex-1 truncate text-xs text-muted-foreground"
                  title={c.summary}
                >
                  {c.summary}
                </span>
              </li>
            ))}
          </ul>
          {remaining > 0 && onOpenFiles ? (
            <div className="flex justify-end">
              <Button variant="outline" size="sm" onClick={onOpenFiles}>
                其余 {remaining} 条在文件视图查看
              </Button>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

function MemoryOverview({ agentId, onOpenFiles }: { agentId: string; onOpenFiles?: () => void }) {
  const overview = useQuery(agentMemoryOverviewQuery(agentId));
  if (overview.isPending) return <LoadingState rows={4} />;
  if (overview.data === undefined)
    return <ErrorState error={overview.error} onRetry={() => void overview.refetch()} />;

  const data = overview.data;
  const indexShare = Math.round(
    Math.max(data.index.lines / data.index.maxLines, data.index.bytes / data.index.maxBytes) * 100,
  );
  return (
    <div className="flex flex-col gap-5">
      {overview.isError ? (
        <ErrorState error={overview.error} onRetry={() => void overview.refetch()} />
      ) : null}
      <div className="flex flex-col gap-2">
        <MetricGrid>
          <MetricCard
            label="主题文件数"
            value={`${data.topics.count} 个`}
            hint={`共 ${formatBytes(data.topics.bytes)}`}
            icon={FileText}
          />
          <MetricCard
            label="索引占用"
            value={`${data.index.lines} 行`}
            hint={`占上限 ${indexShare}% · 上限 ${data.index.maxLines} 行 / ${formatBytes(data.index.maxBytes)}`}
            icon={Gauge}
          />
          <MetricCard
            label="当前个人记忆"
            value={`${data.personal.chars} 字符`}
            hint={`上限 ${data.personal.maxChars} 字符`}
            icon={UserRound}
          />
        </MetricGrid>
        {data.policy.enabled ? null : (
          <p className="text-xs text-muted-foreground">
            专家主会话记忆已停用，运行期不加载也不写入；子智能体记忆不受此开关影响
          </p>
        )}
      </div>
      <HealthSection items={data.health} {...(onOpenFiles ? { onOpenFiles } : {})} />
      <AssemblySection agentId={agentId} />
      <RecentChanges
        changes={data.recentChanges}
        changesTotal={data.changesTotal}
        {...(onOpenFiles ? { onOpenFiles } : {})}
      />
    </div>
  );
}

function PolicyForm({
  agentId,
  policy,
  canWrite,
  onDirtyChange,
  onPendingChange,
}: { agentId: string; policy: MemoryPolicy; canWrite: boolean } & DraftCallbacks) {
  const save = useUpdateAgentMemoryPolicy();
  const { control, handleSubmit, reset, formState } = useZodForm(memoryPolicySchema, {
    defaultValues: policy,
  });
  const dirty = formState.isDirty;
  const pending = save.isPending;
  const disabled = pending || !canWrite;
  const policyRef = useRef(policy);
  useEffect(() => {
    if (policyRef.current === policy) return;
    policyRef.current = policy;
    if (!dirty) reset(policy);
  }, [policy, dirty, reset]);

  useEditStateNotify(dirty, pending, onDirtyChange, onPendingChange);

  const submit = handleSubmit((values) => {
    if (disabled) return;
    save.mutate(
      { agentId, policy: values },
      {
        onSuccess: (saved) => {
          reset(saved.policy);
          toastSuccess('记忆策略已保存');
        },
        onError: toastError,
      },
    );
  });

  return (
    <form className="flex flex-col gap-5" noValidate onSubmit={submit}>
      <FieldGroup className="gap-5">
        <RhfSwitch
          control={control}
          name="enabled"
          id="memory-policy-enabled"
          label="启用专家记忆"
          description="仅管主会话记忆，子智能体记忆独立。关闭后运行期不加载、不写入专家记忆，手工浏览与编辑仍然可用。"
          disabled={disabled}
          className="items-start"
        />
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
                {WRITE_MODES.map((opt) => (
                  <FieldLabel key={opt.value} variant="option">
                    <RadioGroupItem
                      value={opt.value}
                      aria-label={opt.title}
                      aria-describedby={`memory-policy-write-mode-${opt.value}-hint`}
                      className="mt-0.5"
                    />
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span className="text-sm font-medium text-fg">{opt.title}</span>
                      <span
                        id={`memory-policy-write-mode-${opt.value}-hint`}
                        className="text-xs text-muted-foreground"
                      >
                        {opt.description}
                      </span>
                    </span>
                  </FieldLabel>
                ))}
              </RadioGroup>
            )}
          />
        </Field>
        <RhfSwitch
          control={control}
          name="injectPersonalMemory"
          id="memory-policy-personal"
          label="注入个人记忆"
          description="仅私有会话生效，频道与服务主体固定不注入。"
          disabled={disabled}
          className="items-start"
        />
        <RhfSwitch
          control={control}
          name="injectRules"
          id="memory-policy-rules"
          label="加载项目规则"
          description="关闭后 .claude/rules 不渲染。"
          disabled={disabled}
          className="items-start"
        />
        <RhfNumber
          control={control}
          name="topicLimit"
          id="memory-policy-topic-limit"
          label="主题数量上限（3–48）"
          description="超出时新建主题与提案采纳会被拒绝。"
          inputMode="numeric"
          emptyValue={Number.NaN}
          disabled={disabled}
        />
      </FieldGroup>
      {canWrite ? (
        <div className="flex justify-end">
          <Button type="submit" disabled={disabled || !dirty} aria-busy={pending}>
            {pending ? '保存中…' : '保存策略'}
          </Button>
        </div>
      ) : null}
    </form>
  );
}

function MemoryPolicyPanel({
  agentId,
  canWrite = true,
  onDirtyChange,
  onPendingChange,
}: { agentId: string; canWrite?: boolean } & DraftCallbacks) {
  const overview = useQuery(agentMemoryOverviewQuery(agentId));
  if (overview.isPending) return <LoadingState rows={3} />;
  if (overview.data === undefined)
    return <ErrorState error={overview.error} onRetry={() => void overview.refetch()} />;
  return (
    <div className="flex flex-col gap-4">
      {overview.isError ? (
        <ErrorState error={overview.error} onRetry={() => void overview.refetch()} />
      ) : null}
      <PolicyForm
        agentId={agentId}
        policy={overview.data.policy}
        canWrite={canWrite}
        onDirtyChange={onDirtyChange}
        onPendingChange={onPendingChange}
      />
    </div>
  );
}

export function MemoryPanel({
  agentId,
  canWrite = true,
  view: viewProp,
  onViewChange,
  onDirtyChange,
  onPendingChange,
}: {
  agentId: string;
  canWrite?: boolean;
  view?: MemoryView | undefined;
  onViewChange?: ((next: MemoryView) => void) | undefined;
} & DraftCallbacks) {
  const [localView, setLocalView] = useState<MemoryView>('overview');
  const view = viewProp ?? localView;
  const [filesDirty, setFilesDirty] = useState(false);
  const [filesPending, setFilesPending] = useState(false);
  const [policyDirty, setPolicyDirty] = useState(false);
  const [policyPending, setPolicyPending] = useState(false);
  const dirty = filesDirty || policyDirty;
  const pending = filesPending || policyPending;

  useEditStateNotify(dirty, pending, onDirtyChange, onPendingChange);
  const viewGuard = useSwitchGuard<MemoryView>(dirty, pending, (next) => {
    setLocalView(next);
    onViewChange?.(next);
  });
  const switchView = (next: MemoryView) => {
    if (next !== view) viewGuard.request(next);
  };

  return (
    <div className="flex flex-col gap-4">
      <Tabs
        className="gap-4"
        value={view}
        onValueChange={(next) => {
          if (next === 'overview' || next === 'files' || next === 'policy') switchView(next);
        }}
      >
        <TabsList aria-label="专家记忆视图">
          {memoryViews.map((item) => (
            <TabsTrigger
              key={item.id}
              value={item.id}
              aria-disabled={pending}
              title={pending ? '正在保存，稍后可切换' : undefined}
              className={
                pending ? 'cursor-not-allowed aria-disabled:pointer-events-auto' : undefined
              }
            >
              {item.label}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="overview">
          <MemoryOverview agentId={agentId} onOpenFiles={() => switchView('files')} />
        </TabsContent>
        <TabsContent value="files">
          <MemoryFilesPanel
            agentId={agentId}
            canWrite={canWrite}
            onDirtyChange={setFilesDirty}
            onPendingChange={setFilesPending}
          />
        </TabsContent>
        <TabsContent value="policy">
          <MemoryPolicyPanel
            agentId={agentId}
            canWrite={canWrite}
            onDirtyChange={setPolicyDirty}
            onPendingChange={setPolicyPending}
          />
        </TabsContent>
      </Tabs>
      <ConfirmDialog
        open={viewGuard.pendingAction !== null}
        onClose={viewGuard.cancel}
        title="放弃未保存的修改？"
        description="当前视图还有未保存的内容，切换后会丢失。"
        confirmLabel="放弃并继续"
        confirmDisabled={pending}
        tone="default"
        onConfirm={viewGuard.confirm}
      />
    </div>
  );
}
