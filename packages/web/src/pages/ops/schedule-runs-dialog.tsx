import type { Schedule } from '@agentport/shared';
import { Link, useLocation } from '@tanstack/react-router';
import { Clock } from 'lucide-react';
import { DialogShell } from '../../components/dialog-shell.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { RunStatusBadge } from '../../components/run/run-status-badge.js';
import { Button } from '../../components/ui/button.js';
import { Dialog } from '../../components/ui/dialog.js';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../../components/ui/table.js';
import { guardedOpenChange, useDialogClose } from '../../lib/dialog-guard.js';
import { formatCost, formatDuration, formatZonedDateTime } from '../../lib/format.js';
import { useRetryScheduleRun, useScheduleRuns } from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';

export function ScheduleRunsDialog({
  schedule,
  canManage,
  onClose: onClosed,
}: {
  schedule: Schedule;
  canManage: boolean;
  onClose: () => void;
}) {
  const dialog = useDialogClose(onClosed);
  const location = useLocation();
  const runs = useScheduleRuns(schedule.id);
  const retry = useRetryScheduleRun(schedule.id);
  const items = runs.data ?? [];

  return (
    <Dialog
      open={dialog.open}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      onOpenChange={guardedOpenChange(false, dialog.close)}
    >
      <DialogShell
        title="执行历史"
        description={`${schedule.name} · ${schedule.description}（${schedule.timezone}）`}
        className="max-w-215 sm:max-w-215"
      >
        <ListStateBoundary
          isLoading={runs.isPending}
          error={runs.error}
          onRetry={() => void runs.refetch()}
          loadingRows={3}
          isEmpty={runs.isSuccess && items.length === 0}
          empty={{
            scale: 'inline',
            icon: <Clock aria-hidden="true" />,
            title: '还没有触发执行过',
            description: '到达下一次计划时间后，运行记录会显示在这里。',
          }}
        >
          <div className="overflow-x-auto">
            <Table>
              <caption className="sr-only">{schedule.name} 的执行历史</caption>
              <TableHeader>
                <TableRow>
                  <TableHead scope="col">状态</TableHead>
                  <TableHead scope="col">开始时间</TableHead>
                  <TableHead scope="col">结束时间</TableHead>
                  <TableHead scope="col">耗时</TableHead>
                  <TableHead scope="col" className="w-[32%]">
                    失败原因
                  </TableHead>
                  <TableHead scope="col" className="text-right">
                    <span className="sr-only">操作</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {items.map((run) => {
                  const retryable =
                    canManage &&
                    schedule.enabled &&
                    (run.status === 'failed' || run.status === 'timeout');
                  return (
                    <TableRow key={run.id}>
                      <TableCell>
                        <RunStatusBadge status={run.status} />
                      </TableCell>
                      <TableCell className="text-xs tabular-nums text-muted-foreground">
                        {formatZonedDateTime(run.startedAt ?? run.createdAt, schedule.timezone)}
                        {run.startedAt ? null : <span className="ml-1 text-2xs">创建</span>}
                      </TableCell>
                      <TableCell className="text-xs tabular-nums text-muted-foreground">
                        {formatZonedDateTime(run.endedAt, schedule.timezone)}
                      </TableCell>
                      <TableCell className="text-xs tabular-nums text-muted-foreground">
                        {formatDuration(run.latencyMs)}
                        {run.costUsd !== null ? (
                          <span className="block text-2xs">{formatCost(run.costUsd)}</span>
                        ) : null}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        <span className="block max-w-64 truncate" title={run.error ?? undefined}>
                          {run.error ?? '—'}
                        </span>
                        {run.errorKind !== null ? (
                          <span className="block text-2xs">{run.errorKind}</span>
                        ) : null}
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center justify-end gap-2">
                          {retryable ? (
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={retry.isPending}
                              aria-label={`重试 ${run.id}`}
                              onClick={() =>
                                retry.mutate(run.id, {
                                  onSuccess: () => toastSuccess('已重新排队执行'),
                                  onError: toastError,
                                })
                              }
                            >
                              重试
                            </Button>
                          ) : null}
                          <Link
                            to="/runs/$runId"
                            params={{ runId: run.id }}
                            search={{ backTo: location.href }}
                            className="text-xs text-link underline underline-offset-2"
                          >
                            查看
                          </Link>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        </ListStateBoundary>
      </DialogShell>
    </Dialog>
  );
}
