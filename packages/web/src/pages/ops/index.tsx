import type { Schedule } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { History, Lock, Pencil, Plus, Trash2 } from 'lucide-react';
import { useRef, useState } from 'react';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { Page, PageBody, PageHeader, PageSection, PageTopbar } from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import { Button } from '../../components/ui/button.js';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '../../components/ui/card.js';
import { Switch } from '../../components/ui/switch.js';
import { type ListView, ViewToggle } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import { formatRelative, formatZonedDateTime } from '../../lib/format.js';
import {
  meQuery,
  useDeleteSchedule,
  useExperts,
  useSchedules,
  useToggleSchedule,
} from '../../lib/queries.js';
import { col } from '../../lib/table-columns.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { ScheduleDialog } from './schedule-dialog.js';
import { ScheduleRunsDialog } from './schedule-runs-dialog.js';

function nextDueText(s: Schedule) {
  return s.enabled || s.nextDueAt ? formatZonedDateTime(s.nextDueAt, s.timezone) : '未安排';
}

export function SchedulesPage() {
  const navigate = useNavigate();
  const search = useSearch({ from: '/_shell/schedules' });
  const view: ListView = search.view ?? 'cards';
  const setView = (next: ListView) => {
    void navigate({ to: '/schedules', search: { ...search, view: next }, replace: true });
  };
  const schedules = useSchedules();
  const agents = useExperts();
  const me = useQuery(meQuery);
  const canManage = can(me.data, 'schedules.manage');
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Schedule | null>(null);
  const [deleting, setDeleting] = useState<Schedule | null>(null);
  const [historyOf, setHistoryOf] = useState<Schedule | null>(null);
  const createButtonRef = useRef<HTMLButtonElement>(null);
  const deletedRef = useRef(false);
  const toggle = useToggleSchedule();
  const remove = useDeleteSchedule();

  const items = schedules.data?.pages.flatMap((page) => page.items) ?? [];
  const rowBusy = toggle.isPending || remove.isPending || !canManage;

  const toggleSchedule = (id: string, enabled: boolean) => {
    if (rowBusy) return;
    toggle.mutate(
      { id, enabled },
      {
        onSuccess: (_s, vars) => toastSuccess(vars.enabled ? '定时任务已启用' : '定时任务已暂停'),
        onError: toastError,
      },
    );
  };

  const renderToggle = (s: Schedule) => (
    <Switch
      size="sm"
      checked={s.enabled}
      disabled={rowBusy}
      aria-label={`${s.enabled ? '暂停' : '启用'} ${s.name}`}
      onCheckedChange={(enabled) => toggleSchedule(s.id, enabled)}
    />
  );

  const renderActionButtons = (s: Schedule) => (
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
        onClick={() => {
          if (rowBusy) return;
          deletedRef.current = false;
          setDeleting(s);
        }}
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
          {renderActionButtons(s)}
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
        <ListStateBoundary
          isLoading={schedules.isPending}
          error={!schedules.data ? schedules.error : undefined}
          refreshError={schedules.data ? schedules.error : undefined}
          refreshErrorTitle="刷新失败，已保留上次列表"
          onRetry={() => void schedules.refetch()}
          loadingRows={3}
          loadingLayout={view === 'cards' ? 'cards' : 'rows'}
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
        >
          {view === 'cards' ? (
            <ul
              aria-label="定时任务列表"
              className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,256px),1fr))] gap-4 pt-2"
            >
              {items.map((schedule) => (
                <li key={schedule.id} className="min-w-0">
                  <Card size="sm" className="h-full">
                    <CardHeader>
                      <CardTitle className="min-w-0">
                        <h2 className="truncate" title={schedule.name}>
                          {schedule.name}
                        </h2>
                      </CardTitle>
                      <CardDescription
                        className="truncate text-xs"
                        title={schedule.agentName ?? '已删除的专家'}
                      >
                        {schedule.agentName ?? '已删除的专家'}
                      </CardDescription>
                      <CardAction>{renderToggle(schedule)}</CardAction>
                    </CardHeader>
                    <CardContent>
                      <RecordRows
                        rows={[
                          {
                            label: '执行计划',
                            value: `${schedule.description}（${schedule.timezone}）`,
                          },
                          { label: '下次触发', value: nextDueText(schedule) },
                          { label: '上次触发', value: formatRelative(schedule.lastRunAt) },
                        ]}
                      />
                    </CardContent>
                    <CardFooter className="justify-end gap-1.5">
                      {renderActionButtons(schedule)}
                    </CardFooter>
                  </Card>
                </li>
              ))}
            </ul>
          ) : (
            <PageSection divided={false}>
              <DataTable
                rows={items}
                rowKey={(s) => s.id}
                label="定时任务列表"
                hideRowCount
                columns={scheduleColumns}
              />
            </PageSection>
          )}
          <CursorListFooter
            className="pt-2"
            query={schedules}
            errorVariant="note"
            errorTitle="更多定时任务没有加载出来"
          />
        </ListStateBoundary>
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
      {deleting ? (
        <ConfirmDialog
          open
          title="删除定时任务"
          description={`将删除「${deleting.name}」，之后不再按计划自动运行。`}
          onClose={() => setDeleting(null)}
          finalFocus={() => (deletedRef.current ? createButtonRef.current : null)}
          onConfirm={async () => {
            await remove.mutateAsync(deleting.id);
            deletedRef.current = true;
            toastSuccess('定时任务已删除');
          }}
        />
      ) : null}
    </Page>
  );
}
