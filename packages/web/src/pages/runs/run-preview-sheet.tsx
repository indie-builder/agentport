import { Link } from '@tanstack/react-router';
import { CircleAlert } from 'lucide-react';
import { CopyButton } from '../../components/copy-button.js';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { RecordRows } from '../../components/record-rows.js';
import { RunStatusBadge } from '../../components/run/run-status-badge.js';
import { stepIcons, stepName } from '../../components/run/run-steps.js';
import { buttonVariants } from '../../components/ui/button.js';
import type { RunListItem } from '../../lib/api.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
import {
  formatCost,
  formatDateTime,
  formatDuration,
  formatTokens,
  runStatusLabel,
  shortId,
} from '../../lib/format.js';
import { useRun } from '../../lib/queries.js';

export function RunPreviewSheet({
  runId,
  fallback,
  backTo,
  onClose,
  finalFocus,
}: {
  runId: string;
  fallback?: RunListItem | undefined;
  backTo: string;
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
}) {
  const sheet = useDialogClose(onClose);
  const run = useRun(runId);
  const detail = run.data?.run;
  const conversation = run.data?.conversation;
  const steps = run.data?.steps ?? [];
  const status = detail?.status ?? fallback?.status;
  const recentSteps = steps.slice(-5);
  const recentStartIndex = Math.max(0, steps.length - recentSteps.length);
  const cleanBackUrl = new URL(backTo, 'http://localhost');
  cleanBackUrl.searchParams.delete('preview');
  const cleanBackQuery = cleanBackUrl.searchParams.toString();
  const cleanBackTo = `${cleanBackUrl.pathname}${cleanBackQuery ? `?${cleanBackQuery}` : ''}${cleanBackUrl.hash}`;

  return (
    <InspectorSheet
      open={sheet.open}
      onOpenChange={(next) => {
        if (!next) sheet.close();
      }}
      onOpenChangeComplete={sheet.onOpenChangeComplete}
      size="md"
      title={`运行 ${shortId(runId)}`}
      eyebrow={status ? <RunStatusBadge status={status} /> : null}
      finalFocus={finalFocus}
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Link
            to="/chat"
            search={
              conversation ? { agent: conversation.agentId, conversation: conversation.id } : {}
            }
            className={buttonVariants({ variant: 'outline', size: 'sm' })}
          >
            打开对话
          </Link>
          <Link
            to="/runs/$runId"
            params={{ runId }}
            search={{ backTo: cleanBackTo }}
            className={buttonVariants({ size: 'sm' })}
          >
            进入完整轨迹
          </Link>
        </div>
      }
    >
      <ListStateBoundary
        isLoading={run.isPending}
        error={run.data === undefined ? run.error : undefined}
        onRetry={() => void run.refetch()}
        loadingRows={4}
        isEmpty={false}
      >
        <div className="flex min-w-0 flex-col gap-5">
          <RecordRows
            rows={[
              {
                label: '专家',
                value: detail?.agentName ?? (
                  <span className="text-muted-foreground">已删除的专家</span>
                ),
              },
              { label: '状态', value: detail ? runStatusLabel[detail.status] : '—' },
              { label: '开始时间', mono: true, value: formatDateTime(detail?.startedAt) },
              { label: '耗时', mono: true, value: formatDuration(detail?.latencyMs) },
              { label: '轮次', mono: true, value: detail?.turns ?? '—' },
              { label: '成本', mono: true, value: formatCost(detail?.costUsd) },
              {
                label: 'Tokens',
                mono: true,
                value: `${formatTokens(detail?.inputTokens)} / ${formatTokens(detail?.outputTokens)}`,
              },
            ]}
          />

          {detail?.error ? (
            <div
              role="alert"
              className="flex items-start gap-2.5 rounded-item border border-line bg-danger-soft p-3"
            >
              <CircleAlert className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <div className="text-xs font-medium text-fg">
                  运行{runStatusLabel[detail.status]}
                </div>
                <pre className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere] font-mono text-xs leading-5 text-muted-foreground">
                  {detail.error}
                </pre>
              </div>
              <CopyButton value={detail.error} label="复制错误" />
            </div>
          ) : null}

          <section className="flex min-w-0 flex-col gap-2 border-t border-line pt-4">
            <div className="flex items-baseline justify-between gap-2">
              <h3 className="text-sm font-medium text-fg">步骤概览</h3>
              <span className="font-mono text-2xs tabular-nums text-muted-foreground">
                共 {steps.length} 步
              </span>
            </div>
            {recentSteps.length === 0 ? (
              <p className="text-xs text-muted-foreground">暂无执行步骤。</p>
            ) : (
              <ol className="flex min-w-0 flex-col divide-y divide-line rounded-item border border-line bg-surface">
                {recentSteps.map((step, offset) => {
                  const Icon = stepIcons[step.kind];
                  const number = recentStartIndex + offset + 1;
                  return (
                    <li
                      key={`${number}:${step.at}:${step.kind}`}
                      className="flex min-w-0 items-center gap-2 px-3 py-2 text-xs"
                    >
                      <span className="w-5 shrink-0 text-end font-mono text-2xs tabular-nums text-muted-foreground">
                        {number}
                      </span>
                      <Icon className="shrink-0 text-muted-foreground" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate font-mono text-fg">
                        {stepName(step)}
                      </span>
                      <span className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground">
                        {formatDateTime(step.at)}
                      </span>
                    </li>
                  );
                })}
              </ol>
            )}
          </section>
        </div>
      </ListStateBoundary>
    </InspectorSheet>
  );
}
