import type { OnboardingStatus } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ArrowRight, CheckCircle2, Circle, X } from 'lucide-react';
import { useState } from 'react';

import { rpc } from '../../lib/orpc.js';
import { readStorage, writeStorage } from '../../lib/storage.js';
import { Button, buttonVariants } from '../ui/button.js';
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '../ui/card.js';
import { Progress, ProgressIndicator, ProgressTrack } from '../ui/progress.js';

const DISMISSED_KEY = 'agentport:onboarding-dismissed';

type StepDef = {
  key: keyof OnboardingStatus;
  title: string;
  actionLabel: string;
  to: '/models' | '/knowledge' | '/agents' | '/chat';
  search?: { tab: 'knowledge' };
};

const STEPS: readonly StepDef[] = [
  { key: 'hasModelProvider', title: '配置对话模型', actionLabel: '去配置', to: '/models' },
  {
    key: 'hasKnowledgeProfile',
    title: '配置向量模型',
    actionLabel: '去配置',
    to: '/models',
    search: { tab: 'knowledge' },
  },
  { key: 'hasKnowledgeBase', title: '创建知识库', actionLabel: '去创建', to: '/knowledge' },
  { key: 'hasIndexedDocument', title: '导入首篇文档', actionLabel: '去导入', to: '/knowledge' },
  { key: 'hasPublishedAgent', title: '发布专家', actionLabel: '去发布', to: '/agents' },
  { key: 'hasConversation', title: '发起首次对话', actionLabel: '去对话', to: '/chat' },
];

export function OnboardingChecklist({ enabled = true }: { enabled?: boolean }) {
  const [dismissed, setDismissed] = useState(() => readStorage(DISMISSED_KEY) === '1');
  const query = useQuery({
    queryKey: ['overview', 'onboarding-status'] as const,
    queryFn: ({ signal }) => rpc.overview.onboardingStatus(undefined, { signal }),
    enabled: enabled && !dismissed,
    staleTime: 30_000,
  });

  if (!enabled || dismissed || query.isError || !query.data) return null;

  const status = query.data;
  const completedCount = STEPS.filter((s) => status[s.key]).length;
  if (completedCount === STEPS.length) return null;

  const percent = Math.round((completedCount / STEPS.length) * 100);

  return (
    <Card hover="static" size="sm">
      <CardHeader>
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <CardTitle>快速上手清单</CardTitle>
          <span className="text-xs text-muted-foreground tabular-nums">
            已完成 {completedCount} / {STEPS.length}
          </span>
        </div>
        <CardAction>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="隐藏上手清单"
            title="不再提示"
            onClick={() => {
              writeStorage(DISMISSED_KEY, '1');
              setDismissed(true);
            }}
          >
            <X className="size-3.5" aria-hidden="true" />
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <Progress value={percent} aria-label={`上手进度 ${completedCount}/${STEPS.length}`}>
          <ProgressTrack>
            <ProgressIndicator />
          </ProgressTrack>
        </Progress>
        <ol className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {STEPS.map((step, index) => {
            const done = status[step.key];
            return (
              <li
                key={step.key}
                className={
                  done
                    ? 'flex items-center justify-between gap-2 rounded-item bg-sunken/40 px-3 py-2 text-xs'
                    : 'flex items-center justify-between gap-2 rounded-item bg-sunken/60 px-3 py-2 text-xs transition-colors duration-150 ease-out-soft hover:bg-hover'
                }
              >
                <span className="flex min-w-0 items-center gap-2">
                  {done ? (
                    <CheckCircle2 className="size-4 shrink-0 text-success" aria-hidden="true" />
                  ) : (
                    <Circle className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  )}
                  <span
                    className={done ? 'truncate text-muted-foreground line-through' : 'truncate font-medium text-fg'}
                  >
                    {index + 1}. {step.title}
                  </span>
                </span>
                {!done && (
                  <Link
                    to={step.to}
                    {...(step.search ? { search: step.search } : {})}
                    className={buttonVariants({ variant: 'ghost', size: 'xs' })}
                  >
                    {step.actionLabel}
                    <ArrowRight className="size-3" aria-hidden="true" />
                  </Link>
                )}
              </li>
            );
          })}
        </ol>
      </CardContent>
    </Card>
  );
}
