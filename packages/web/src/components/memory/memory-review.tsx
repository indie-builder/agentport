import {
  type MemoryReview,
  memoryReviewAfter,
  type MemoryReviewEvidenceKind,
  memoryReviewHasChanges,
  type MemoryReviewTarget,
} from '@agentport/shared';
import { useQueries, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { CircleStop, LoaderCircle, Plus, RotateCcw } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';

import { can } from '../../lib/access.js';
import { type AgentSummary, ApiError, errorMessage } from '../../lib/api.js';
import { useTriggerFocus } from '../../lib/dialog-guard.js';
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
import { col, CrudCollection, mkChip } from '../crud-collection.js';
import { DetailInspector, type InspectorSectionSpec } from '../detail-inspector.js';
import { FilterSelect } from '../filter-select.js';
import { ErrorState, LoadingState } from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { CreateReviewDialog } from './review-create-dialog.js';

type MemoryReviewView = 'pending' | 'generating' | 'aborted' | 'done';

const VIEW_OPTS = [
  { value: 'all', label: '全部' },
  { value: 'pending', label: '待审核' },
  { value: 'generating', label: '生成中' },
  { value: 'aborted', label: '已中断' },
  { value: 'done', label: '已处理' },
] as const;
const VIEW_ORDER: Record<MemoryReviewView, number> = { pending: 0, generating: 1, aborted: 2, done: 3 };
const EVIDENCE_LABEL: Record<MemoryReviewEvidenceKind, string> = {
  user_fact: '用户事实',
  confirmed_decision: '已确认决定',
  assistant_suggestion: '助手建议',
};
const CODE_CLS =
  'min-w-0 [&_code>span]:min-w-0 [&_code>span>span]:min-w-0 [&_code>span>span]:whitespace-pre-wrap [&_code>span>span]:break-words [&_code>span>span]:[overflow-wrap:anywhere]';

const hasChanges = (r: MemoryReview) => r.proposal !== null && memoryReviewHasChanges(r.target, r.before, r.proposal);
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

function decisionBadge(r: MemoryReview, rb: boolean) {
  if (r.status !== 'succeeded') return null;
  const [label, tone]: [string, 'default' | 'success' | 'warn' | 'outline'] =
    r.decision === 'pending'
      ? hasChanges(r)
        ? ['待采用', 'warn']
        : ['无需变更', 'default']
      : r.decision === 'rejected'
        ? ['已拒绝', 'default']
        : rb
          ? ['已回滚', 'outline']
          : ['已采用', 'success'];
  return <StatusBadge tone={tone}>{label}</StatusBadge>;
}

const Code = ({ code }: { code: string }) => (
  <CodeBlock code={code} maxHeight="none" copyable={false} className={CODE_CLS} />
);
const Diff = ({ lt, lc, rt, rn }: { lt: string; lc: string; rt: string; rn: ReactNode }) => (
  <div className="grid grid-cols-1 gap-4 @min-[680px]:grid-cols-2">
    {(
      [
        [lt, <Code key="l" code={lc} />],
        [rt, rn],
      ] as const
    ).map(([t, node]) => (
      <div key={t} className="flex min-w-0 flex-col gap-1.5">
        <h3 className="text-xs font-medium text-muted-foreground">{t}</h3>
        {node}
      </div>
    ))}
  </div>
);

function targetLink(r: MemoryReview) {
  const label = `${r.decision === 'rejected' ? '查看当前' : '查看'}${r.target.kind === 'personal' ? '个人记忆' : r.target.kind === 'agent_memory' ? '专家记忆' : '专家规则'}`;
  const cls = 'text-link underline underline-offset-4';
  return r.target.kind === 'personal' ? (
    <Link to="/personal/memory" className={cls}>
      {label}
    </Link>
  ) : (
    <Link
      to="/agents/$agentId"
      params={{ agentId: r.target.agentId }}
      search={{ tab: r.target.kind === 'agent_memory' ? 'memory' : 'rules' }}
      className={cls}
    >
      {label}
    </Link>
  );
}

function buildSections(r: MemoryReview, canReadConvs: boolean, busy: boolean): InspectorSectionSpec[] {
  const ok = r.status === 'succeeded';
  const after = r.proposal ? memoryReviewAfter(r.target, r.before, r.proposal.proposedContent) : r.before;
  const secs: InspectorSectionSpec[] = [];
  if (ok && !hasChanges(r)) {
    if (r.before.content?.trim()) secs.push({ title: '当前内容', content: <Code code={r.before.content} /> });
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
                {ok ? '未形成改进候选' : isActive(r) ? '审核进行中…' : '没有提案内容'}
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
  if (r.proposal)
    secs.push({
      title: '理由',
      content: <p className="whitespace-pre-wrap text-sm leading-relaxed text-fg">{r.proposal.summary}</p>,
    });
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
          {r.sources.map((s) => {
            const text = `${s.title || s.conversationId}（${s.messageCount} 条消息）`;
            return canReadConvs ? (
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
                {text}
              </Link>
            ) : (
              <span key={s.conversationId}>{text}</span>
            );
          })}
        </div>
      ),
    });
  }
  return secs;
}

export function MemoryReviews() {
  const me = useQuery(meQuery);
  const s = useSearch({ from: '/_shell/personal/reviews' });
  const nav = useNavigate({ from: '/personal/reviews' });
  const go = (patch: Record<string, unknown>) =>
    void nav({ to: '/personal/reviews', search: (c) => ({ ...c, ...patch }) });
  const [agentId, runId, stage, view, createRequested] = [
    s.agent ?? null,
    s.run ?? null,
    (s.stage ?? null) as MemoryReviewView | null,
    s.view ?? 'cards',
    s.create === true,
  ];
  const [canReview, canWrite, canReadConvs, canReadAgents, useAgents, readMem, writeMem, readRule, writeRule] = [
    can(me.data, 'personal_memory.review'),
    can(me.data, 'personal_memory.write'),
    can(me.data, 'conversations.read'),
    can(me.data, 'agents.read'),
    can(me.data, 'agents.use'),
    can(me.data, 'agents.memory.read'),
    can(me.data, 'agents.memory.write'),
    can(me.data, 'agents.rules.read'),
    can(me.data, 'agents.rules.write'),
  ];
  const agents = useQuery({ ...agentsQuery, enabled: canReadAgents });
  const reviews = useMemoryReviews(agentId);
  const [apply, reject, cancel, rollback] = [
    useApplyMemoryReview(),
    useRejectMemoryReview(),
    useCancelMemoryReview(),
    useRollbackMemoryChange(),
  ];
  const canReadT = (t: MemoryReviewTarget) => t.kind === 'personal' || (t.kind === 'agent_memory' ? readMem : readRule);
  const canWriteT = (t: MemoryReviewTarget) =>
    t.kind === 'personal' || (t.kind === 'agent_memory' ? writeMem : writeRule);

  const seedRef = useRef<MemoryReview | null>(null);
  const createFocus = useTriggerFocus();
  const detailFocus = useTriggerFocus();
  const [errors, setErrors] = useState<Record<string, string | null>>({});
  const busy = apply.isPending || reject.isPending || cancel.isPending || rollback.isPending;

  const blocker = useFormBlocker(false, busy);
  const blockerRef = useRef(blocker);
  blockerRef.current = blocker;
  const { status: blockerStatus, reset: blockerReset } = blocker;
  useEffect(() => {
    if (!busy && blockerStatus === 'blocked') blockerReset?.();
  }, [busy, blockerStatus, blockerReset]);
  useEffect(() => () => blockerRef.current.reset?.(), []);

  const items = reviews.data?.pages.flatMap((pg) => pg.items) ?? [];
  const listed = items.find((i) => i.runId === runId) ?? null;
  const fetched = useMemoryReview(runId !== null && !listed ? runId : null);
  const detail = listed ?? (fetched.data?.runId === runId ? fetched.data : null);
  const visible = items
    .filter((i) => stage === null || viewOf(i) === stage)
    .toSorted((a, b) => VIEW_ORDER[viewOf(a)] - VIEW_ORDER[viewOf(b)]);

  const appliedTargets = [
    ...new Map(
      [...items, ...(detail ? [detail] : [])]
        .filter((i) => i.decision === 'applied' && i.appliedChangeId)
        .map((i) => [JSON.stringify(i.target), i.target]),
    ).values(),
  ];
  const reversed = new Set(
    useQueries({ queries: appliedTargets.map((t) => memoryVersionsQuery(t, canReadT(t))) }).flatMap((q) =>
      (q.data?.items ?? []).flatMap((c) => (c.reversesChangeId ? [c.reversesChangeId] : [])),
    ),
  );
  const isRb = (r: MemoryReview) => r.appliedChangeId !== null && reversed.has(r.appliedChangeId);
  const openCreate = (seed: MemoryReview | null = null) => {
    seedRef.current = seed;
    go({ create: true });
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

  const canCreate = canReview && canReadConvs && canReadAgents && useAgents;
  const agentList = agents.data?.items;
  const tInfo = (r: MemoryReview) => targetInfo(r.target, agentList);
  const clearFilters = () => go({ agent: undefined, stage: undefined });
  const filterChips = [
    ...mkChip('agent', '专家', agentId ? (agentList?.find((a) => a.id === agentId)?.name ?? agentId) : false, () =>
      go({ agent: undefined }),
    ),
    ...mkChip('stage', '状态', stage ? (VIEW_OPTS.find((o) => o.value === stage)?.label ?? stage) : false, () =>
      go({ stage: undefined }),
    ),
  ];

  const viewBtn = (r: MemoryReview) => {
    const t = tInfo(r);
    const sum =
      r.proposal?.summary ??
      r.sources
        .map((x) => x.title)
        .filter(Boolean)
        .join('、');
    return (
      <Button
        variant="outline"
        size="sm"
        aria-label={`查看${t.detail ? `${t.label}（${t.detail}）` : t.label}提案：${sum || '提案'}（${shortId(r.runId)}）`}
        onClick={(e) => {
          detailFocus.track(e);
          go({ run: r.runId });
        }}
      >
        查看
      </Button>
    );
  };

  const columns = [
    col<MemoryReview>('target', '目标', (r) => (
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="truncate font-medium text-fg">{tInfo(r).detail ?? tInfo(r).label}</span>
        {r.proposal && <span className="line-clamp-1 text-xs text-muted-foreground">{r.proposal.summary}</span>}
      </div>
    )),
    col<MemoryReview>('decision', '处理状态', (r) => decisionBadge(r, isRb(r)) ?? '—'),
    col<MemoryReview>('status', '运行状态', (r) => (
      <StatusBadge tone={runStatusVariant[r.status]}>{runStatusLabel[r.status]}</StatusBadge>
    )),
    col<MemoryReview>('cost', '成本', (r) => (r.costUsd ? formatCost(r.costUsd) : '—'), { numeric: true }),
    col<MemoryReview>('action', '', viewBtn),
  ];

  const renderFooter = (r: MemoryReview) => {
    const active = isActive(r);
    const rb = isRb(r);
    const canAct = canReadT(r.target) && canWriteT(r.target);
    const t = tInfo(r);
    const tLabel = t.detail ? `${t.label}（${t.detail}）` : t.label;
    const pendingOk = r.status === 'succeeded' && r.decision === 'pending' && hasChanges(r);
    const btn = (
      show: boolean,
      key: string,
      label: string,
      onClick: () => void,
      o?: { pending?: boolean; primary?: boolean; confirm?: string; icon?: ReactNode },
    ) =>
      show && (
        <Button
          key={key}
          variant={o?.primary ? 'default' : 'outline'}
          disabled={busy}
          aria-busy={o?.pending}
          data-agent-confirm={o?.confirm}
          onClick={onClick}
        >
          {o?.icon}
          {label}
        </Button>
      );
    return (
      <div className="flex flex-wrap items-center justify-end gap-2">
        {btn(
          active && canReview,
          'cancel',
          cancel.isPending ? '取消中…' : '取消生成',
          () => runAct(r.runId, () => cancel.mutateAsync(r.runId)),
          {
            pending: cancel.isPending,
            icon: cancel.isPending ? (
              <LoaderCircle className="animate-spin" />
            ) : (
              <CircleStop data-icon="inline-start" aria-hidden="true" />
            ),
          },
        )}
        {btn(
          r.decision === 'applied' && Boolean(r.appliedChangeId) && !rb && canWrite && canWriteT(r.target),
          'rb',
          rollback.isPending ? '回滚中…' : '回滚',
          () =>
            r.appliedChangeId && runAct(r.runId, () => rollback.mutateAsync(r.appliedChangeId ?? ''), '已回滚这次变更'),
          {
            pending: rollback.isPending,
            confirm: `回滚已采用的${tLabel}变更，恢复为修改前内容`,
            icon: <RotateCcw data-icon="inline-start" aria-hidden="true" />,
          },
        )}
        {btn(!active && r.decision !== 'applied' && canReview && useAgents && canAct, 'regen', '重新生成', () => {
          go({ run: undefined });
          openCreate(r);
        })}
        {btn(
          pendingOk && canReview && canAct,
          'reject',
          reject.isPending ? '处理中…' : '不采用',
          () => runAct(r.runId, () => reject.mutateAsync(r.runId), '已拒绝提案'),
          {
            pending: reject.isPending,
            confirm: `拒绝这条${tLabel}记忆提案，目标内容不会更改`,
          },
        )}
        {btn(
          pendingOk && canWrite && canAct,
          'apply',
          apply.isPending ? '采用中…' : '采用',
          () => runAct(r.runId, () => apply.mutateAsync(r.runId), '已采用提案', true),
          {
            pending: apply.isPending,
            primary: true,
          },
        )}
        {btn(!active, 'close', '关闭详情', () => go({ run: undefined }))}
      </div>
    );
  };

  return (
    <CrudCollection
      title="记忆提案"
      rows={visible}
      rowKey={(r) => r.runId}
      columns={columns}
      view={view}
      onViewChange={(v) => go({ view: v })}
      status={reviews.isPending ? 'pending' : reviews.isError ? 'error' : 'success'}
      error={reviews.error}
      onRetry={() => void reviews.refetch()}
      count={visible.length}
      countLabel="条"
      beforeContent={agents.isError ? <ErrorState error={agents.error} onRetry={() => void agents.refetch()} /> : null}
      activeFilterCount={(canReadAgents && agentId ? 1 : 0) + (stage ? 1 : 0)}
      filterChips={filterChips}
      onClearFilters={clearFilters}
      headerActions={
        canReview ? (
          <Button
            ref={createFocus.capture}
            onClick={() => openCreate()}
            disabled={agents.isPending || agents.isError || !canCreate}
            title={
              !canReadConvs
                ? '需要会话读取权限才能选择来源'
                : !canReadAgents
                  ? '需要专家目录读取权限才能选择专家'
                  : !useAgents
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
              value={agentId ?? ''}
              onValueChange={(n) => go({ agent: n || undefined })}
              options={[
                { value: '', label: '全部专家' },
                ...(agentList ?? []).map((a) => ({ value: a.id, label: a.name })),
              ]}
              label="按专家筛选记忆提案"
              className="w-full"
            />
          )}
          <FilterSelect
            value={stage ?? 'all'}
            onValueChange={(n) => go({ stage: n === 'all' ? undefined : (n as MemoryReviewView) })}
            options={VIEW_OPTS}
            label="按处理状态筛选"
            className="w-full"
          />
        </>
      }
      card={{
        title: (r) => tInfo(r).detail ?? tInfo(r).label,
        subtitle: (r) => (tInfo(r).detail ? tInfo(r).label : undefined),
        badge: (r) => decisionBadge(r, isRb(r)),
        rows: (r) => [
          ...(r.proposal
            ? [{ label: '摘要', value: <span className="line-clamp-2 text-left">{r.proposal.summary}</span> }]
            : []),
          {
            label: '运行状态',
            value: <StatusBadge tone={runStatusVariant[r.status]}>{runStatusLabel[r.status]}</StatusBadge>,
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
          {canCreate && createRequested && agents.data && (
            <CreateReviewDialog
              agents={agents.data.items}
              defaultAgentId={agentId}
              seed={seedRef.current}
              perms={{ useAgents, readMem, writeMem, readRule, writeRule }}
              onClose={() => {
                seedRef.current = null;
                go({ create: undefined });
              }}
              finalFocus={createFocus.finalFocus}
            />
          )}
          <DetailInspector
            item={runId !== null ? { runId, r: detail } : null}
            onClose={() => !busy && go({ run: undefined })}
            triggerRef={detailFocus.ref}
            closeDisabled={busy}
            size="lg"
            className="@container data-[side=right]:sm:max-w-3xl"
            title="记忆提案"
            eyebrow={({ r }) =>
              r && (
                <>
                  <StatusBadge tone={runStatusVariant[r.status]}>{runStatusLabel[r.status]}</StatusBadge>
                  {r.status === 'succeeded' && !hasChanges(r) && <StatusBadge tone="default">无需变更</StatusBadge>}
                </>
              )
            }
            description={({ r }) => {
              if (!r) return undefined;
              const t = tInfo(r);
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
                  <ErrorState error={fetched.error} onRetry={() => void fetched.refetch()} title="没有找到这条提案" />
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
                        <span className="font-mono text-xs text-muted-foreground">{r.appliedChangeId}</span>
                      )}
                    </div>
                  )}
                  {r.decision === 'rejected' && (
                    <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                      <span>提案已拒绝，目标内容未更改。</span>
                      {targetLink(r)}
                    </div>
                  )}
                  {r.status === 'succeeded' && r.decision === 'pending' && hasChanges(r) && (!canWrite || !canAct) && (
                    <p className="text-sm text-muted-foreground">你没有写入该目标的权限，当前提案只读。</p>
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
