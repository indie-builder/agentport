import type { PublicRunQuestion } from '@agentport/shared';
import { CircleAlert } from 'lucide-react';
import { useRef } from 'react';
import { CopyButton } from '../../components/copy-button.js';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import { RunQuestionCard } from '../../components/run/run-question.js';
import { ErrorState } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import type { ApprovalRequest, RunDetail } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { formatDateTime, runStatusLabel } from '../../lib/format.js';
import { useApproveRun, useDenyRun } from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';

export function RunContextPanel({
  detail,
  open,
  onOpenChange,
  finalFocus,
}: {
  detail: RunDetail['run'];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  finalFocus: () => HTMLElement | null;
}) {
  const rows: Array<{ label: string; value: string; mono?: boolean; copy?: boolean }> = [
    { label: '运行 ID', value: detail.id, mono: true, copy: true },
    { label: '专家（当前）', value: detail.agentName ?? detail.agentId },
    {
      label: '入队时版本',
      value: detail.agentVersion != null ? `v${detail.agentVersion}` : '—',
      mono: true,
    },
    { label: '运行环境', value: detail.runtimeEnvironment?.environmentName ?? '—' },
    {
      label: '环境版本',
      value: detail.runtimeEnvironment?.versionId ?? '—',
      mono: true,
      copy: detail.runtimeEnvironment !== null,
    },
    { label: '开始', value: formatDateTime(detail.startedAt), mono: true },
    { label: '结束', value: formatDateTime(detail.endedAt), mono: true },
    {
      label: 'Sandbox',
      value: detail.sandboxId ?? '—',
      mono: true,
      copy: detail.sandboxId != null,
    },
    {
      label: 'Session',
      value: detail.sessionId ?? '—',
      mono: true,
      copy: detail.sessionId != null,
    },
  ];

  return (
    <InspectorSheet
      open={open}
      onOpenChange={onOpenChange}
      size="sm"
      title="运行上下文"
      finalFocus={finalFocus}
    >
      <div className="flex min-w-0 flex-col">
        {rows.map((row) => (
          <div
            key={row.label}
            className="flex h-9 min-w-0 items-center gap-2 border-b border-line last:border-b-0"
          >
            <span className="w-20 shrink-0 text-2xs text-muted-foreground">{row.label}</span>
            <span
              className={cn(
                'min-w-0 flex-1 truncate text-xs text-fg',
                row.mono && 'font-mono tabular-nums',
              )}
              title={row.value}
            >
              {row.value}
            </span>
            {row.copy ? <CopyButton value={row.value} label={`复制${row.label}`} /> : null}
          </div>
        ))}
      </div>
    </InspectorSheet>
  );
}

export function RunAlertsPanel({
  detail,
  runIsError,
  runError,
  onRetryRun,
  approvalsError,
  onRetryApprovals,
  questionsError,
  onRetryQuestions,
  pending,
  denied,
  orphanQuestions,
  canApprove,
  canAnswer,
  cancellable,
}: {
  detail: RunDetail['run'];
  runIsError: boolean;
  runError: unknown;
  onRetryRun: () => void;
  approvalsError: unknown;
  onRetryApprovals: () => void;
  questionsError: unknown;
  onRetryQuestions: () => void;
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
  const failed = detail.status === 'failed' || detail.status === 'timeout';

  const decide = (kind: 'approve' | 'deny', item: ApprovalRequest): void => {
    if (approvalInFlight.current) return;
    approvalInFlight.current = true;
    const mutation = kind === 'approve' ? approveMutation : denyMutation;
    mutation.mutate(
      { runId: detail.id, approvalId: item.id },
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
      {runIsError ? (
        <ErrorState error={runError} title="刷新失败，内容仍是上次结果" onRetry={onRetryRun} />
      ) : null}

      {failed && detail.error ? (
        <div
          role="alert"
          className="flex items-start gap-3 rounded-item border border-line bg-danger-soft px-4 py-3"
        >
          <CircleAlert className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-fg">运行{runStatusLabel[detail.status]}</div>
            <pre className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere] font-mono text-xs leading-5 text-muted-foreground">
              {detail.error}
            </pre>
          </div>
          <CopyButton value={detail.error} label="复制错误" />
        </div>
      ) : null}

      {approvalsError ? <ErrorState error={approvalsError} onRetry={onRetryApprovals} /> : null}

      {questionsError ? (
        <ErrorState
          title="提问状态没有加载出来"
          error={questionsError}
          onRetry={onRetryQuestions}
        />
      ) : null}

      {pending.length > 0 || denied.length > 0 ? (
        <div
          role={detail.status === 'running' && pending.length > 0 ? 'alert' : undefined}
          className="flex min-w-0 flex-col gap-2 rounded-item border border-line bg-warning-soft px-4 py-2.5"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <CircleAlert className="size-4 shrink-0 text-warning" aria-hidden="true" />
            <span className="min-w-0 [overflow-wrap:anywhere] text-xs text-fg">
              {pending.length > 0
                ? detail.status === 'running'
                  ? `有 ${pending.length} 个工具待审批；请查看各项是否仍在等待。`
                  : '已结束运行的未批准请求不再生效，重新运行会重新请求批准。'
                : `已拒绝 ${denied.length} 个工具调用。`}
            </span>
          </div>
          {detail.status === 'running' && pending.length > 0 ? (
            <div className="flex min-w-0 flex-col gap-2 border-t border-line pt-2">
              {pending.map((item) => {
                const target = `${item.serverName ?? item.serverId} / ${item.toolName}`;
                const deciding = approveMutation.isPending || denyMutation.isPending;
                const approving =
                  approveMutation.isPending && approveMutation.variables?.approvalId === item.id;
                const denying =
                  denyMutation.isPending && denyMutation.variables?.approvalId === item.id;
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
                    {canApprove && item.waiting ? (
                      <div className="flex shrink-0 items-center gap-1.5">
                        <Button
                          size="sm"
                          disabled={deciding}
                          aria-busy={approving}
                          aria-label={`批准 ${target}`}
                          data-agent-confirm={`批准 ${target} 的工具调用`}
                          onClick={() => decide('approve', item)}
                        >
                          {approving ? '批准中…' : '批准'}
                        </Button>
                        <Button
                          size="sm"
                          variant="destructive"
                          disabled={deciding}
                          aria-busy={denying}
                          aria-label={`拒绝 ${target}`}
                          data-agent-confirm={`拒绝 ${target} 的工具调用`}
                          onClick={() => decide('deny', item)}
                        >
                          {denying ? '拒绝中…' : '拒绝'}
                        </Button>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
          {denied.length > 0 ? (
            <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-line pt-2">
              {denied.map((item) => (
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

      {orphanQuestions.length > 0 ? (
        <div className="flex flex-col gap-3">
          {orphanQuestions.map((question) => (
            <RunQuestionCard
              key={question.requestId}
              question={question}
              live={cancellable && canAnswer}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}
