import { isActiveRunStatus, type OutputFile, type PublicRunQuestion } from '@agentport/shared';
import { FileText, ListTree } from 'lucide-react';
import { useState } from 'react';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { RunFeedbackPanel } from '../../components/run/run-feedback.js';
import {
  questionForStep,
  StepInspector,
  stepIcons,
  stepName,
} from '../../components/run/run-steps.js';
import { EmptyState, ErrorState } from '../../components/states.js';
import { Listbox, ListboxItem } from '../../components/ui/listbox.js';
import { TabsContent } from '../../components/ui/tabs.js';
import { SegmentedToggle } from '../../components/view-toggle.js';
import type { RunDetail } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { formatBytes, formatDateTime, formatDuration } from '../../lib/format.js';

type StepFilter = 'all' | 'tool' | 'message';
const STEP_FILTERS: ReadonlyArray<{ value: StepFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'tool', label: '工具' },
  { value: 'message', label: '消息' },
];

function elapsed(at: string, start: string | null): number {
  const base = new Date(start ?? at).getTime();
  const time = new Date(at).getTime();
  if (Number.isNaN(base) || Number.isNaN(time)) return 0;
  return Math.max(0, time - base);
}

export function RunTraceTab({
  detail,
  steps,
  selected,
  onSelectStep,
  liveQuestions,
  cancellable,
  canAnswer,
}: {
  detail: RunDetail['run'];
  steps: RunDetail['steps'];
  selected: number | null;
  onSelectStep: (index: number) => void;
  liveQuestions: Map<string, PublicRunQuestion>;
  cancellable: boolean;
  canAnswer: boolean;
}) {
  const [stepFilter, setStepFilter] = useState<StepFilter>('all');
  const start = detail.startedAt ?? steps[0]?.at ?? null;
  const activeIndex = selected !== null && selected < steps.length ? selected : steps.length - 1;
  const activeStep = steps[activeIndex];
  const activeStepKey = activeStep
    ? `${activeIndex}:${activeStep.at}:${activeStep.kind === 'tool' ? (activeStep.toolUseId ?? activeStep.name ?? '') : activeStep.kind}`
    : 'empty';

  const seenSteps = new Map<string, number>();
  const stepEntries = steps.map((step, index) => {
    const base = `${step.kind}:${step.at}:${step.kind === 'tool' ? (step.toolUseId ?? step.name ?? '') : ''}`;
    const count = (seenSteps.get(base) ?? 0) + 1;
    seenSteps.set(base, count);
    return { step, index, key: `${base}:${count}` };
  });
  const filteredSteps = stepEntries.filter(({ step }) =>
    stepFilter === 'all'
      ? true
      : stepFilter === 'tool'
        ? step.kind === 'tool'
        : step.kind === 'user' || step.kind === 'assistant',
  );

  return (
    <TabsContent
      value="trace"
      className="flex flex-col max-xl:flex-none xl:min-h-0 xl:flex-1 xl:overflow-hidden"
    >
      <div className="grid gap-5 border-t border-line pt-4 xl:min-h-0 xl:flex-1 xl:grid-cols-[320px_minmax(0,1fr)]">
        <section className="flex min-w-0 flex-col gap-3 xl:min-h-0" aria-label="步骤">
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
            <div className="flex items-baseline gap-2">
              <h2 className="text-sm font-medium text-fg">步骤</h2>
              <span className="font-mono text-2xs tabular-nums text-muted-foreground">
                {filteredSteps.length === steps.length
                  ? `${steps.length} 步`
                  : `${filteredSteps.length} / ${steps.length} 步`}
              </span>
            </div>
            <SegmentedToggle
              label="筛选步骤类型"
              value={stepFilter}
              onChange={setStepFilter}
              options={STEP_FILTERS}
            />
          </div>
          {steps.length === 0 ? (
            <EmptyState
              variant="idle"
              scale="section"
              icon={<ListTree className="size-5" aria-hidden="true" />}
              title="还没有产生执行步骤"
              description={
                isActiveRunStatus(detail.status)
                  ? '正在等待事件流入，稍后自动刷新。'
                  : '本次运行未记录到步骤事件。'
              }
            />
          ) : filteredSteps.length === 0 ? (
            <EmptyState variant="filter" scale="inline" title="该分类下没有步骤" />
          ) : (
            <Listbox
              variant="bare"
              aria-label="执行步骤"
              value={
                activeIndex >= 0 &&
                activeIndex < steps.length &&
                filteredSteps.some((entry) => entry.index === activeIndex)
                  ? String(activeIndex)
                  : null
              }
              onValueChange={(next) => {
                if (next !== null) onSelectStep(Number(next));
              }}
              className="min-h-0 flex-1 overflow-y-auto overscroll-contain max-xl:max-h-80"
            >
              {filteredSteps.map(({ step, index, key }) => {
                const Icon = stepIcons[step.kind];
                return (
                  <ListboxItem
                    key={key}
                    size="lg"
                    value={String(index)}
                    label={`${index + 1} ${stepName(step)}`}
                  >
                    <span className="w-5 shrink-0 text-end font-mono text-2xs tabular-nums text-muted-foreground">
                      {index + 1}
                    </span>
                    <Icon aria-hidden="true" className="shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1">
                      <span
                        className={cn(
                          'block truncate font-mono text-xs',
                          step.kind === 'tool' ? 'text-fg' : 'text-muted-foreground',
                        )}
                      >
                        {stepName(step)}
                      </span>
                    </span>
                    <span
                      className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground"
                      title={`事件时间：${formatDateTime(step.at)}`}
                    >
                      +{formatDuration(elapsed(step.at, start))}
                    </span>
                  </ListboxItem>
                );
              })}
            </Listbox>
          )}
        </section>

        <section
          className="min-w-0 border-t border-line pt-4 xl:min-h-0 xl:overflow-y-auto xl:overscroll-contain xl:border-t-0 xl:border-l xl:pt-0 xl:pl-5"
          aria-label="步骤详情"
        >
          <StepInspector
            key={activeStepKey}
            step={activeStep}
            index={activeIndex}
            question={
              activeStep ? questionForStep(activeStep, liveQuestions, cancellable) : undefined
            }
            live={cancellable && canAnswer}
          />
        </section>
      </div>
    </TabsContent>
  );
}

export function RunDeliveryTab({
  runId,
  conversationTitle,
  userPrompt,
  lastAssistantMessageId,
  runFiles,
  outputs,
  canEval,
  canWrite,
}: {
  runId: string;
  conversationTitle: string;
  userPrompt: string;
  lastAssistantMessageId: string | null;
  runFiles: OutputFile[];
  outputs: {
    data?: unknown;
    hasNextPage: boolean;
    isFetchingNextPage: boolean;
    isFetchNextPageError: boolean;
    fetchNextPage: () => Promise<unknown>;
    isError: boolean;
    error: unknown;
    refetch: () => Promise<unknown>;
  };
  canEval: boolean;
  canWrite: boolean;
}) {
  return (
    <TabsContent
      value="delivery"
      className="max-xl:flex-none xl:min-h-0 xl:flex-1 xl:overflow-y-auto xl:overscroll-contain"
    >
      <div className="flex min-w-0 flex-col gap-6 border-t border-line pt-4">
        <CursorListFooter
          query={outputs}
          autoDrain
          errorTitle="后续成果没有加载完整"
          className="justify-start"
        />
        {outputs.isError && !outputs.isFetchNextPageError ? (
          <ErrorState
            title="成果没有加载出来"
            error={outputs.error}
            onRetry={() => void outputs.refetch()}
          />
        ) : null}
        {runFiles.length > 0 ? (
          <section className="flex min-w-0 flex-col gap-2" aria-label="产出文件">
            <div className="flex items-baseline justify-between gap-2">
              <h2 className="text-sm font-medium text-fg">产出文件</h2>
              <span className="font-mono text-2xs tabular-nums text-muted-foreground">
                {runFiles.length} 个
              </span>
            </div>
            <ul className="divide-y divide-line rounded-item border border-line bg-surface">
              {runFiles.map((file) => (
                <li
                  key={file.path}
                  className="flex min-w-0 items-center justify-between gap-3 px-3 py-2 text-xs"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <FileText
                      className="size-3.5 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <span className="min-w-0 truncate font-mono text-fg" title={file.path}>
                      {file.path}
                    </span>
                  </span>
                  <span className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground">
                    {formatBytes(file.size)}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        <RunFeedbackPanel
          runId={runId}
          conversationTitle={conversationTitle}
          prompt={userPrompt}
          messageId={lastAssistantMessageId}
          files={runFiles}
          canEvaluate={canEval}
          canWrite={canWrite}
        />
      </div>
    </TabsContent>
  );
}
