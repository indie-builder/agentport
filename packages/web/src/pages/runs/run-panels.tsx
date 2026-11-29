import type { PublicRunQuestion } from '@agentport/shared';
import { Link } from '@tanstack/react-router';
import { CircleAlert } from 'lucide-react';
import { useRef } from 'react';
import { CopyButton } from '../../components/copy-button.js';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { RecordRows } from '../../components/record-rows.js';
import { RunQuestionCard } from '../../components/run/run-question.js';
import { RunStatusBadge } from '../../components/run/run-status-badge.js';
import { stepIcons, stepName } from '../../components/run/run-steps.js';
import { ErrorState } from '../../components/states.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import type { ApprovalRequest, RunDetail, RunListItem, RunStatus } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
import {
  formatCost,
  formatDateTime,
  formatDuration,
  formatTokens,
  runStatusLabel,
  shortId,
} from '../../lib/format.js';
import {
  useApproveRun,
  useDenyRun,
  useRun,
  type useRunApprovals,
  type useRunQuestions,
} from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';

function RunErrorAlert({
  status,
  error,
  compact = false,
}: {
  status: RunStatus;
  error: string;
  compact?: boolean;
}) {
  return (
    <div
      role="alert"
      className={cn(
        'flex items-start rounded-item border border-line bg-danger-soft',
        compact ? 'gap-2.5 p-3' : 'gap-3 px-4 py-3',
      )}
    >
      <CircleAlert className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <div className={cn('font-medium text-fg', compact ? 'text-xs' : 'text-sm')}>
          运行{runStatusLabel[status]}
        </div>
        <pre className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere] font-mono text-xs leading-5 text-muted-foreground">
          {error}
        </pre>
      </div>
      <CopyButton value={error} label="复制错误" />
    </div>
  );
}

function stripPreviewParam(href: string) {
  const url = new URL(href, 'http://localhost');
  url.searchParams.delete('preview');
  const qs = url.searchParams.toString();
  return `${url.pathname}${qs ? `?${qs}` : ''}${url.hash}`;
}

export function RunPreviewSheet(p: {
  runId: string;
  fallback?: RunListItem | undefined;
  backTo: string;
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
}) {
  const sheet = useDialogClose(p.onClose);
  const run = useRun(p.runId);
  const detail = run.data?.run;
  const conversation = run.data?.conversation;
  const steps = run.data?.steps ?? [];
  const status = detail?.status ?? p.fallback?.status;
  const recentSteps = steps.slice(-5);
  const startIdx = Math.max(0, steps.length - recentSteps.length);

  return (
    <InspectorSheet
      open={sheet.open}
      onOpenChange={(next) => !next && sheet.close()}
      onOpenChangeComplete={sheet.onOpenChangeComplete}
      size="md"
      title={`运行 ${shortId(p.runId)}`}
      eyebrow={status ? <RunStatusBadge status={status} /> : null}
      finalFocus={p.finalFocus}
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
            params={{ runId: p.runId }}
            search={{ backTo: stripPreviewParam(p.backTo) }}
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
            <RunErrorAlert status={detail.status} error={detail.error} compact />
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
                  const number = startIdx + offset + 1;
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

export function RunAlertsPanel(p: {
  detail: RunDetail['run'];
  run: ReturnType<typeof useRun>;
  approvals: ReturnType<typeof useRunApprovals>;
  questions: ReturnType<typeof useRunQuestions>;
  pending: ApprovalRequest[];
  denied: ApprovalRequest[];
  orphanQuestions: PublicRunQuestion[];
  canApprove: boolean;
  canAnswer: boolean;
  cancellable: boolean;
}) {
  const approveMutation = useApproveRun();
  const denyMutation = useDenyRun();
  const approvalInFlight = useRef(false);
  const failed = p.detail.status === 'failed' || p.detail.status === 'timeout';

  const decide = (kind: 'approve' | 'deny', item: ApprovalRequest) => {
    if (approvalInFlight.current) return;
    approvalInFlight.current = true;
    (kind === 'approve' ? approveMutation : denyMutation).mutate(
      { runId: p.detail.id, approvalId: item.id },
      {
        onSettled: () => {
          approvalInFlight.current = false;
        },
        onSuccess: (data) =>
          toastSuccess(
            kind === 'approve'
              ? data.waiting
                ? '已批准工具；仍在等待的调用可继续，无需重发消息'
                : '已批准工具。'
              : data.waiting
                ? '已拒绝工具；等待中的调用会立即收到拒绝'
                : '已拒绝工具；本次调用不会执行。',
          ),
        onError: toastError,
      },
    );
  };

  return (
    <div className="flex min-w-0 shrink-0 flex-col gap-3">
      {p.run.isError ? (
        <ErrorState
          error={p.run.error}
          title="刷新失败，内容仍是上次结果"
          onRetry={() => void p.run.refetch()}
        />
      ) : null}
      {failed && p.detail.error ? (
        <RunErrorAlert status={p.detail.status} error={p.detail.error} />
      ) : null}
      {p.approvals.isError ? (
        <ErrorState error={p.approvals.error} onRetry={() => void p.approvals.refetch()} />
      ) : null}
      {p.questions.isError ? (
        <ErrorState
          title="提问状态没有加载出来"
          error={p.questions.error}
          onRetry={() => void p.questions.refetch()}
        />
      ) : null}
      {p.pending.length > 0 || p.denied.length > 0 ? (
        <div
          role={p.detail.status === 'running' && p.pending.length > 0 ? 'alert' : undefined}
          className="flex min-w-0 flex-col gap-2 rounded-item border border-line bg-warning-soft px-4 py-2.5"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <CircleAlert className="size-4 shrink-0 text-warning" aria-hidden="true" />
            <span className="min-w-0 [overflow-wrap:anywhere] text-xs text-fg">
              {p.pending.length > 0
                ? p.detail.status === 'running'
                  ? `有 ${p.pending.length} 个工具待审批；请查看各项是否仍在等待。`
                  : '已结束运行的未批准请求不再生效，重新运行会重新请求批准。'
                : `已拒绝 ${p.denied.length} 个工具调用。`}
            </span>
          </div>
          {p.detail.status === 'running' && p.pending.length > 0 ? (
            <div className="flex min-w-0 flex-col gap-2 border-t border-line pt-2">
              {p.pending.map((item) => {
                const target = `${item.serverName ?? item.serverId} / ${item.toolName}`;
                const deciding = approveMutation.isPending || denyMutation.isPending;
                return (
                  <div
                    key={item.id}
                    className="flex min-w-0 flex-wrap items-center justify-between gap-2"
                  >
                    <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                      <span className="min-w-0 font-mono text-xs text-fg [overflow-wrap:anywhere]">
                        {target}
                      </span>
                      <span className="text-2xs text-muted-foreground">
                        {item.waiting
                          ? `等待至 ${formatDateTime(item.expiresAt)}`
                          : '审批已失效，请让智能体重新发起'}
                      </span>
                    </div>
                    {p.canApprove && item.waiting ? (
                      <div className="flex shrink-0 items-center gap-1.5">
                        {(['approve', 'deny'] as const).map((kind) => {
                          const mut = kind === 'approve' ? approveMutation : denyMutation;
                          const busy = mut.isPending && mut.variables?.approvalId === item.id;
                          const label = kind === 'approve' ? '批准' : '拒绝';
                          return (
                            <Button
                              key={kind}
                              size="sm"
                              variant={kind === 'deny' ? 'destructive' : 'default'}
                              disabled={deciding}
                              aria-busy={busy}
                              aria-label={`${label} ${target}`}
                              data-agent-confirm={`${label} ${target} 的工具调用`}
                              onClick={() => decide(kind, item)}
                            >
                              {busy ? `${label}中…` : label}
                            </Button>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
          {p.denied.length > 0 ? (
            <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-line pt-2">
              {p.denied.map((item) => (
                <span
                  key={item.id}
                  className="min-w-0 [overflow-wrap:anywhere] text-2xs text-muted-foreground"
                >
                  已拒绝 {item.serverName ?? item.serverId} / {item.toolName}
                </span>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      {p.orphanQuestions.length > 0 ? (
        <div className="flex flex-col gap-3">
          {p.orphanQuestions.map((question) => (
            <RunQuestionCard
              key={question.requestId}
              question={question}
              live={p.cancellable && p.canAnswer}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}
