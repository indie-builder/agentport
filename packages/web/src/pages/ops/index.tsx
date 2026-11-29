import type { Schedule, ScheduleRun } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { Clock, History, Lock, Pencil, Plus, Trash2 } from 'lucide-react';
import { useRef, useState } from 'react';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import { DialogShell } from '../../components/dialog-shell.js';
import {
  ActionConfirm,
  EntityCard,
  DataView as ListDataView,
  ListStateBoundary,
  useActionConfirm,
} from '../../components/list-scaffold.js';
import { Page, PageBody, PageHeader, PageSection, PageTopbar } from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import { RunStatusBadge } from '../../components/run/run-status-badge.js';
import { Button } from '../../components/ui/button.js';
import { Dialog } from '../../components/ui/dialog.js';
import { Switch } from '../../components/ui/switch.js';
import { type ListView, ViewToggle } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import { guardedOpenChange, useDialogClose } from '../../lib/dialog-guard.js';
import {
  formatCost,
  formatDuration,
  formatRelative,
  formatZonedDateTime,
} from '../../lib/format.js';
import {
  meQuery,
  useDeleteSchedule,
  useExperts,
  useRetryScheduleRun,
  useScheduleRuns,
  useSchedules,
  useToggleSchedule,
} from '../../lib/queries.js';
import { patchSearch } from '../../lib/search.js';
import { col } from '../../lib/table-columns.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { ScheduleDialog } from './schedule-dialog.js';

const nextDueText = (s: Schedule) =>
  s.enabled || s.nextDueAt ? formatZonedDateTime(s.nextDueAt, s.timezone) : '未安排';

function ScheduleRunsDialog({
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

  const columns: DataColumn<ScheduleRun>[] = [
    {
      id: 'status',
      header: '状态',
      cell: (r) => <RunStatusBadge status={r.status} />,
    },
    {
      id: 'startedAt',
      header: '开始时间',
      cell: (r) => (
        <span className="text-xs tabular-nums text-muted-foreground">
          {formatZonedDateTime(r.startedAt ?? r.createdAt, schedule.timezone)}
          {r.startedAt ? null : <span className="ml-1 text-2xs">创建</span>}
        </span>
      ),
    },
    {
      id: 'endedAt',
      header: '结束时间',
      cell: (r) => (
        <span className="text-xs tabular-nums text-muted-foreground">
          {formatZonedDateTime(r.endedAt, schedule.timezone)}
        </span>
      ),
    },
    {
      id: 'latency',
      header: '耗时',
      cell: (r) => (
        <span className="text-xs tabular-nums text-muted-foreground">
          {formatDuration(r.latencyMs)}
          {r.costUsd !== null ? (
            <span className="block text-2xs">{formatCost(r.costUsd)}</span>
          ) : null}
        </span>
      ),
    },
    {
      id: 'error',
      header: '失败原因',
      width: '32%',
      cell: (r) => (
        <span className="text-xs text-muted-foreground">
          <span className="block max-w-64 truncate" title={r.error ?? undefined}>
            {r.error ?? '—'}
          </span>
          {r.errorKind !== null ? <span className="block text-2xs">{r.errorKind}</span> : null}
        </span>
      ),
    },
    col.actions<ScheduleRun>(
      (r) => (
        <>
          {canManage && schedule.enabled && (r.status === 'failed' || r.status === 'timeout') ? (
            <Button
              variant="outline"
              size="sm"
              disabled={retry.isPending}
              aria-label={`重试 ${r.id}`}
              onClick={() =>
                retry.mutate(r.id, {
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
            params={{ runId: r.id }}
            search={{ backTo: location.href }}
            className="text-xs text-link underline underline-offset-2"
          >
            查看
          </Link>
        </>
      ),
      { width: '120px' },
    ),
  ];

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
          <DataTable
            rows={items}
            columns={columns}
            rowKey={(r) => r.id}
            label={`${schedule.name} 的执行历史`}
            hideRowCount
          />
        </ListStateBoundary>
      </DialogShell>
    </Dialog>
  );
}

export function SchedulesPage() {
  const navigate = useNavigate();
  const search = useSearch({ from: '/_shell/schedules' });
  const view: ListView = search.view ?? 'cards';
  const setView = (next: ListView) =>
    void navigate({ to: '/schedules', search: patchSearch(search, { view: next }), replace: true });
  const schedules = useSchedules();
  const agents = useExperts();
  const me = useQuery(meQuery);
  const canManage = can(me.data, 'schedules.manage');
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Schedule | null>(null);
  const [historyOf, setHistoryOf] = useState<Schedule | null>(null);
  const createButtonRef = useRef<HTMLButtonElement>(null);
  const toggle = useToggleSchedule();
  const remove = useDeleteSchedule();

  const deleteConfirm = useActionConfirm<Schedule>(async (target) => {
    await remove.mutateAsync(target.id);
    toastSuccess('定时任务已删除');
  });

  const items = schedules.data?.pages.flatMap((page) => page.items) ?? [];
  const rowBusy = toggle.isPending || remove.isPending || !canManage;

  const renderToggle = (s: Schedule) => (
    <Switch
      size="sm"
      checked={s.enabled}
      disabled={rowBusy}
      aria-label={`${s.enabled ? '暂停' : '启用'} ${s.name}`}
      onCheckedChange={(enabled) => {
        if (!rowBusy)
          toggle.mutate(
            { id: s.id, enabled },
            {
              onSuccess: (_s, vars) =>
                toastSuccess(vars.enabled ? '定时任务已启用' : '定时任务已暂停'),
              onError: toastError,
            },
          );
      }}
    />
  );

  const renderActions = (s: Schedule) => (
    <>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={`执行历史 ${s.name}`}
        onClick={() => setHistoryOf(s)}
      >
        <History />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={`编辑 ${s.name}`}
        disabled={rowBusy}
        onClick={() => !rowBusy && setEditing(s)}
      >
        <Pencil />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={`删除 ${s.name}`}
        disabled={rowBusy}
        onClick={() => !rowBusy && deleteConfirm.ask(s)}
      >
        <Trash2 />
      </Button>
    </>
  );

  const scheduleColumns: DataColumn<Schedule>[] = [
    {
      id: 'name',
      header: '名称',
      sortValue: (s) => s.name,
      cell: (s) => (
        <div className="min-w-0">
          <span className="block truncate text-sm font-medium text-fg">{s.name}</span>
          <span className="block truncate text-xs text-muted-foreground">
            {s.agentName ?? '已删除的专家'}
          </span>
        </div>
      ),
    },
    col.text<Schedule>('plan', '执行计划', (s) => `${s.description}（${s.timezone}）`, {
      muted: true,
    }),
    col.text<Schedule>('next', '下次触发', nextDueText, { muted: true }),
    col.date<Schedule>('last', '上次触发', (s) => s.lastRunAt, { mode: 'relative' }),
    col.actions<Schedule>(
      (s) => (
        <>
          {renderToggle(s)}
          {renderActions(s)}
        </>
      ),
      { width: '132px' },
    ),
  ];

  return (
    <Page>
      <PageTopbar>
        <PageHeader
          title="定时任务"
          {...(items.length > 0
            ? {
                description: schedules.hasNextPage
                  ? `已加载 ${items.length} 个定时任务`
                  : `共 ${items.length} 个定时任务`,
              }
            : {})}
          actions={
            <>
              {items.length > 0 ? <ViewToggle value={view} onChange={setView} /> : null}
              {canManage ? (
                <Button ref={createButtonRef} onClick={() => setCreating(true)}>
                  <Plus data-icon="inline-start" aria-hidden="true" /> 新建定时任务
                </Button>
              ) : null}
            </>
          }
        />
      </PageTopbar>

      <PageBody>
        <PageSection divided={false}>
          <ListDataView
            view={view}
            items={items}
            itemKey={(s) => s.id}
            label="定时任务列表"
            isLoading={schedules.isPending}
            error={!schedules.data ? schedules.error : undefined}
            refreshError={schedules.data ? schedules.error : undefined}
            refreshErrorTitle="刷新失败，已保留上次列表"
            onRetry={() => void schedules.refetch()}
            loadingRows={3}
            isEmpty={Boolean(schedules.data) && items.length === 0}
            empty={{
              scale: 'page',
              specimen: 'schedules',
              title: '还没有定时任务',
              description: '按计划自动触发专家运行，结果会沉淀到运行记录。',
              action: canManage ? (
                <Button onClick={() => setCreating(true)}>
                  <Plus data-icon="inline-start" aria-hidden="true" /> 新建定时任务
                </Button>
              ) : undefined,
              footer: !canManage ? (
                <span className="inline-flex items-center gap-1.5">
                  <Lock aria-hidden="true" /> 当前账户没有管理定时任务的权限，请联系管理员配置。
                </span>
              ) : undefined,
            }}
            columns={scheduleColumns}
            hideRowCount
            pagination={{
              className: 'pt-2',
              query: schedules,
              errorVariant: 'note',
              errorTitle: '更多定时任务没有加载出来',
            }}
            renderCard={(s) => (
              <EntityCard
                hover="shadow"
                title={s.name}
                subtitle={s.agentName ?? '已删除的专家'}
                action={renderToggle(s)}
                footer={renderActions(s)}
              >
                <RecordRows
                  rows={[
                    { label: '执行计划', value: `${s.description}（${s.timezone}）` },
                    { label: '下次触发', value: nextDueText(s) },
                    { label: '上次触发', value: formatRelative(s.lastRunAt) },
                  ]}
                />
              </EntityCard>
            )}
          />
        </PageSection>
      </PageBody>

      {creating || editing ? (
        <ScheduleDialog
          {...(editing ? { schedule: editing } : {})}
          agents={agents.data ?? []}
          agentsError={agents.isError ? agents.error : null}
          onRetryAgents={() => void agents.refetch()}
          onClose={() => {
            setCreating(false);
            setEditing(null);
          }}
        />
      ) : null}
      {historyOf ? (
        <ScheduleRunsDialog
          schedule={historyOf}
          canManage={canManage}
          onClose={() => setHistoryOf(null)}
        />
      ) : null}
      <ActionConfirm
        state={deleteConfirm}
        title="删除定时任务"
        description={(s) => `将删除「${s.name}」，之后不再按计划自动运行。`}
      />
    </Page>
  );
}
