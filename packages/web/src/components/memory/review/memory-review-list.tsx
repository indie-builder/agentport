import type { MemoryReview } from '@agentport/shared';
import type { AgentSummary } from '../../../lib/api.js';
import { formatCost, runStatusLabel, runStatusVariant, shortId } from '../../../lib/format.js';
import { StatusBadge } from '../../status-badge.js';
import { Button } from '../../ui/button.js';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '../../ui/card.js';
import type { ListView } from '../../view-toggle.js';
import { decisionDisplay, targetDisplay } from './review-shared.js';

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

export function MemoryReviewList({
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
              <Card size="sm" className="h-full min-w-0">
                <CardHeader>
                  <CardTitle className="min-w-0">
                    <h2 className="break-words" title={target.detail ?? target.label}>
                      {target.detail ?? target.label}
                    </h2>
                  </CardTitle>
                  {target.detail ? (
                    <CardDescription className="min-w-0 text-xs">{target.label}</CardDescription>
                  ) : null}
                  <CardAction>
                    {status ? <StatusBadge tone={status.tone}>{status.label}</StatusBadge> : null}
                  </CardAction>
                </CardHeader>
                <CardContent className="flex flex-1 flex-col gap-3">
                  {review.proposal ? (
                    <p className="line-clamp-2 max-w-[75ch] text-sm text-muted-foreground">
                      {review.proposal.summary}
                    </p>
                  ) : null}
                  <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-1.5 text-xs">
                    <dt className="text-muted-foreground">运行状态</dt>
                    <dd className="justify-self-end">
                      <StatusBadge tone={runStatusVariant[review.status]}>
                        {runStatusLabel[review.status]}
                      </StatusBadge>
                    </dd>
                    {review.costUsd ? (
                      <>
                        <dt className="text-muted-foreground">成本</dt>
                        <dd className="text-right font-mono text-muted-foreground">
                          {formatCost(review.costUsd)}
                        </dd>
                      </>
                    ) : null}
                  </dl>
                </CardContent>
                <CardFooter className="justify-end">
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label={ariaLabel}
                    onClick={(event) => onOpenDetail(review, event.currentTarget)}
                  >
                    查看
                  </Button>
                </CardFooter>
              </Card>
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
