import { CHANNEL_MAX_WAKE_AGENTS } from '@agentport/shared';
import {
  ArrowRightLeft,
  CircleStop,
  Megaphone,
  ShieldAlert,
  SquareArrowOutUpRight,
} from 'lucide-react';
import { RunQuestionCard } from '../../components/run/run-question.js';
import { Button } from '../../components/ui/button.js';
import type { ChannelApproval } from '../../lib/api.js';
import { shortId } from '../../lib/format.js';
import {
  type useApproveChannelApproval,
  useChannelRunQuestions,
  type useDenyChannelApproval,
  useRespondToChannelQuestion,
  type useStopChannelRun,
} from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';

function formatArgumentValue(value: unknown): string {
  if (typeof value === 'string') return value === '' ? '""' : value;
  if (value === null || typeof value !== 'object') return String(value);
  return JSON.stringify(value);
}

export function NotifyAllBar({
  autoWakeCount,
  notifyAll,
  wakeLimitExceeded,
  notifyLimitExceeded,
  notifyTargetCount,
  onToggle,
}: {
  autoWakeCount: number;
  notifyAll: boolean;
  wakeLimitExceeded: boolean;
  notifyLimitExceeded: boolean;
  notifyTargetCount: number;
  onToggle: () => void;
}) {
  return (
    <div className="mx-auto flex w-full max-w-220 shrink-0 flex-wrap items-center gap-2 px-6">
      <Button
        variant={notifyAll ? 'secondary' : 'outline'}
        size="sm"
        aria-pressed={notifyAll}
        disabled={wakeLimitExceeded}
        onClick={onToggle}
      >
        <Megaphone aria-hidden="true" />
        通知全部（{autoWakeCount}）
      </Button>
      {wakeLimitExceeded ? (
        <span className="text-xs text-warning">
          超过单次上限 {CHANNEL_MAX_WAKE_AGENTS} 个，请在频道设置中调整
        </span>
      ) : notifyAll && notifyLimitExceeded ? (
        <span className="text-xs text-warning">
          将唤醒 {notifyTargetCount} 个，超过单次上限 {CHANNEL_MAX_WAKE_AGENTS} 个
        </span>
      ) : notifyAll ? (
        <span className="text-xs text-muted-foreground">将唤醒 {notifyTargetCount} 个智能体</span>
      ) : null}
    </div>
  );
}

export function ChannelRunControls({
  channelId,
  runId,
  active,
  canStop,
  canApprove,
  canAnswer,
  canHandoff,
  approvals,
  stop,
  approve,
  deny,
  onOpenRun,
  onHandoff,
}: {
  channelId: string;
  runId: string;
  active: boolean;
  canStop: boolean;
  canApprove: boolean;
  canAnswer: boolean;
  canHandoff: boolean;
  approvals: readonly ChannelApproval[];
  stop: ReturnType<typeof useStopChannelRun>;
  approve: ReturnType<typeof useApproveChannelApproval>;
  deny: ReturnType<typeof useDenyChannelApproval>;
  onOpenRun: (runId: string) => void;
  onHandoff: () => void;
}) {
  const pendingApprovals = approvals.filter((approval) => approval.runId === runId);

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          aria-label={`查看运行 ${shortId(runId)}`}
          onClick={() => onOpenRun(runId)}
        >
          <SquareArrowOutUpRight aria-hidden="true" />
          查看运行
        </Button>
        {canHandoff ? (
          <Button variant="outline" size="sm" onClick={onHandoff}>
            <ArrowRightLeft aria-hidden="true" />
            交接
          </Button>
        ) : null}
        {active && canStop ? (
          <Button
            variant="outline"
            size="sm"
            disabled={stop.isPending && stop.variables === runId}
            aria-busy={stop.isPending && stop.variables === runId}
            onClick={() => stop.mutate(runId, { onError: (error) => toastError(error) })}
          >
            <CircleStop aria-hidden="true" />
            停止
          </Button>
        ) : null}
        {pendingApprovals.map((approval) => {
          const isPending = active && approval.approvedAt === null;
          const deciding =
            (approve.isPending && approve.variables === approval.id) ||
            (deny.isPending && deny.variables === approval.id);
          const argumentEntries = approval.argumentsSummary
            ? Object.entries(approval.argumentsSummary)
            : [];
          const targetName = `${approval.serverName ?? approval.serverId} · ${approval.toolName}`;
          const confirmTarget = `${approval.serverName ?? approval.serverId} / ${approval.toolName}`;
          return (
            <div
              key={approval.id}
              data-hover="shadow"
              className="cds-card-surface flex min-w-0 flex-wrap items-center gap-2 rounded-card bg-surface px-3 py-2 text-sm"
            >
              <ShieldAlert className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
              {isPending ? (
                <span className="shrink-0 rounded-full bg-warning-soft px-2 py-0.5 text-xs font-medium text-warning">
                  等待授权
                </span>
              ) : null}
              <span className="min-w-0 break-words text-fg">需要批准：{targetName}</span>
              {canApprove && approval.approvedAt === null ? (
                <>
                  <Button
                    size="sm"
                    variant="destructive"
                    disabled={deciding}
                    aria-busy={deny.isPending && deny.variables === approval.id}
                    data-agent-confirm={`拒绝 ${confirmTarget} 的工具调用`}
                    onClick={() =>
                      deny.mutate(approval.id, {
                        onSuccess: () => toastSuccess('已拒绝'),
                        onError: (error) => toastError(error),
                      })
                    }
                  >
                    拒绝
                  </Button>
                  <Button
                    size="sm"
                    variant="default"
                    disabled={deciding}
                    aria-busy={approve.isPending && approve.variables === approval.id}
                    data-agent-confirm={`批准 ${confirmTarget} 的工具调用`}
                    onClick={() =>
                      approve.mutate(approval.id, {
                        onSuccess: () => toastSuccess('已批准'),
                        onError: (error) => toastError(error),
                      })
                    }
                  >
                    批准
                  </Button>
                </>
              ) : null}
              {argumentEntries.length > 0 ? (
                <>
                  <p className="w-full text-xs text-muted-foreground">
                    本轮调用参数；批准后该工具的全部调用均放行
                  </p>
                  <dl
                    aria-label="工具调用参数"
                    className="grid min-w-0 basis-full grid-cols-[96px_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2 text-sm"
                  >
                    {argumentEntries.map(([key, value]) => (
                      <div key={key} className="contents">
                        <dt className="min-w-0 break-words text-muted-foreground">{key}</dt>
                        <dd className="min-w-0 break-words font-mono text-xs text-fg [overflow-wrap:anywhere]">
                          {formatArgumentValue(value)}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </>
              ) : null}
            </div>
          );
        })}
      </div>
      {active ? (
        <ActiveChannelRunQuestions channelId={channelId} runId={runId} canAnswer={canAnswer} />
      ) : null}
    </div>
  );
}

function ActiveChannelRunQuestions({
  channelId,
  runId,
  canAnswer,
}: {
  channelId: string;
  runId: string;
  canAnswer: boolean;
}) {
  const questions = useChannelRunQuestions(channelId, runId, true);
  const respond = useRespondToChannelQuestion(channelId);
  if (questions.isError && questions.data === undefined) {
    return (
      <p role="alert" className="text-xs text-danger">
        提问状态没有加载出来。
      </p>
    );
  }
  const pending = (questions.data?.items ?? []).filter((question) => question.status === 'pending');
  if (pending.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {pending.map((question) => (
        <RunQuestionCard
          key={question.requestId}
          question={question}
          live={canAnswer}
          respond={respond}
          readOnlyNote="由运行发起者或频道管理员回答。"
        />
      ))}
    </div>
  );
}
