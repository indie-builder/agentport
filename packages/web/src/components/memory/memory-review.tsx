import {
  type MemoryReview,
  type MemoryReviewEvidenceKind,
  type MemoryReviewTarget,
  memoryReviewAfter,
  memoryReviewHasChanges,
} from '@agentport/shared';
import { useQueries, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { CircleStop, LoaderCircle, Plus, RotateCcw } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { can } from '../../lib/access.js';
import { type AgentSummary, ApiError, errorMessage } from '../../lib/api.js';
import { useFormBlocker } from '../../lib/form.js';
import { formatCost, runStatusLabel, runStatusVariant, shortId } from '../../lib/format.js';
import {
  agentsQuery,
  memoryVersionsQuery,
  meQuery,
  useApplyMemoryReview,
  useCancelMemoryReview,
  useMemoryReview,
  useMemoryReviews,
  useRejectMemoryReview,
  useRollbackMemoryChange,
} from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { CodeBlock } from '../code-block.js';
import { CrudCollection } from '../crud-collection.js';
import type { DataColumn } from '../data-table.js';
import { DetailInspector, type InspectorSectionSpec } from '../detail-inspector.js';
import { FilterSelect } from '../filter-select.js';
import { type EmptyFilterChip, ErrorState, LoadingState } from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import type { ListView } from '../view-toggle.js';
import { CreateReviewDialog } from './review-create-dialog.js';

export type MemoryReviewView = 'pending' | 'generating' | 'aborted' | 'done';

const VIEW_OPTS = [
  { value: 'all', label: '全部' },
  { value: 'pending', label: '待审核' },
  { value: 'generating', label: '生成中' },
  { value: 'aborted', label: '已中断' },
  { value: 'done', label: '已处理' },
] as const;
const VIEW_ORDER: Record<MemoryReviewView, number> = {
  pending: 0,
  generating: 1,
  aborted: 2,
  done: 3,
};
const EVIDENCE_LABEL: Record<MemoryReviewEvidenceKind, string> = {
  user_fact: '用户事实',
  confirmed_decision: '已确认决定',
  assistant_suggestion: '助手建议',
};
const CODE_CLS =
  'min-w-0 [&_code>span]:min-w-0 [&_code>span>span]:min-w-0 [&_code>span>span]:whitespace-pre-wrap [&_code>span>span]:break-words [&_code>span>span]:[overflow-wrap:anywhere]';

const hasChanges = (r: MemoryReview) =>
  r.proposal !== null && memoryReviewHasChanges(r.target, r.before, r.proposal);
const isActive = (r: MemoryReview) => r.status === 'queued' || r.status === 'running';
const viewOf = (r: MemoryReview): MemoryReviewView =>
  isActive(r)
    ? 'generating'
    : r.status !== 'succeeded'
      ? 'aborted'
      : r.decision === 'pending' && hasChanges(r)
        ? 'pending'
        : 'done';

function targetInfo(t: MemoryReviewTarget, agents: AgentSummary[] | undefined) {
  if (t.kind === 'personal') return { label: '个人记忆', detail: null, shared: false };
  const name = agents?.find((a) => a.id === t.agentId)?.name ?? t.agentId;
  return t.kind === 'agent_memory'
    ? { label: '专家记忆', detail: `${name} / ${t.name}`, shared: true }
    : { label: '专家规则', detail: `${name} / ${t.slug}`, shared: true };
}

function decisionInfo(
  r: MemoryReview,
  rb: boolean,
): { label: string; tone: 'default' | 'success' | 'warn' | 'outline' } | null {
  if (r.status !== 'succeeded') return null;
  if (r.decision === 'pending')
    return hasChanges(r)
      ? { label: '待采用', tone: 'warn' }
      : { label: '无需变更', tone: 'default' };
  if (r.decision === 'rejected') return { label: '已拒绝', tone: 'default' };
  return rb ? { label: '已回滚', tone: 'outline' } : { label: '已采用', tone: 'success' };
}

const Code = ({ code }: { code: string }) => (
  <CodeBlock code={code} maxHeight="none" copyable={false} className={CODE_CLS} />
);
const Diff = (p: { lt: string; lc: string; rt: string; rn: ReactNode }) => (
  <div className="grid grid-cols-1 gap-4 @min-[680px]:grid-cols-2">
    <div className="flex min-w-0 flex-col gap-1.5">
      <h3 className="text-xs font-medium text-muted-foreground">{p.lt}</h3>
      <Code code={p.lc} />
    </div>
    <div className="flex min-w-0 flex-col gap-1.5">
      <h3 className="text-xs font-medium text-muted-foreground">{p.rt}</h3>
      {p.rn}
    </div>
  </div>
);

function targetLink(r: MemoryReview) {
  const label = `${r.decision === 'rejected' ? '查看当前' : '查看'}${r.target.kind === 'personal' ? '个人记忆' : r.target.kind === 'agent_memory' ? '专家记忆' : '专家规则'}`;
  return r.target.kind === 'personal' ? (
    <Link to="/personal/memory" className="text-link underline underline-offset-4">
      {label}
    </Link>
  ) : (
    <Link
      to="/agents/$agentId"
      params={{ agentId: r.target.agentId }}
      search={{ tab: r.target.kind === 'agent_memory' ? 'memory' : 'rules' }}
      className="text-link underline underline-offset-4"
    >
      {label}
    </Link>
  );
}

function buildSections(
  r: MemoryReview,
  canReadConvs: boolean,
  busy: boolean,
): InspectorSectionSpec[] {
  const active = isActive(r);
  const ok = r.status === 'succeeded';
  const after = r.proposal
    ? memoryReviewAfter(r.target, r.before, r.proposal.proposedContent)
    : r.before;
  const secs: InspectorSectionSpec[] = [];
  if (ok && !hasChanges(r)) {
    if (r.before.content?.trim())
      secs.push({ title: '当前内容', content: <Code code={r.before.content} /> });
  } else {
    secs.push({
      title: '内容对比',
      content: (
        <Diff
          lt={r.decision === 'applied' ? '采用前内容' : '修改前内容'}
          lc={r.before.content ?? ''}
          rt="提案内容"
          rn={
            r.proposal?.proposedContent != null ? (
              <Code code={r.proposal.proposedContent} />
            ) : (
              <p className="text-sm text-muted-foreground">
                {ok ? '未形成改进候选' : active ? '审核进行中…' : '没有提案内容'}
              </p>
            )
          }
        />
      ),
    });
  }
  if (r.before.index && after.index && after.index.content !== r.before.index.content) {
    secs.push({
      title: '索引对比',
      content: (
        <Diff
          lt="索引修改前内容"
          lc={r.before.index.content ?? ''}
          rt="索引提案内容"
          rn={<Code code={after.index.content ?? ''} />}
        />
      ),
    });
  }
  if (r.proposal) {
    secs.push({
      title: '理由',
      content: (
        <p className="whitespace-pre-wrap text-sm leading-relaxed text-fg">{r.proposal.summary}</p>
      ),
    });
  }
  if (r.proposal?.evidence.length) {
    secs.push({
      title: '证据',
      content: (
        <ul className="flex flex-col gap-2">
          {r.proposal.evidence.map((e) => (
            <li key={`${e.messageId}:${e.kind}:${e.quote}`} className="border-l border-line pl-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded-tag bg-sunken px-1.5 py-0.5 text-xs text-muted-foreground">
                  {EVIDENCE_LABEL[e.kind]}
                </span>
                <span className="font-mono text-xs text-muted-foreground">{e.messageId}</span>
              </div>
              <p className="whitespace-pre-wrap text-sm text-fg">{e.quote}</p>
            </li>
          ))}
        </ul>
      ),
    });
  }
  if (r.sources.length) {
    secs.push({
      title: '来源',
      content: (
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm text-muted-foreground">
          {r.sources.map((s) =>
            canReadConvs ? (
              <Link
                key={s.conversationId}
                to="/chat"
                search={{ conversation: s.conversationId }}
                aria-disabled={busy || undefined}
                onClick={(e) => busy && e.preventDefault()}
                className={
                  busy
                    ? 'cursor-not-allowed text-muted-foreground underline underline-offset-4'
                    : 'text-link underline underline-offset-4'
                }
              >
                {s.title || s.conversationId}（{s.messageCount} 条消息）
              </Link>
            ) : (
              <span key={s.conversationId}>
                {s.title || s.conversationId}（{s.messageCount} 条消息）
              </span>
            ),
          )}
        </div>
      ),
    });
  }
  return secs;
}

export function MemoryReviews(p: {
  title?: string;
  agentId: string | null;
  onAgentChange: (next: string | null) => void;
  canReview?: boolean;
  canWrite?: boolean;
  canReadConversations?: boolean;
  canReadAgents?: boolean;
  runId: string | null;
  onRunChange: (next: string | null) => void;
  createRequested: boolean;
  onCreateRequestedChange: (next: boolean) => void;
  stage: MemoryReviewView | null;
  onStageChange: (next: MemoryReviewView | null) => void;
  view: ListView;
  onViewChange: (next: ListView) => void;
}) {
  const [canReview, canWrite, canReadConvs, canReadAgents] = [
    p.canReview ?? true,
    p.canWrite ?? true,
    p.canReadConversations ?? true,
    p.canReadAgents ?? true,
  ];
  const me = useQuery(meQuery);
  const agents = useQuery({ ...agentsQuery, enabled: canReadAgents });
  const reviews = useMemoryReviews(p.agentId);
  const [apply, reject, cancel, rollback] = [
    useApplyMemoryReview(),
    useRejectMemoryReview(),
    useCancelMemoryReview(),
    useRollbackMemoryChange(),
  ];
  const [canUseAgents, canReadMem, canWriteMem, canReadRules, canWriteRules] = [
    can(me.data, 'agents.use'),
    can(me.data, 'agents.memory.read'),
    can(me.data, 'agents.memory.write'),
    can(me.data, 'agents.rules.read'),
    can(me.data, 'agents.rules.write'),
  ];
  const canReadT = (t: MemoryReviewTarget) =>
    t.kind === 'personal' || (t.kind === 'agent_memory' ? canReadMem : canReadRules);
  const canWriteT = (t: MemoryReviewTarget) =>
    t.kind === 'personal' || (t.kind === 'agent_memory' ? canWriteMem : canWriteRules);

  const seedRef = useRef<MemoryReview | null>(null);
  const createTrigger = useRef<HTMLButtonElement>(null);
  const detailTrigger = useRef<HTMLElement | null>(null);
  const [errors, setErrors] = useState<Record<string, string | null>>({});
  const busy = apply.isPending || reject.isPending || cancel.isPending || rollback.isPending;

  const blocker = useFormBlocker(false, busy);
  const blockerRef = useRef(blocker);
  blockerRef.current = blocker;
  useEffect(() => {
    if (!busy && blocker.status === 'blocked') blocker.reset?.();
  }, [busy, blocker.status, blocker.reset]);
  useEffect(() => () => blockerRef.current.reset?.(), []);

  const items = reviews.data?.pages.flatMap((pg) => pg.items) ?? [];
  const listed = items.find((i) => i.runId === p.runId) ?? null;
  const fetched = useMemoryReview(p.runId !== null && !listed ? p.runId : null);
  const detail = listed ?? (fetched.data?.runId === p.runId ? fetched.data : null);
  const visible = items
    .filter((i) => p.stage === null || viewOf(i) === p.stage)
    .toSorted((a, b) => VIEW_ORDER[viewOf(a)] - VIEW_ORDER[viewOf(b)]);

  const appliedTargets = [
    ...new Map(
      [...items, ...(detail ? [detail] : [])]
        .filter((i) => i.decision === 'applied' && i.appliedChangeId)
        .map((i) => [JSON.stringify(i.target), i.target]),
    ).values(),
  ];
  const reversed = new Set(
    useQueries({ queries: appliedTargets.map((t) => memoryVersionsQuery(t, canReadT(t))) }).flatMap(
      (q) => (q.data?.items ?? []).flatMap((c) => (c.reversesChangeId ? [c.reversesChangeId] : [])),
    ),
  );
  const isRb = (r: MemoryReview) => r.appliedChangeId !== null && reversed.has(r.appliedChangeId);
  const openCreate = (seed: MemoryReview | null = null) => {
    seedRef.current = seed;
    p.onCreateRequestedChange(true);
  };
  const runAct = (id: string, fn: () => Promise<unknown>, ok?: string, stale?: boolean) => {
    setErrors((prev) => ({ ...prev, [id]: null }));
    void fn().then(
      () => ok && toastSuccess(ok),
      (e) =>
        setErrors((prev) => ({
          ...prev,
          [id]:
            stale && e instanceof ApiError && e.code === 'CONFLICT_STALE'
              ? '目标已被修改，请重新生成。'
              : errorMessage(e),
        })),
    );
  };

  const canCreate = canReview && canReadConvs && canReadAgents && canUseAgents;
  const agentOpts = [
    { value: '', label: '全部专家' },
    ...(agents.data?.items ?? []).map((a) => ({ value: a.id, label: a.name })),
  ];
  const clearFilters = () => {
    p.onAgentChange(null);
    p.onStageChange(null);
  };
  const filterChips: EmptyFilterChip[] = [
    ...(p.agentId
      ? [
          {
            key: 'agent',
            label: '专家',
            value: agents.data?.items.find((a) => a.id === p.agentId)?.name ?? p.agentId,
            onRemove: () => p.onAgentChange(null),
          },
        ]
      : []),
    ...(p.stage
      ? [
          {
            key: 'stage',
            label: '状态',
            value: VIEW_OPTS.find((o) => o.value === p.stage)?.label ?? p.stage,
            onRemove: () => p.onStageChange(null),
          },
        ]
      : []),
  ];

  const viewBtn = (r: MemoryReview) => {
    const t = targetInfo(r.target, agents.data?.items);
    const sum =
      r.proposal?.summary ??
      r.sources
        .map((s) => s.title)
        .filter(Boolean)
        .join('、');
    return (
      <Button
        variant="outline"
        size="sm"
        aria-label={`查看${t.detail ? `${t.label}（${t.detail}）` : t.label}提案：${sum || '提案'}（${shortId(r.runId)}）`}
        onClick={(e) => {
          detailTrigger.current = e.currentTarget;
          p.onRunChange(r.runId);
        }}
      >
        查看
      </Button>
    );
  };

  const columns: DataColumn<MemoryReview>[] = [
    {
      id: 'target',
      header: '目标',
      cell: (r) => {
        const t = targetInfo(r.target, agents.data?.items);
        return (
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="truncate font-medium text-fg">{t.detail ?? t.label}</span>
            {r.proposal && (
              <span className="line-clamp-1 text-xs text-muted-foreground">
                {r.proposal.summary}
              </span>
            )}
          </div>
        );
      },
    },
    {
      id: 'decision',
      header: '处理状态',
      cell: (r) => {
        const s = decisionInfo(r, isRb(r));
        return s ? <StatusBadge tone={s.tone}>{s.label}</StatusBadge> : '—';
      },
    },
    {
      id: 'status',
      header: '运行状态',
      cell: (r) => (
        <StatusBadge tone={runStatusVariant[r.status]}>{runStatusLabel[r.status]}</StatusBadge>
      ),
    },
    {
      id: 'cost',
      header: '成本',
      numeric: true,
      cell: (r) => (r.costUsd ? formatCost(r.costUsd) : '—'),
    },
    { id: 'action', header: '', cell: viewBtn },
  ];

  const renderFooter = (r: MemoryReview) => {
    const active = isActive(r);
    const rb = isRb(r);
    const canAct = canReadT(r.target) && canWriteT(r.target);
    const t = targetInfo(r.target, agents.data?.items);
    const tLabel = t.detail ? `${t.label}（${t.detail}）` : t.label;
    const pendingOk = r.status === 'succeeded' && r.decision === 'pending' && hasChanges(r);
    const acts: Array<{
      show: boolean;
      key: string;
      label: string;
      pending?: boolean;
      primary?: boolean;
      confirm?: string;
      icon?: ReactNode;
      onClick: () => void;
    }> = [
      {
        show: active && canReview,
        key: 'cancel',
        label: cancel.isPending ? '取消中…' : '取消生成',
        pending: cancel.isPending,
        icon: cancel.isPending ? (
          <LoaderCircle className="animate-spin" />
        ) : (
          <CircleStop data-icon="inline-start" aria-hidden="true" />
        ),
        onClick: () => runAct(r.runId, () => cancel.mutateAsync(r.runId)),
      },
      {
        show:
          r.decision === 'applied' &&
          Boolean(r.appliedChangeId) &&
          !rb &&
          canWrite &&
          canWriteT(r.target),
        key: 'rb',
        label: rollback.isPending ? '回滚中…' : '回滚',
        pending: rollback.isPending,
        confirm: `回滚已采用的${tLabel}变更，恢复为修改前内容`,
        icon: <RotateCcw data-icon="inline-start" aria-hidden="true" />,
        onClick: () =>
          r.appliedChangeId &&
          runAct(r.runId, () => rollback.mutateAsync(r.appliedChangeId ?? ''), '已回滚这次变更'),
      },
      {
        show: !active && r.decision !== 'applied' && canReview && canUseAgents && canAct,
        key: 'regen',
        label: '重新生成',
        onClick: () => {
          p.onRunChange(null);
          openCreate(r);
        },
      },
      {
        show: pendingOk && canReview && canAct,
        key: 'reject',
        label: reject.isPending ? '处理中…' : '不采用',
        pending: reject.isPending,
        confirm: `拒绝这条${tLabel}记忆提案，目标内容不会更改`,
        onClick: () => runAct(r.runId, () => reject.mutateAsync(r.runId), '已拒绝提案'),
      },
      {
        show: pendingOk && canWrite && canAct,
        key: 'apply',
        label: apply.isPending ? '采用中…' : '采用',
        pending: apply.isPending,
        primary: true,
        onClick: () => runAct(r.runId, () => apply.mutateAsync(r.runId), '已采用提案', true),
      },
      { show: !active, key: 'close', label: '关闭详情', onClick: () => p.onRunChange(null) },
    ];
    return (
      <div className="flex flex-wrap items-center justify-end gap-2">
        {acts
          .filter((a) => a.show)
          .map((a) => (
            <Button
              key={a.key}
              variant={a.primary ? 'default' : 'outline'}
              disabled={busy}
              aria-busy={a.pending}
              data-agent-confirm={a.confirm}
              onClick={a.onClick}
            >
              {a.icon}
              {a.label}
            </Button>
          ))}
      </div>
    );
  };

  return (
    <CrudCollection
      title={p.title ?? '记忆提案'}
      rows={visible}
      rowKey={(r) => r.runId}
      columns={columns}
      view={p.view}
      onViewChange={p.onViewChange}
      status={reviews.isPending ? 'pending' : reviews.isError ? 'error' : 'success'}
      error={reviews.error}
      onRetry={() => void reviews.refetch()}
      count={visible.length}
      countLabel="条"
      beforeContent={
        agents.isError ? (
          <ErrorState error={agents.error} onRetry={() => void agents.refetch()} />
        ) : null
      }
      activeFilterCount={(canReadAgents && p.agentId ? 1 : 0) + (p.stage ? 1 : 0)}
      filterChips={filterChips}
      onClearFilters={clearFilters}
      headerActions={
        canReview ? (
          <Button
            ref={createTrigger}
            onClick={() => openCreate()}
            disabled={agents.isPending || agents.isError || !canCreate}
            title={
              !canReadConvs
                ? '需要会话读取权限才能选择来源'
                : !canReadAgents
                  ? '需要专家目录读取权限才能选择专家'
                  : !canUseAgents
                    ? '需要专家使用权限才能生成提案'
                    : undefined
            }
          >
            <Plus data-icon="inline-start" aria-hidden="true" />
            生成记忆提案
          </Button>
        ) : undefined
      }
      menuFilters={
        <>
          {canReadAgents && (
            <FilterSelect
              value={p.agentId ?? ''}
              onValueChange={(n) => p.onAgentChange(n || null)}
              options={agentOpts}
              label="按专家筛选记忆提案"
              className="w-full"
            />
          )}
          <FilterSelect
            value={p.stage ?? 'all'}
            onValueChange={(n) => p.onStageChange(n === 'all' ? null : (n as MemoryReviewView))}
            options={VIEW_OPTS}
            label="按处理状态筛选"
            className="w-full"
          />
        </>
      }
      card={{
        title: (r) => {
          const t = targetInfo(r.target, agents.data?.items);
          return t.detail ?? t.label;
        },
        subtitle: (r) => {
          const t = targetInfo(r.target, agents.data?.items);
          return t.detail ? t.label : undefined;
        },
        badge: (r) => {
          const s = decisionInfo(r, isRb(r));
          return s ? <StatusBadge tone={s.tone}>{s.label}</StatusBadge> : null;
        },
        rows: (r) => [
          ...(r.proposal
            ? [
                {
                  label: '摘要',
                  value: <span className="line-clamp-2 text-left">{r.proposal.summary}</span>,
                },
              ]
            : []),
          {
            label: '运行状态',
            value: (
              <StatusBadge tone={runStatusVariant[r.status]}>
                {runStatusLabel[r.status]}
              </StatusBadge>
            ),
          },
          ...(r.costUsd ? [{ label: '成本', value: formatCost(r.costUsd), mono: true }] : []),
        ],
        footer: (r) => <div className="flex w-full justify-end">{viewBtn(r)}</div>,
      }}
      empty={{
        variant: 'stage',
        scale: 'page',
        specimen: 'memory',
        title: '从历史对话中提炼记忆',
        description: '自动梳理近期对话里的关键信息，生成可审阅、可采纳的记忆提案。',
        action: canCreate ? (
          <Button onClick={() => openCreate()} disabled={agents.isPending || agents.isError}>
            <Plus data-icon="inline-start" aria-hidden="true" />
            生成记忆提案
          </Button>
        ) : undefined,
      }}
      filteredEmpty={{
        variant: 'filter',
        scale: 'section',
        title: '当前筛选下没有记忆提案',
        description: '仅筛选当前已加载的记录。',
        action: (
          <Button variant="outline" size="sm" onClick={clearFilters}>
            查看全部
          </Button>
        ),
      }}
      cursorFooter={{ query: reviews }}
      extra={
        <>
          {canCreate && p.createRequested && agents.data && (
            <CreateReviewDialog
              agents={agents.data.items}
              defaultAgentId={p.agentId}
              seed={seedRef.current}
              canUseAgents={canUseAgents}
              canUseMem={canReadMem && canWriteMem}
              canUseRule={canReadRules && canWriteRules}
              canReadMem={canReadMem}
              canReadRule={canReadRules}
              onClose={() => {
                seedRef.current = null;
                p.onCreateRequestedChange(false);
              }}
              finalFocus={() => createTrigger.current}
            />
          )}
          <DetailInspector
            item={p.runId !== null ? { runId: p.runId, r: detail } : null}
            onClose={() => !busy && p.onRunChange(null)}
            triggerRef={detailTrigger}
            closeDisabled={busy}
            size="lg"
            className="@container data-[side=right]:sm:max-w-3xl"
            title="记忆提案"
            eyebrow={({ r }) =>
              r && (
                <>
                  <StatusBadge tone={runStatusVariant[r.status]}>
                    {runStatusLabel[r.status]}
                  </StatusBadge>
                  {r.status === 'succeeded' && !hasChanges(r) && (
                    <StatusBadge tone="default">无需变更</StatusBadge>
                  )}
                </>
              )
            }
            description={({ r }) => {
              if (!r) return undefined;
              const t = targetInfo(r.target, agents.data?.items);
              return (
                <span className="flex flex-wrap items-center gap-x-2">
                  {t.label}
                  {t.detail ? ` · ${t.detail}` : ''}
                  {t.shared ? '（专家共享目标）' : ''}
                  {r.costUsd ? <span className="font-mono">{formatCost(r.costUsd)}</span> : null}
                </span>
              );
            }}
            sections={({ r }) => (r ? buildSections(r, canReadConvs, busy) : [])}
            footer={({ r }) => (r ? renderFooter(r) : null)}
          >
            {({ r }) => {
              if (!r) {
                return fetched.isError ? (
                  <ErrorState
                    error={fetched.error}
                    onRetry={() => void fetched.refetch()}
                    title="没有找到这条提案"
                  />
                ) : (
                  <LoadingState rows={3} />
                );
              }
              const rb = isRb(r);
              const canAct = canReadT(r.target) && canWriteT(r.target);
              return (
                <div className="flex flex-col gap-3">
                  {!isActive(r) && r.status !== 'succeeded' && (
                    <div role="alert" className="text-sm text-danger">
                      {r.error ?? `${runStatusLabel[r.status]}，请重新生成提案。`}
                    </div>
                  )}
                  {r.decision === 'applied' && (
                    <div className="flex flex-wrap items-center gap-2 text-sm text-fg">
                      <span>{rb ? '已回滚这次变更。' : '提案已采用。'}</span>
                      {!rb && targetLink(r)}
                      {r.appliedChangeId && !rb && (
                        <span className="font-mono text-xs text-muted-foreground">
                          {r.appliedChangeId}
                        </span>
                      )}
                    </div>
                  )}
                  {r.decision === 'rejected' && (
                    <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                      <span>提案已拒绝，目标内容未更改。</span>
                      {targetLink(r)}
                    </div>
                  )}
                  {r.status === 'succeeded' &&
                    r.decision === 'pending' &&
                    hasChanges(r) &&
                    (!canWrite || !canAct) && (
                      <p className="text-sm text-muted-foreground">
                        你没有写入该目标的权限，当前提案只读。
                      </p>
                    )}
                  {errors[r.runId] && (
                    <div role="alert" className="text-sm text-danger">
                      {errors[r.runId]}
                    </div>
                  )}
                </div>
              );
            }}
          </DetailInspector>
        </>
      }
    />
  );
}
