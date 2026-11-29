import type { MemoryReview, MemoryReviewTarget } from '@agentport/shared';
import { useQueries, useQuery } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { can } from '../../lib/access.js';
import type { AgentSummary } from '../../lib/api.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
import { useFormBlocker } from '../../lib/form.js';
import { formatCost, runStatusLabel, runStatusVariant, shortId } from '../../lib/format.js';
import {
  agentsQuery,
  memoryVersionsQuery,
  meQuery,
  useMemoryReview,
  useMemoryReviews,
} from '../../lib/queries.js';
import { buildFilterChips } from '../../lib/search.js';
import { CursorListFooter } from '../cursor-list-footer.js';
import { DialogShell } from '../dialog-shell.js';
import { FilterPopover } from '../filter-popover.js';
import { FilterSelect } from '../filter-select.js';
import { EntityCard, ListStateBoundary } from '../list-scaffold.js';
import { PageBody, PageHeader, PageToolbar, PageTopbar } from '../page.js';
import { RecordRows } from '../record-rows.js';
import { ErrorState, LoadingState } from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { Dialog } from '../ui/dialog.js';
import { type ListView, ViewToggle } from '../view-toggle.js';
import { CreateMemoryReviewDialog } from './review/create-memory-review-dialog.js';
import { MemoryReviewDetail } from './review/memory-review-detail.js';
import {
  decisionDisplay,
  type MemoryReviewView,
  reviewViewOf,
  reviewViewOptions,
  reviewViewPriority,
  targetDisplay,
} from './review/review-shared.js';

export type { MemoryReviewView } from './review/review-shared.js';

function reviewAccessLabel(review: MemoryReview, agents: AgentSummary[] | undefined) {
  const target = targetDisplay(review.target, agents);
  const accessibleTarget = target.detail ? `${target.label}（${target.detail}）` : target.label;
  const summary =
    review.proposal?.summary ??
    review.sources
      .map((source) => source.title)
      .filter(Boolean)
      .join('、');
  return {
    target,
    ariaLabel: `查看${accessibleTarget}提案：${summary || '提案'}（${shortId(review.runId)}）`,
  };
}

function MemoryReviewList({
  items,
  agents,
  view,
  rolledBack,
  onOpenDetail,
}: {
  items: MemoryReview[];
  agents: AgentSummary[] | undefined;
  view: ListView;
  rolledBack: (review: MemoryReview) => boolean;
  onOpenDetail: (review: MemoryReview, trigger: HTMLElement) => void;
}) {
  if (view === 'cards') {
    return (
      <ul
        aria-label="记忆提案列表"
        className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(min(100%,256px),1fr))] gap-4 p-0 pt-2"
      >
        {items.map((review) => {
          const { target, ariaLabel } = reviewAccessLabel(review, agents);
          const status = decisionDisplay(review, rolledBack(review));
          return (
            <li key={review.runId} className="min-w-0">
              <EntityCard
                title={target.detail ?? target.label}
                titleAttr={target.detail ?? target.label}
                subtitle={target.detail ? target.label : undefined}
                action={
                  status ? <StatusBadge tone={status.tone}>{status.label}</StatusBadge> : null
                }
                footer={
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label={ariaLabel}
                    onClick={(event) => onOpenDetail(review, event.currentTarget)}
                  >
                    查看
                  </Button>
                }
              >
                {review.proposal ? (
                  <p className="line-clamp-2 max-w-[75ch] text-sm text-muted-foreground">
                    {review.proposal.summary}
                  </p>
                ) : null}
                <RecordRows
                  rows={[
                    {
                      label: '运行状态',
                      value: (
                        <StatusBadge tone={runStatusVariant[review.status]}>
                          {runStatusLabel[review.status]}
                        </StatusBadge>
                      ),
                    },
                    ...(review.costUsd
                      ? [{ label: '成本', value: formatCost(review.costUsd), mono: true }]
                      : []),
                  ]}
                />
              </EntityCard>
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <ul className="divide-y border-y">
      {items.map((review) => {
        const { target, ariaLabel } = reviewAccessLabel(review, agents);
        const status = decisionDisplay(review, rolledBack(review));
        return (
          <li key={review.runId} className="flex min-h-14 items-center gap-3 py-2">
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="min-w-0 break-words text-base font-medium text-fg">
                  {target.detail ?? target.label}
                </span>
                {target.detail ? (
                  <span className="shrink-0 text-xs text-muted-foreground">{target.label}</span>
                ) : null}
                {status ? <StatusBadge tone={status.tone}>{status.label}</StatusBadge> : null}
              </div>
              {review.proposal ? (
                <p className="line-clamp-2 max-w-[75ch] text-sm text-muted-foreground">
                  {review.proposal.summary}
                </p>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-3">
              <StatusBadge tone={runStatusVariant[review.status]}>
                {runStatusLabel[review.status]}
              </StatusBadge>
              {review.costUsd ? (
                <span className="font-mono text-xs text-muted-foreground">
                  {formatCost(review.costUsd)}
                </span>
              ) : null}
              <Button
                variant="outline"
                size="sm"
                aria-label={ariaLabel}
                onClick={(event) => onOpenDetail(review, event.currentTarget)}
              >
                查看
              </Button>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

export function MemoryReviews({
  title = '记忆提案',
  agentId,
  onAgentChange,
  canReview = true,
  canWrite = true,
  canReadConversations = true,
  canReadAgents = true,
  runId,
  onRunChange,
  createRequested,
  onCreateRequestedChange,
  stage,
  onStageChange,
  view,
  onViewChange,
}: {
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
  const me = useQuery(meQuery);
  const agents = useQuery({ ...agentsQuery, enabled: canReadAgents });
  const reviews = useMemoryReviews(agentId);
  const canUseAgents = can(me.data, 'agents.use');
  const canReadAgentMemory = can(me.data, 'agents.memory.read');
  const canWriteAgentMemory = can(me.data, 'agents.memory.write');
  const canReadAgentRules = can(me.data, 'agents.rules.read');
  const canWriteAgentRules = can(me.data, 'agents.rules.write');
  const targetReadable = (t: MemoryReviewTarget) =>
    t.kind === 'personal' || (t.kind === 'agent_memory' ? canReadAgentMemory : canReadAgentRules);
  const targetWritable = (t: MemoryReviewTarget) =>
    t.kind === 'personal' || (t.kind === 'agent_memory' ? canWriteAgentMemory : canWriteAgentRules);

  const createSeedRef = useRef<MemoryReview | null>(null);
  const detailDialog = useDialogClose(() => onRunChange(null), runId !== null);
  const [detailPending, setDetailPending] = useState(false);
  const [detailErrors, setDetailErrors] = useState<Record<string, string | null>>({});
  const pendingBlocker = useFormBlocker(false, detailPending);
  const pendingBlockerRef = useRef(pendingBlocker);
  pendingBlockerRef.current = pendingBlocker;
  useEffect(() => {
    if (!detailPending && pendingBlocker.status === 'blocked') pendingBlocker.reset?.();
  }, [detailPending, pendingBlocker.status, pendingBlocker.reset]);
  useEffect(
    () => () => {
      if (pendingBlockerRef.current.status === 'blocked') pendingBlockerRef.current.reset?.();
    },
    [],
  );

  const createTrigger = useRef<HTMLButtonElement>(null);
  const detailTrigger = useRef<HTMLElement | null>(null);
  const items = reviews.data?.pages.flatMap((page) => page.items) ?? [];
  const listedDetail = items.find((item) => item.runId === runId) ?? null;
  const fetchedDetail = useMemoryReview(runId !== null && listedDetail === null ? runId : null);
  const detail = listedDetail ?? (fetchedDetail.data?.runId === runId ? fetchedDetail.data : null);
  const canCreate = canReview && canReadConversations && canReadAgents && canUseAgents;
  const creating = canCreate && createRequested && agents.data !== undefined;
  const agentOptions = [
    { value: '', label: '全部专家' },
    ...(agents.data?.items ?? []).map((a) => ({ value: a.id, label: a.name })),
  ];

  const visibleItems = items
    .filter((item) => stage === null || reviewViewOf(item) === stage)
    .slice()
    .sort((a, b) => reviewViewPriority[reviewViewOf(a)] - reviewViewPriority[reviewViewOf(b)]);

  const appliedTargets = [
    ...new Map(
      [...items, ...(detail ? [detail] : [])]
        .filter((i) => i.decision === 'applied' && i.appliedChangeId !== null)
        .map((i) => [JSON.stringify(i.target), i.target]),
    ).values(),
  ];
  const versionQueries = useQueries({
    queries: appliedTargets.map((target) => memoryVersionsQuery(target, targetReadable(target))),
  });
  const reversedChangeIds = new Set(
    versionQueries.flatMap((q) =>
      (q.data?.items ?? []).flatMap((c) =>
        c.reversesChangeId === null ? [] : [c.reversesChangeId],
      ),
    ),
  );
  const rolledBack = (r: MemoryReview) =>
    r.appliedChangeId !== null && reversedChangeIds.has(r.appliedChangeId);

  const openCreate = (seed: MemoryReview | null = null) => {
    createSeedRef.current = seed;
    onCreateRequestedChange(true);
  };

  const activeFilters = buildFilterChips([
    agentId && {
      key: 'agent',
      label: '专家',
      value: agents.data?.items.find((a) => a.id === agentId)?.name ?? agentId,
      onRemove: () => onAgentChange(null),
    },
    stage && {
      key: 'stage',
      label: '状态',
      value: reviewViewOptions.find((o) => o.value === stage)?.label ?? stage,
      onRemove: () => onStageChange(null),
    },
  ]);

  return (
    <>
      <PageTopbar>
        <PageHeader
          title={title}
          actions={
            canReview ? (
              <Button
                ref={createTrigger}
                onClick={() => openCreate()}
                disabled={
                  agents.isPending ||
                  agents.isError ||
                  !canReadConversations ||
                  !canReadAgents ||
                  !canUseAgents
                }
                title={
                  !canReadConversations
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
        />
        <PageToolbar>
          <FilterPopover activeCount={(canReadAgents && agentId ? 1 : 0) + (stage ? 1 : 0)}>
            {canReadAgents ? (
              <FilterSelect
                value={agentId ?? ''}
                onValueChange={(next) => onAgentChange(next || null)}
                options={agentOptions}
                label="按专家筛选记忆提案"
                className="w-full"
              />
            ) : null}
            <FilterSelect
              value={stage ?? 'all'}
              onValueChange={(next) =>
                onStageChange(next === 'all' ? null : (next as MemoryReviewView))
              }
              options={reviewViewOptions}
              label="按处理状态筛选"
              className="w-full"
            />
          </FilterPopover>
          <div className="ml-auto flex flex-wrap items-center gap-3">
            {reviews.data && items.length > 0 ? (
              <p className="text-xs text-muted-foreground">
                {stage
                  ? `显示 ${visibleItems.length} / ${items.length} 条`
                  : `共 ${items.length} 条`}
              </p>
            ) : null}
            <ViewToggle value={view} onChange={onViewChange} />
          </div>
        </PageToolbar>
      </PageTopbar>

      <PageBody className="gap-4">
        {agents.isError ? (
          <ErrorState error={agents.error} onRetry={() => void agents.refetch()} />
        ) : null}
        <ListStateBoundary
          isLoading={reviews.isPending}
          loadingLayout={view === 'cards' ? 'cards' : 'rows'}
          error={reviews.data === undefined ? reviews.error : undefined}
          refreshError={reviews.data !== undefined && reviews.isError ? reviews.error : undefined}
          onRetry={() => void reviews.refetch()}
          isEmpty={visibleItems.length === 0}
          isFiltered={Boolean(agentId || stage)}
          activeFilters={activeFilters}
          empty={{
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
            title: '当前筛选下没有记忆提案',
            description: '仅筛选当前已加载的记录。',
            action: (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  onAgentChange(null);
                  onStageChange(null);
                }}
              >
                查看全部
              </Button>
            ),
          }}
        >
          <MemoryReviewList
            items={visibleItems}
            agents={agents.data?.items}
            view={view}
            rolledBack={rolledBack}
            onOpenDetail={(review, trigger) => {
              detailTrigger.current = trigger;
              onRunChange(review.runId);
            }}
          />
        </ListStateBoundary>
        <CursorListFooter query={reviews} className="justify-start" />
      </PageBody>

      {creating ? (
        <CreateMemoryReviewDialog
          agents={agents.data?.items ?? []}
          defaultAgentId={agentId}
          seed={createSeedRef.current}
          canUseAgents={canUseAgents}
          canUseAgentMemoryTarget={canReadAgentMemory && canWriteAgentMemory}
          canUseAgentRuleTarget={canReadAgentRules && canWriteAgentRules}
          canReadAgentMemory={canReadAgentMemory}
          canReadAgentRules={canReadAgentRules}
          onClose={() => {
            createSeedRef.current = null;
            onCreateRequestedChange(false);
          }}
          finalFocus={() => createTrigger.current}
        />
      ) : null}

      {detail || runId !== null ? (
        <Dialog
          open={detailDialog.open}
          onOpenChange={(next) => {
            if (!next && !detailPending) detailDialog.close();
          }}
          onOpenChangeComplete={detailDialog.onOpenChangeComplete}
        >
          <DialogShell
            title="记忆提案"
            className="max-w-5xl sm:max-w-5xl"
            closeDisabled={detailPending}
            finalFocus={() => (detailTrigger.current?.isConnected ? detailTrigger.current : null)}
          >
            {detail ? (
              <MemoryReviewDetail
                review={detail}
                agents={agents.data?.items}
                rolledBack={rolledBack(detail)}
                canReview={canReview}
                canWrite={canWrite}
                canUseAgents={canUseAgents}
                canReadTarget={targetReadable(detail.target)}
                canWriteTarget={targetWritable(detail.target)}
                canReadConversations={canReadConversations}
                actionError={detailErrors[detail.runId] ?? null}
                onActionError={(message) =>
                  setDetailErrors((previous) => ({ ...previous, [detail.runId]: message }))
                }
                onPendingChange={setDetailPending}
                onRegenerate={(review) => {
                  detailDialog.finish(() => {
                    onRunChange(null);
                    openCreate(review);
                  });
                }}
                onClose={() => {
                  if (!detailPending) detailDialog.close();
                }}
              />
            ) : fetchedDetail.isError ? (
              <ErrorState
                error={fetchedDetail.error}
                onRetry={() => void fetchedDetail.refetch()}
                title="没有找到这条提案"
              />
            ) : (
              <LoadingState rows={3} />
            )}
          </DialogShell>
        </Dialog>
      ) : null}
    </>
  );
}
