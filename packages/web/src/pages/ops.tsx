import type { Schedule, ScheduleRun } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import * as I from 'lucide-react';
import { type ReactNode, useRef, useState } from 'react';

import {
  col,
  CrudCollection,
  RowActionsMenu,
  RowActionTrigger,
  useRowActionsMenu,
} from '../components/crud-collection.js';
import { type DataColumn, DataTable } from '../components/data-table.js';
import { useInspector } from '../components/detail-inspector.js';
import { PageNote } from '../components/page.js';
import { RunStatusBadge } from '../components/run/run-status-badge.js';
import * as S from '../components/states.js';
import { Button } from '../components/ui/button.js';
import { defined } from '../components/ui/part-class.js';
import { Switch } from '../components/ui/switch.js';
import type { ListView } from '../components/view-toggle.js';
import { can } from '../lib/access.js';
import { errorMessage } from '../lib/api.js';
import * as fmt from '../lib/format.js';
import * as Q from '../lib/queries.js';
import { toast, toastError, toastSuccess } from '../lib/toast.js';
import { ScheduleDialog } from './ops/schedule-dialog.js';

const OUT_SM = { variant: 'outline', size: 'sm' } as const;
const muted = (v: ReactNode, tab?: boolean) => (
  <span className={`text-xs text-muted-foreground${tab ? ' tabular-nums' : ''}`}>{v}</span>
);
const sc = <T,>(
  id: string,
  header: string,
  width: string,
  cell: (r: T) => ReactNode,
  f = '',
  sortValue?: (r: T) => string | number | null,
): DataColumn<T> =>
  col(id, header, cell, {
    width,
    ...defined({ sortValue }),
    ...(f.includes('l') && { locked: true }),
    ...(f.includes('n') && { numeric: true }),
    ...(f.includes('e') && { align: 'end' as const }),
  });

const nameCell = (s: Schedule) => (
  <div className="min-w-0">
    <span className="block truncate font-medium text-fg">{s.name}</span>
    <span className="block truncate text-xs text-muted-foreground">{s.agentName ?? '已删除的专家'}</span>
  </div>
);
const BASE_COLS: DataColumn<Schedule>[] = [
  sc('name', '名称', 'minmax(180px,2fr)', nameCell, 'l', (s) => s.name),
  sc('plan', '执行计划', 'minmax(140px,1.2fr)', (s) => muted(`${s.description}（${s.timezone}）`)),
  sc(
    'nextDue',
    '下次触发',
    '156px',
    (s) => muted(s.enabled || s.nextDueAt ? fmt.formatZonedDateTime(s.nextDueAt, s.timezone) : '未安排', true),
    'n',
  ),
  sc('lastRun', '上次触发', '120px', (s) => muted(fmt.formatRelative(s.lastRunAt))),
];

export function SchedulesPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const search = useSearch({ from: '/_shell/schedules' });
  const view: ListView = search.view ?? 'cards';
  const schedules = Q.useSchedules();
  const agents = Q.useExperts();
  const toggle = Q.useToggleSchedule();
  const remove = Q.useDeleteSchedule();
  const runNow = Q.useRunScheduleNow();
  const canManage = can(useQuery(Q.meQuery).data, 'schedules.manage');
  const [dialog, setDialog] = useState<'create' | Schedule | null>(null);
  const [deleting, setDeleting] = useState<Schedule | null>(null);
  const runsInsp = useInspector<Schedule>();
  const rowMenu = useRowActionsMenu<Schedule>();
  const rowTriggerRef = useRef<HTMLElement | null>(null);
  const createBtnRef = useRef<HTMLButtonElement>(null);

  const items = schedules.data?.pages.flatMap((p) => p.items) ?? [];
  const rowBusy = toggle.isPending || remove.isPending || !canManage;
  const toggleSw = (s: Schedule) => (
    <Switch
      size="sm"
      checked={s.enabled}
      disabled={rowBusy}
      aria-label={`${s.enabled ? '暂停' : '启用'} ${s.name}`}
      onCheckedChange={(enabled) =>
        !rowBusy &&
        toggle.mutate(
          { id: s.id, enabled },
          { onSuccess: (_, v) => toastSuccess(v.enabled ? '定时任务已启用' : '定时任务已暂停'), onError: toastError },
        )
      }
    />
  );
  const triggerNow = (s: Schedule) => {
    if (!canManage || (runNow.isPending && runNow.variables === s.id)) return;
    runNow.mutate(s.id, {
      onSuccess: ({ runId }) => {
        toast.success(`已触发「${s.name}」立即执行`, {
          duration: 6000,
          action: {
            label: '查看运行',
            onAction: () =>
              void navigate({
                to: '/runs/$runId',
                params: { runId },
                search: { backTo: location.href },
              }),
          },
        });
      },
      onError: toastError,
    });
  };
  const actions = (s: Schedule, withSw: boolean) => {
    const runningNow = runNow.isPending && runNow.variables === s.id;
    return (
      <div className="ml-auto flex items-center justify-end gap-1.5">
        {withSw && toggleSw(s)}
        {canManage && (
          <Button
            variant={withSw ? 'ghost' : 'outline'}
            size={withSw ? 'icon-sm' : 'sm'}
            aria-label={`立即执行 ${s.name}`}
            disabled={rowBusy || runningNow}
            onClick={() => triggerNow(s)}
          >
            <I.Play aria-hidden="true" />
            {!withSw && '立即执行'}
          </Button>
        )}
        <RowActionTrigger
          menu={rowMenu}
          row={s}
          label={`操作 ${s.name}`}
          onTrigger={(el) => {
            rowTriggerRef.current = el;
          }}
        />
      </div>
    );
  };
  const createBtn = canManage ? (
    <Button ref={createBtnRef} onClick={() => setDialog('create')}>
      <I.Plus data-icon="inline-start" aria-hidden="true" /> 新建定时任务
    </Button>
  ) : undefined;

  return (
    <CrudCollection
      title="定时任务"
      count={items.length}
      countLabel="个定时任务"
      countPartial={schedules.hasNextPage}
      headerActions={createBtn}
      rows={items}
      rowKey={(s) => s.id}
      rowLabel={(s) => s.name}
      columns={[...BASE_COLS, sc<Schedule>('actions', '操作', '128px', (s) => actions(s, true), 'le')]}
      tableLabel="定时任务列表"
      view={view}
      onViewChange={(v) => void navigate({ to: '/schedules', search: { ...search, view: v }, replace: true })}
      loadingRows={3}
      status={schedules.status}
      error={schedules.error}
      onRetry={() => void schedules.refetch()}
      beforeContent={
        schedules.isError && schedules.data ? (
          <PageNote
            tone="danger"
            title="刷新失败，已保留上次列表"
            description={errorMessage(schedules.error)}
            action={
              <Button {...OUT_SM} onClick={() => void schedules.refetch()}>
                重试
              </Button>
            }
          />
        ) : null
      }
      card={{
        hover: 'shadow',
        title: (s) => s.name,
        subtitle: (s) => s.agentName ?? '已删除的专家',
        actions: toggleSw,
        footer: (s) => actions(s, false),
      }}
      empty={{
        variant: 'stage',
        scale: 'page',
        specimen: 'schedules',
        title: '还没有定时任务',
        description: '按计划自动触发专家运行，结果会沉淀到运行记录。',
        action: canManage ? (
          <Button variant="outline" size="sm" onClick={() => setDialog('create')}>
            <I.Plus data-icon="inline-start" aria-hidden="true" /> 新建定时任务
          </Button>
        ) : undefined,
        footer: canManage ? undefined : (
          <span className="inline-flex items-center gap-1.5">
            <I.Lock className="size-3.5" aria-hidden="true" />
            当前账户没有管理定时任务的权限，请联系管理员配置。
          </span>
        ),
      }}
      cursorFooter={{
        className: 'pt-2',
        query: schedules,
        errorVariant: 'note',
        errorTitle: '更多定时任务没有加载出来',
      }}
      inspector={{
        item: runsInsp.item,
        onClose: runsInsp.close,
        triggerRef: runsInsp.triggerRef,
        size: 'lg',
        title: '执行历史',
        description: (s) => `${s.name} · ${s.description}（${s.timezone}）`,
        children: (s) => <ScheduleRunsBody schedule={s} canManage={canManage} />,
      }}
      confirm={
        deleting && {
          open: true,
          title: '删除定时任务',
          triggerRef: rowTriggerRef,
          onClose: () => setDeleting(null),
          description: `将删除「${deleting.name}」，之后不再按计划自动运行。`,
          onConfirm: async () => {
            await remove.mutateAsync(deleting.id);
            toastSuccess('定时任务已删除');
          },
        }
      }
      extra={
        <>
          <RowActionsMenu
            menu={rowMenu}
            items={(s) => [
              {
                label: '执行历史',
                icon: I.History,
                onSelect: () => runsInsp.open(s, rowTriggerRef.current ?? createBtnRef.current),
              },
              canManage && {
                label: '编辑',
                icon: I.Pencil,
                disabled: rowBusy,
                onSelect: () => !rowBusy && setDialog(s),
              },
              canManage && {
                label: '删除',
                icon: I.Trash2,
                danger: true,
                separatorBefore: true,
                disabled: rowBusy,
                onSelect: () => !rowBusy && setDeleting(s),
              },
            ]}
          />
          {dialog && (
            <ScheduleDialog
              {...(dialog === 'create' ? {} : { schedule: dialog })}
              agents={agents.data ?? []}
              agentsError={agents.isError ? agents.error : null}
              onRetryAgents={() => void agents.refetch()}
              onClose={() => setDialog(null)}
            />
          )}
        </>
      }
    />
  );
}

function ScheduleRunsBody({ schedule, canManage }: { schedule: Schedule; canManage: boolean }) {
  const location = useLocation();
  const runs = Q.useScheduleRuns(schedule.id);
  const retry = Q.useRetryScheduleRun(schedule.id);
  if (runs.isPending) return <S.LoadingState rows={3} />;
  if (runs.isError) return <S.ErrorState error={runs.error} onRetry={() => void runs.refetch()} />;
  if (!runs.data?.length)
    return (
      <S.EmptyState
        variant="idle"
        scale="inline"
        icon={<I.Clock className="size-4" aria-hidden="true" />}
        title="还没有触发执行过"
        description="到达下一次计划时间后，运行记录会显示在这里。"
      />
    );
  const zdt = (v: string | null) => fmt.formatZonedDateTime(v, schedule.timezone);
  const actCell = (r: ScheduleRun) => (
    <div className="flex items-center justify-end gap-2">
      {canManage && schedule.enabled && (r.status === 'failed' || r.status === 'timeout') && (
        <Button
          {...OUT_SM}
          disabled={retry.isPending}
          aria-label={`重试 ${r.id}`}
          onClick={() => retry.mutate(r.id, { onSuccess: () => toastSuccess('已重新排队执行'), onError: toastError })}
        >
          重试
        </Button>
      )}
      <Link
        to="/runs/$runId"
        params={{ runId: r.id }}
        search={{ backTo: location.href }}
        className="text-xs text-link underline underline-offset-2"
      >
        查看
      </Link>
    </div>
  );
  const cols: DataColumn<ScheduleRun>[] = [
    sc('status', '状态', '84px', (r) => <RunStatusBadge status={r.status} />, 'l'),
    sc('started', '开始时间', '148px', (r) =>
      muted(
        <>
          {zdt(r.startedAt ?? r.createdAt)}
          {!r.startedAt && <span className="ml-1 text-2xs">创建</span>}
        </>,
        true,
      ),
    ),
    sc('ended', '结束时间', '148px', (r) => muted(zdt(r.endedAt), true)),
    sc(
      'latency',
      '耗时',
      '88px',
      (r) =>
        muted(
          <>
            {fmt.formatDuration(r.latencyMs)}
            {r.costUsd !== null && <span className="block text-2xs">{fmt.formatCost(r.costUsd)}</span>}
          </>,
          true,
        ),
      'n',
    ),
    sc('error', '失败原因', 'minmax(140px,1fr)', (r) => (
      <div className="min-w-0 text-xs text-muted-foreground">
        <span className="block truncate" title={r.error ?? undefined}>
          {r.error ?? '—'}
        </span>
        {r.errorKind && <span className="block text-2xs">{r.errorKind}</span>}
      </div>
    )),
    sc('actions', '操作', '108px', actCell, 'le'),
  ];
  return (
    <DataTable
      rows={runs.data}
      columns={cols}
      rowKey={(r) => r.id}
      label={`${schedule.name} 的执行历史`}
      hideRowCount
    />
  );
}
