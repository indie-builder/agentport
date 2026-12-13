import type { KnowledgeJob } from '@agentport/shared';
import { useQueries, useQueryClient } from '@tanstack/react-query';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { Clock, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { ConfirmDialog } from '../../../components/confirm-dialog.js';
import { CursorListFooter } from '../../../components/cursor-list-footer.js';
import {
  Disclosure,
  jobStatusLabel,
  jobStatusTone,
  type KnowledgeCaps,
  sourceStatusLabel,
} from '../../../components/knowledge/knowledge-common.js';
import {
  Collapsible as MotionCollapsible,
  CollapsibleContent as MotionCollapsibleContent,
} from '../../../components/motion-collapsible.js';
import { PageToolbar } from '../../../components/page.js';
import { EmptyState, ErrorState, LoadingState } from '../../../components/states.js';
import { StatusBadge } from '../../../components/status-badge.js';
import { Button } from '../../../components/ui/button.js';
import { Checkbox } from '../../../components/ui/checkbox.js';
import { FieldLabel } from '../../../components/ui/field.js';
import {
  Timeline,
  TimelineConnector,
  TimelineDescription,
  TimelineItem,
  TimelineMarker,
  TimelineTime,
  TimelineTitle,
} from '../../../components/ui/timeline.js';
import type { KnowledgeSource } from '../../../lib/api.js';
import { formatDateTime, formatRelative } from '../../../lib/format.js';
import { knowledgeJobErrorText } from '../../../lib/knowledge-errors.js';
import {
  isMissingJob,
  isTerminalKnowledgeJob,
  knowledgeJobQuery,
  knowledgeKeys,
  useDeleteKnowledgeSource,
  useDrainPages,
  useKnowledgeJobDetail,
  useKnowledgeJobs,
  useKnowledgeSourceRuns,
  useKnowledgeSources,
  useKnowledgeSyncItems,
  useSyncKnowledgeSource,
  useTestKnowledgeSource,
} from '../../../lib/queries.js';
import { toast, toastError, toastSuccess } from '../../../lib/toast.js';
import { provOf, sourceSummary } from './source-connectors.js';
import { SourceDialog } from './source-dialog.js';

const SOURCE_TONE = { active: 'success', auth_error: 'danger', paused: 'outline', disabled: 'outline' } as const;

export function SourcesTab({
  baseId,
  caps,
  sourceId,
  onSelectSource,
  onOpenDocument,
}: {
  baseId: string;
  caps: KnowledgeCaps;
  sourceId: string | undefined;
  onSelectSource: (id: string | undefined) => void;
  onOpenDocument: (id: string) => void;
}) {
  const sources = useKnowledgeSources(baseId);
  useDrainPages(sources);
  const remove = useDeleteKnowledgeSource(baseId);
  const test = useTestKnowledgeSource();
  const sync = useSyncKnowledgeSource(baseId);
  const jobs = useKnowledgeJobs(baseId);
  const client = useQueryClient();
  const selected = sourceId ?? null;
  const selectSource = (id: string | null) => onSelectSource(id ?? undefined);
  const [dialog, setDialog] = useState<'new' | KnowledgeSource | null>(null);
  const [deleting, setDeleting] = useState<KnowledgeSource | null>(null);
  const [deleteDocs, setDeleteDocs] = useState(false);
  const [syncJobs, setSyncJobs] = useState<Array<{ id: string; sourceId: string }>>([]);
  const [syncingIds, setSyncingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [syncingAll, setSyncingAll] = useState(false);
  const [probeJobs, setProbeJobs] = useState<Record<string, string>>({});
  const settledRef = useRef(new Set<string>());

  const missingSync = syncJobs.filter((e) => !jobs.data?.some((j) => j.id === e.id));
  const syncDetails = useQueries({ queries: missingSync.map((e) => knowledgeJobQuery(e.id)) });

  useEffect(() => {
    const gone = missingSync.filter((e, i) => !settledRef.current.has(e.id) && isMissingJob(syncDetails[i]?.error));
    if (gone.length) {
      for (const e of gone) settledRef.current.add(e.id);
      toast.warning('同步任务已不存在，可能来源已删除；请刷新来源列表');
    }
    const known = new Map<string, KnowledgeJob>((jobs.data ?? []).map((j) => [j.id, j]));
    missingSync.forEach((e, i) => {
      if (syncDetails[i]?.data) known.set(e.id, syncDetails[i].data);
    });
    const done = syncJobs.filter(
      (e) => !settledRef.current.has(e.id) && isTerminalKnowledgeJob(known.get(e.id)?.status),
    );
    if (!done.length) return;
    for (const e of done) {
      settledRef.current.add(e.id);
      void client.invalidateQueries({ queryKey: knowledgeKeys.sourceRuns(e.sourceId) });
    }
    for (const k of [knowledgeKeys.sources(baseId), knowledgeKeys.documents(baseId), knowledgeKeys.jobs(baseId)])
      void client.invalidateQueries({ queryKey: k });
    const failed = done.map((e) => known.get(e.id)).find((j) => j?.status === 'failed');
    if (failed)
      toastError(new Error(knowledgeJobErrorText(failed.error) ?? '来源同步失败，已保留失败原因，可修正后重试'));
  }, [baseId, client, jobs.data, missingSync, syncDetails, syncJobs]);

  const list = sources.data ?? [];
  const activeSources = list.filter((s) => s.status === 'active');
  const runTest = (id: string) =>
    test.mutate(id, {
      onSuccess: (r) => {
        setProbeJobs((prev) => ({ ...prev, [id]: r.jobId }));
        toastSuccess('已提交连接测试，结果见下方');
      },
      onError: toastError,
    });
  const setSourceSyncing = (id: string, active: boolean) =>
    setSyncingIds((prev) => {
      const next = new Set(prev);
      if (active) next.add(id);
      else next.delete(id);
      return next;
    });
  const runSync = async (id: string) => {
    if (syncingIds.has(id)) return;
    setSourceSyncing(id, true);
    try {
      const r = await sync.mutateAsync(id);
      selectSource(id);
      setSyncJobs((prev) => [...prev.filter((x) => !settledRef.current.has(x.id)), { id: r.jobId, sourceId: id }]);
      toastSuccess('已提交同步任务');
    } catch (err) {
      toastError(err);
    } finally {
      setSourceSyncing(id, false);
    }
  };
  const runSyncAll = async () => {
    const targets = activeSources.filter((s) => !syncingIds.has(s.id));
    if (!targets.length || syncingAll) return;
    setSyncingAll(true);
    setSyncingIds((prev) => new Set([...prev, ...targets.map((s) => s.id)]));
    try {
      const settled = await Promise.allSettled(
        targets.map(async (s) => ({ sourceId: s.id, jobId: (await sync.mutateAsync(s.id)).jobId })),
      );
      const started: Array<{ id: string; sourceId: string }> = [];
      let failedCount = 0;
      for (const r of settled) {
        if (r.status === 'fulfilled') started.push({ id: r.value.jobId, sourceId: r.value.sourceId });
        else failedCount += 1;
      }
      if (started.length) {
        setSyncJobs((prev) => [...prev.filter((x) => !settledRef.current.has(x.id)), ...started]);
        toastSuccess(
          failedCount > 0
            ? `已提交 ${started.length} 个来源同步任务（${failedCount} 个失败）`
            : `已一键提交全部 ${started.length} 个活跃来源同步任务`,
        );
      } else if (failedCount > 0) {
        toastError(new Error('全部来源同步提交失败，请检查权限或来源配置后重试'));
      }
    } finally {
      setSyncingIds((prev) => {
        const next = new Set(prev);
        for (const t of targets) next.delete(t.id);
        return next;
      });
      setSyncingAll(false);
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <PageToolbar>
        <span role="status" className="text-xs text-muted-foreground">
          {sources.isPending ? '加载中…' : sources.isError ? '数量不可用' : `${list.length} 个来源`}
        </span>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {caps.execute && activeSources.length > 0 && (
            <Button variant="outline" disabled={syncingAll} aria-busy={syncingAll} onClick={() => void runSyncAll()}>
              <RefreshCw data-icon="inline-start" aria-hidden="true" />
              {syncingAll ? '同步提交中…' : `一键同步全部 (${activeSources.length})`}
            </Button>
          )}
          {caps.sources && (
            <Button onClick={() => setDialog('new')}>
              <Plus data-icon="inline-start" aria-hidden="true" /> 新建来源
            </Button>
          )}
        </div>
      </PageToolbar>
      {sources.isPending ? (
        <LoadingState />
      ) : sources.isError && !sources.isFetchNextPageError ? (
        <ErrorState error={sources.error} onRetry={() => void sources.refetch()} />
      ) : !list.length ? (
        <EmptyState
          variant="stage"
          scale="section"
          specimen="connectors"
          title="接入外部数据源"
          description="定时同步外部文档库或站点内容，保持知识库持续更新。"
          action={
            caps.sources ? (
              <Button onClick={() => setDialog('new')}>
                <Plus data-icon="inline-start" aria-hidden="true" /> 新建来源
              </Button>
            ) : undefined
          }
          footer={caps.sources ? undefined : '当前账户没有管理外部来源的权限。'}
        />
      ) : (
        <ul className="flex flex-col">
          {list.map((s) => {
            const p = provOf(s.type);
            const lastSt = s.lastSyncStatus
              ? (jobStatusLabel[s.lastSyncStatus as keyof typeof jobStatusLabel] ?? s.lastSyncStatus)
              : null;
            const probeId = probeJobs[s.id];
            const rowSyncing = syncingIds.has(s.id);
            const syncTitle =
              s.status !== 'active' ? '来源未启用，无法同步' : rowSyncing ? '正在提交同步任务' : '立即提交一次同步任务';
            return (
              <li key={s.id} className="border-b py-3 last:border-b-0">
                <MotionCollapsible open={selected === s.id} className="flex min-w-0 flex-col gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-3">
                    <span className="flex size-7 shrink-0 items-center justify-center rounded-item border border-line text-muted-foreground">
                      <p.icon className="size-3.5" aria-hidden="true" />
                    </span>
                    <ButtonPrimitive
                      aria-label={`查看来源 ${s.name}`}
                      className="min-w-0 truncate text-sm font-medium text-fg hover:underline"
                      onClick={() => selectSource(selected === s.id ? null : s.id)}
                      aria-expanded={selected === s.id}
                    >
                      {s.name}
                    </ButtonPrimitive>
                    <StatusBadge tone="outline">{p.label}</StatusBadge>
                    <StatusBadge tone={SOURCE_TONE[s.status]}>{sourceStatusLabel[s.status]}</StatusBadge>
                    <span className="text-xs text-muted-foreground">
                      上次同步 {lastSt ? `${lastSt} · ` : ''}
                      {formatRelative(s.lastSyncAt)}
                    </span>
                    <div className="ml-auto flex flex-wrap items-center gap-2">
                      {caps.sources && (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={test.isPending}
                          title="提交一次只读远程连接测试，结果写入任务"
                          onClick={() => runTest(s.id)}
                        >
                          检查配置
                        </Button>
                      )}
                      {caps.execute && (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={rowSyncing || s.status !== 'active'}
                          aria-busy={rowSyncing}
                          title={syncTitle}
                          onClick={() => void runSync(s.id)}
                        >
                          {rowSyncing ? '同步中…' : '立即同步'}
                        </Button>
                      )}
                      {caps.sources && (
                        <>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={`编辑来源 ${s.name}`}
                            onClick={() => setDialog(s)}
                          >
                            <Pencil />
                          </Button>
                          <Button
                            variant="destructive"
                            size="icon-sm"
                            aria-label={`删除来源 ${s.name}`}
                            onClick={() => {
                              setDeleteDocs(false);
                              setDeleting(s);
                            }}
                          >
                            <Trash2 />
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                  <span className="truncate text-xs text-muted-foreground">{sourceSummary(s)}</span>
                  {s.lastError && <span className="text-sm text-danger">{s.lastError}</span>}
                  {probeId && <SourceProbeStatus jobId={probeId} />}
                  <MotionCollapsibleContent animated>
                    <SourceRuns sourceId={s.id} onOpenDocument={onOpenDocument} />
                  </MotionCollapsibleContent>
                </MotionCollapsible>
              </li>
            );
          })}
        </ul>
      )}
      <CursorListFooter query={sources} autoDrain label="其余来源" className="justify-start" />
      {dialog && (
        <SourceDialog
          baseId={baseId}
          {...(dialog === 'new' ? {} : { source: dialog })}
          onClose={() => setDialog(null)}
        />
      )}
      {deleting && (
        <ConfirmDialog
          open
          title="删除来源"
          description={
            deleteDocs
              ? `将删除「${deleting.name}」及其导入的全部文档与分块。此操作不可撤销。`
              : `将删除「${deleting.name}」，已导入的文档保留但停用、不再参与检索。`
          }
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            await remove.mutateAsync({ sourceId: deleting.id, documents: deleteDocs ? 'delete' : 'keep' });
            if (selected === deleting.id) selectSource(null);
            toastSuccess('来源已删除');
          }}
        >
          <div className="flex items-center gap-2 text-xs text-fg">
            <Checkbox id="ks-del-docs" checked={deleteDocs} onCheckedChange={setDeleteDocs} />
            <FieldLabel htmlFor="ks-del-docs">同时删除已导入的文档</FieldLabel>
          </div>
        </ConfirmDialog>
      )}
    </div>
  );
}

function SourceProbeStatus({ jobId }: { jobId: string }) {
  const job = useKnowledgeJobDetail(jobId);
  if (job.isPending) return <span className="text-xs text-muted-foreground">连接测试进行中…</span>;
  if (job.isError) return <span className="text-sm text-danger">连接测试结果没有加载出来。</span>;
  const { status: st, result: res, error } = job.data ?? {};
  if (!res)
    return (
      <span className="text-xs text-muted-foreground">
        连接测试{st === 'failed' ? '失败' : st === 'cancelled' ? '已取消' : '进行中'}
        {st !== 'cancelled' && error ? ` · ${knowledgeJobErrorText(error)}` : ''}
      </span>
    );
  return (
    <div className="flex flex-col gap-0.5 rounded-item border border-line px-2 py-1">
      <span className={`text-xs ${res.ok ? 'text-success' : 'text-danger'}`}>连接测试{res.ok ? '通过' : '失败'}</span>
      {res.checks.map((c) => (
        <span key={c.rangeId} className="text-xs text-muted-foreground">
          {c.rangeId} · {c.ok ? '可读' : (c.code ?? '不可读')}
          {c.message ? ` · ${c.message}` : ''}
        </span>
      ))}
    </div>
  );
}

function SyncRunItems({
  sourceId,
  syncRunId,
  onOpenDocument,
}: {
  sourceId: string;
  syncRunId: string;
  onOpenDocument: (id: string) => void;
}) {
  const items = useKnowledgeSyncItems(sourceId, syncRunId);
  if (items.isPending) return <span className="text-xs text-muted-foreground">加载中…</span>;
  if (items.isError && !items.data)
    return (
      <Button variant="link" size="xs" onClick={() => void items.refetch()}>
        逐项结果没有加载出来，重试
      </Button>
    );
  const rows = items.data?.pages.flatMap((p) => p.items) ?? [];
  if (!rows.length) return <EmptyState variant="clear" scale="inline" title="本次同步没有失败或跳过项" />;
  return (
    <div className="flex flex-col gap-2">
      <ul className="flex flex-col gap-1">
        {rows.map((it) => {
          const docId = it.documentId;
          return (
            <li key={it.id} className="flex flex-wrap items-center gap-2 text-sm">
              <StatusBadge tone={it.status === 'failed' ? 'danger' : 'outline'}>
                {it.status === 'failed' ? '失败' : '跳过'}
              </StatusBadge>
              <span className="font-mono text-xs text-muted-foreground">{it.externalId}</span>
              <span className="text-danger">
                {it.code}
                {it.message ? `: ${it.message}` : ''}
              </span>
              {docId && (
                <Button variant="link" size="xs" onClick={() => onOpenDocument(docId)}>
                  打开文档
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      <CursorListFooter query={items} label="逐项结果" errorTitle="内容没有加载出来" className="justify-start" />
    </div>
  );
}

function SourceRuns({ sourceId, onOpenDocument }: { sourceId: string; onOpenDocument: (id: string) => void }) {
  const runs = useKnowledgeSourceRuns(sourceId);
  const list = runs.data ?? [];
  return (
    <div className="flex min-w-0 flex-col gap-1 rounded-item bg-sunken/40 p-2">
      <span className="text-sm font-medium text-muted-foreground">同步记录</span>
      {runs.isPending ? (
        <span className="text-xs text-muted-foreground">加载中…</span>
      ) : runs.isError ? (
        <Button variant="link" size="xs" onClick={() => void runs.refetch()}>
          同步记录没有加载出来，重试
        </Button>
      ) : !list.length ? (
        <EmptyState variant="idle" scale="inline" icon={<Clock aria-hidden="true" />} title="还没有同步记录" />
      ) : (
        <Timeline aria-label="同步记录">
          {list.map((r) => {
            const st =
              r.status === 'succeeded'
                ? 'complete'
                : r.status === 'running' || r.status === 'queued'
                  ? 'current'
                  : undefined;
            const at = r.startedAt ?? r.createdAt;
            return (
              <TimelineItem key={r.id} value={r.id} density="compact" size="xs" {...(st ? { status: st } : {})}>
                <TimelineMarker tone={r.status === 'failed' ? 'danger' : 'default'} />
                <TimelineConnector />
                <div className="flex min-h-6 flex-wrap items-center gap-2">
                  <TimelineTitle size="xs" weight="normal">
                    <span className="flex flex-wrap items-center gap-2">
                      <StatusBadge tone={jobStatusTone[r.status]}>{jobStatusLabel[r.status]}</StatusBadge>
                      <span className="text-muted-foreground">
                        新增 {r.stats.created} · 更新 {r.stats.updated} · 失败 {r.stats.failed}
                      </span>
                    </span>
                  </TimelineTitle>
                  <TimelineTime dateTime={at}>{formatDateTime(at)}</TimelineTime>
                </div>
                {r.error && (
                  <TimelineDescription size="xs" tone="danger">
                    {r.error}
                  </TimelineDescription>
                )}
                <Disclosure
                  label={`逐项结果${r.stats.failed > 0 ? ` · 失败 ${r.stats.failed}` : ''}`}
                  className="ps-2"
                  triggerClassName="rounded-icon"
                >
                  <div className="mt-1">
                    <SyncRunItems sourceId={sourceId} syncRunId={r.id} onOpenDocument={onOpenDocument} />
                  </div>
                </Disclosure>
              </TimelineItem>
            );
          })}
        </Timeline>
      )}
    </div>
  );
}
