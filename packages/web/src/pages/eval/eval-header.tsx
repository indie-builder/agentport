import { CircleStop, Play } from 'lucide-react';
import { FilterSelect } from '../../components/filter-select.js';
import { PageHeader } from '../../components/page.js';
import { Button } from '../../components/ui/button.js';
import {
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
} from '../../components/ui/segmented-control.js';
import type { EvalTarget } from '../../lib/api.js';
import { useCancelEvalRun, useStartEvalRun } from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';

export function EvalHeader({
  agents,
  effectiveAgentId,
  onSelectAgent,
  target,
  onTargetChange,
  hasDraft,
  runningRunId,
  canExecuteEval,
  startDisabledReason,
}: {
  agents: ReadonlyArray<{ id: string; name: string }>;
  effectiveAgentId: string | null;
  onSelectAgent: (agentId: string) => void;
  target: EvalTarget;
  onTargetChange: (target: EvalTarget) => void;
  hasDraft: boolean;
  runningRunId: string | undefined;
  canExecuteEval: boolean;
  startDisabledReason: string | null;
}) {
  const start = useStartEvalRun();
  const cancel = useCancelEvalRun();
  const disabledReason = start.isPending ? '正在启动评估' : startDisabledReason;

  return (
    <PageHeader
      title="评估"
      eyebrow={
        <div className="flex flex-wrap items-center gap-2">
          <FilterSelect
            value={effectiveAgentId ?? ''}
            onValueChange={onSelectAgent}
            options={agents.map((agent) => ({ value: agent.id, label: agent.name }))}
            label="按专家筛选"
            className="w-40"
          />
          <SegmentedControl<EvalTarget>
            size="sm"
            aria-label="评估目标"
            value={target}
            onValueChange={(next) => {
              if (next !== null) onTargetChange(next);
            }}
          >
            <SegmentedControlIndicator />
            <SegmentedControlItem value="published">线上版本</SegmentedControlItem>
            <SegmentedControlItem value="draft">
              当前草稿
              {hasDraft ? <span className="ml-1 text-muted-foreground">· 有改动</span> : null}
            </SegmentedControlItem>
          </SegmentedControl>
        </div>
      }
      actions={
        <>
          {runningRunId ? (
            <span className="text-xs text-muted-foreground">
              当前用例可能继续执行；停止后不再开始后续用例。
            </span>
          ) : null}
          {runningRunId && canExecuteEval ? (
            <Button
              variant="outline"
              onClick={() =>
                cancel.mutate(runningRunId, {
                  onSuccess: () =>
                    toastSuccess('已处理停止请求；运行已结束时保持原状态，当前用例可能仍在执行。'),
                  onError: toastError,
                })
              }
              disabled={cancel.isPending}
              aria-busy={cancel.isPending}
            >
              <CircleStop data-icon="inline-start" aria-hidden="true" />
              {cancel.isPending ? '停止中…' : '停止后续用例'}
            </Button>
          ) : null}
          {disabledReason ? (
            <span id="eval-start-reason" className="text-xs text-muted-foreground">
              {disabledReason}
            </span>
          ) : null}
          {canExecuteEval ? (
            <Button
              onClick={() => {
                if (effectiveAgentId && disabledReason === null) {
                  start.mutate(
                    { agentId: effectiveAgentId, target },
                    {
                      onSuccess: () => toastSuccess('评估已开始，结果会自动刷新'),
                      onError: toastError,
                    },
                  );
                }
              }}
              disabled={disabledReason !== null}
              aria-busy={start.isPending}
              aria-describedby={disabledReason ? 'eval-start-reason' : undefined}
            >
              <Play data-icon="inline-start" aria-hidden="true" />
              {start.isPending ? '启动中…' : '运行评估'}
            </Button>
          ) : null}
        </>
      }
    />
  );
}
