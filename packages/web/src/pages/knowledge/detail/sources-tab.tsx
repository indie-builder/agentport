import type { KnowledgeJob } from '@agentport/shared';
import { useQueries, useQueryClient } from '@tanstack/react-query';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { ChevronRight, Clock, Pencil, Plus, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { CursorListFooter } from '../../../components/cursor-list-footer.js';
import {
  jobStatusLabel,
  jobStatusMap,
  type KnowledgeCaps,
  queryStateProps,
  sourceStatusMap,
} from '../../../components/knowledge/knowledge-shared.js';
import {
  ActionConfirm,
  ListStateBoundary,
  MappedStatusBadge,
  useActionConfirm,
} from '../../../components/list-scaffold.js';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../../../components/motion-collapsible.js';
import { PageToolbar } from '../../../components/page.js';
import { EmptyState } from '../../../components/states.js';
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
import * as Q from '../../../lib/queries.js';
import { toast, toastError, toastSuccess } from '../../../lib/toast.js';
import { getSourceProvider, sourceTargetSummary } from './source-adapters.js';
import { SourceDialog } from './source-dialog.js';

function SourceProbeStatus({ jobId }: { jobId: string }) {
  const job = Q.useKnowledgeJobDetail(jobId);
  if (job.isPending) return <span className="text-xs text-muted-foreground">连接测试进行中…</span>;
  if (job.isError) return <span className="text-sm text-danger">连接测试结果没有加载出来。</span>;
  const status = job.data?.status;
  const result = job.data?.result;
  if (!result) {
    return (
      <span className="text-xs text-muted-foreground">
        连接测试{status === 'failed' ? '失败' : status === 'cancelled' ? '已取消' : '进行中'}
        {status !== 'cancelled' && job.data?.error
          ? ` · ${knowledgeJobErrorText(job.data.error)}`
          : ''}
      </span>
    );
  }
  return (
    <div className="flex flex-col gap-0.5 rounded-item border border-line px-2 py-1">
      <span className={`text-xs ${result.ok ? 'text-success' : 'text-danger'}`}>
        连接测试{result.ok ? '通过' : '失败'}
      </span>
      {result.checks.map((c) => (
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
  const items = Q.useKnowledgeSyncItems(sourceId, syncRunId);
  if (items.isPending) return <span className="text-xs text-muted-foreground">加载中…</span>;
  if (items.isError && items.data === undefined) {
    return (
      <Button variant="link" size="xs" onClick={() => void items.refetch()}>
        逐项结果没有加载出来，重试
      </Button>
    );
  }
  const rows = items.data?.pages.flatMap((p) => p.items) ?? [];
  if (rows.length === 0)
    return <EmptyState variant="clear" scale="inline" title="本次同步没有失败或跳过项" />;
  return (
    <div className="flex flex-col gap-2">
      <ul className="flex flex-col gap-1">
        {rows.map((item) => (
          <li key={item.id} className="flex flex-wrap items-center gap-2 text-sm">
            <StatusBadge tone={item.status === 'failed' ? 'danger' : 'outline'}>
              {item.status === 'failed' ? '失败' : '跳过'}
            </StatusBadge>
            <span className="font-mono text-xs text-muted-foreground">{item.externalId}</span>
            <span className="text-danger">
              {item.code}
              {item.message ? `: ${item.message}` : ''}
            </span>
            {item.documentId ? (
              <Button
                variant="link"
                size="xs"
                onClick={() => onOpenDocument(item.documentId ?? '')}
              >
                打开文档
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      <CursorListFooter
        query={items}
        label="逐项结果"
        errorTitle="内容没有加载出来"
        className="justify-start"
      />
    </div>
  );
}

function SourceRuns({
  sourceId,
  onOpenDocument,
}: {
  sourceId: string;
  onOpenDocument: (id: string) => void;
}) {
  const runs = Q.useKnowledgeSourceRuns(sourceId);
  return (
    <div className="flex min-w-0 flex-col gap-1 rounded-item bg-sunken/40 p-2">
      <span className="text-sm font-medium text-muted-foreground">同步记录</span>
      {runs.isPending ? <span className="text-xs text-muted-foreground">加载中…</span> : null}
      {runs.isError ? (
        <Button variant="link" size="xs" onClick={() => void runs.refetch()}>
          同步记录没有加载出来，重试
        </Button>
      ) : null}
      {runs.data && runs.data.length === 0 ? (
        <EmptyState
          variant="idle"
          scale="inline"
          icon={<Clock aria-hidden="true" />}
          title="还没有同步记录"
        />
      ) : null}
      {runs.data && runs.data.length > 0 ? (
        <Timeline aria-label="同步记录">
          {runs.data.map((run) => {
            const status =
              run.status === 'succeeded'
                ? ('complete' as const)
                : run.status === 'running' || run.status === 'queued'
                  ? ('current' as const)
                  : undefined;
            return (
              <TimelineItem
                key={run.id}
                value={run.id}
                density="compact"
                size="xs"
                {...(status === undefined ? {} : { status })}
              >
                <TimelineMarker tone={run.status === 'failed' ? 'danger' : 'default'} />
                <TimelineConnector />
                <div className="flex min-h-6 flex-wrap items-center gap-2">
                  <TimelineTitle size="xs" weight="normal">
                    <span className="flex flex-wrap items-center gap-2">
                      <MappedStatusBadge value={run.status} map={jobStatusMap} />
                      <span className="text-muted-foreground">
                        新增 {run.stats.created} · 更新 {run.stats.updated} · 失败{' '}
                        {run.stats.failed}
                      </span>
                    </span>
                  </TimelineTitle>
                  <TimelineTime dateTime={run.startedAt ?? run.createdAt}>
                    {formatDateTime(run.startedAt ?? run.createdAt)}
                  </TimelineTime>
                </div>
                {run.error ? (
                  <TimelineDescription size="xs" tone="danger">
                    {run.error}
                  </TimelineDescription>
                ) : null}
                <Collapsible className="ps-2">
                  <CollapsibleTrigger className="group flex w-full cursor-pointer items-center gap-1 rounded-icon text-start text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring">
                    <ChevronRight
                      className="size-3.5 shrink-0 transition-transform group-aria-expanded:rotate-90"
                      aria-hidden="true"
                    />
                    逐项结果{run.stats.failed > 0 ? ` · 失败 ${run.stats.failed}` : ''}
                  </CollapsibleTrigger>
                  <CollapsibleContent keepMounted hiddenUntilFound>
                    <div className="mt-1">
                      <SyncRunItems
                        sourceId={sourceId}
                        syncRunId={run.id}
                        onOpenDocument={onOpenDocument}
                      />
                    </div>
                  </CollapsibleContent>
                </Collapsible>
              </TimelineItem>
            );
          })}
        </Timeline>
      ) : null}
    </div>
  );
}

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
  onSelectSource: (sourceId: string | undefined) => void;
  onOpenDocument: (documentId: string) => void;
}) {
  const sources = Q.useKnowledgeSources(baseId);
  Q.useDrainPages(sources);
  const remove = Q.useDeleteKnowledgeSource(baseId);
  const test = Q.useTestKnowledgeSource();
  const sync = Q.useSyncKnowledgeSource(baseId);
  const jobs = Q.useKnowledgeJobs(baseId);
  const qc = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<string | null>(sourceId ?? null);
  useEffect(() => setSelected(sourceId ?? null), [sourceId]);
  const selectSource = (id: string | null) => {
    setSelected(id);
    onSelectSource(id ?? undefined);
  };
  const [deleteDocuments, setDeleteDocuments] = useState(false);
  const [editing, setEditing] = useState<KnowledgeSource | null>(null);
  const [syncJobs, setSyncJobs] = useState<Array<{ id: string; sourceId: string }>>([]);
  const [probeJobs, setProbeJobs] = useState<Record<string, string>>({});
  const settledJobs = useRef(new Set<string>());

  const deleteConfirm = useActionConfirm<KnowledgeSource>(async (source) => {
    await remove.mutateAsync({
      sourceId: source.id,
      documents: deleteDocuments ? 'delete' : 'keep',
    });
    if (selected === source.id) selectSource(null);
    toastSuccess('来源已删除');
  });

  const missingSyncJobs = syncJobs.filter(
    (e) => !settledJobs.current.has(e.id) && !jobs.data?.some((i) => i.id === e.id),
  );
  const syncJobDetails = useQueries({
    queries: missingSyncJobs.map((e) => Q.knowledgeJobQuery(e.id)),
  });
  const knownSyncJobs = new Map<string, KnowledgeJob>();
  for (const item of jobs.data ?? []) knownSyncJobs.set(item.id, item);
  missingSyncJobs.forEach((e, idx) => {
    const j = syncJobDetails[idx]?.data;
    if (j) knownSyncJobs.set(e.id, j);
  });

  useEffect(() => {
    const gone = missingSyncJobs.filter(
      (e, idx) => !settledJobs.current.has(e.id) && Q.isMissingJob(syncJobDetails[idx]?.error),
    );
    if (gone.length === 0) return;
    for (const e of gone) settledJobs.current.add(e.id);
    setSyncJobs((prev) => prev.filter((e) => !gone.some((g) => g.id === e.id)));
    toast.warning('同步任务已不存在，可能来源已删除；请刷新来源列表');
  }, [missingSyncJobs, syncJobDetails]);

  useEffect(() => {
    if (syncJobs.length === 0) return;
    const finished = syncJobs.filter((e) => {
      if (settledJobs.current.has(e.id)) return false;
      const job = knownSyncJobs.get(e.id);
      return job !== undefined && Q.isTerminalKnowledgeJob(job.status);
    });
    if (finished.length === 0) return;
    for (const e of finished) {
      settledJobs.current.add(e.id);
      void qc.invalidateQueries({ queryKey: Q.knowledgeKeys.sourceRuns(e.sourceId) });
    }
    void qc.invalidateQueries({ queryKey: Q.knowledgeKeys.sources(baseId) });
    void qc.invalidateQueries({ queryKey: Q.knowledgeKeys.documents(baseId) });
    void qc.invalidateQueries({ queryKey: Q.knowledgeKeys.jobs(baseId) });
    const failedJob = finished
      .map((e) => knownSyncJobs.get(e.id))
      .find((j) => j?.status === 'failed');
    if (failedJob)
      toastError(
        new Error(
          knowledgeJobErrorText(failedJob.error) ?? '来源同步失败，已保留失败原因，可修正后重试',
        ),
      );
  }, [baseId, qc, knownSyncJobs, syncJobs]);

  const items = sources.data ?? [];
  const emptyCfg = {
    specimen: 'connectors' as const,
    title: '接入外部数据源',
    description: '定时同步外部文档库或站点内容，保持知识库持续更新。',
    action: caps.sources ? (
      <Button onClick={() => setCreating(true)}>
        <Plus data-icon="inline-start" aria-hidden="true" /> 新建来源
      </Button>
    ) : undefined,
    footer: caps.sources ? undefined : '当前账户没有管理外部来源的权限。',
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <PageToolbar>
        <span role="status" className="text-xs text-muted-foreground">
          {sources.isPending
            ? '加载中…'
            : sources.isError
              ? '数量不可用'
              : `${items.length} 个来源`}
        </span>
        {caps.sources ? (
          <Button className="ml-auto" onClick={() => setCreating(true)}>
            <Plus data-icon="inline-start" aria-hidden="true" /> 新建来源
          </Button>
        ) : null}
      </PageToolbar>
      <ListStateBoundary
        {...queryStateProps(sources)}
        loadingRows={3}
        isEmpty={items.length === 0}
        empty={emptyCfg}
      >
        <ul className="flex flex-col">
          {items.map((source) => {
            const provider = getSourceProvider(source.type);
            const ProviderIcon = provider.icon;
            const syncable = source.status === 'active';
            const lastSyncStatus = source.lastSyncStatus
              ? (jobStatusLabel[source.lastSyncStatus as keyof typeof jobStatusLabel] ??
                source.lastSyncStatus)
              : null;
            return (
              <li key={source.id} className="border-b py-3 last:border-b-0">
                <Collapsible open={selected === source.id} className="flex min-w-0 flex-col gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-3">
                    <span className="flex size-7 shrink-0 items-center justify-center rounded-item border border-line text-muted-foreground">
                      <ProviderIcon className="size-3.5" aria-hidden="true" />
                    </span>
                    <ButtonPrimitive
                      aria-label={`查看来源 ${source.name}`}
                      className="min-w-0 truncate text-sm font-medium text-fg hover:underline"
                      onClick={() => selectSource(selected === source.id ? null : source.id)}
                      aria-expanded={selected === source.id}
                    >
                      {source.name}
                    </ButtonPrimitive>
                    <StatusBadge tone="outline">{provider.label}</StatusBadge>
                    <MappedStatusBadge value={source.status} map={sourceStatusMap} />
                    <span className="text-xs text-muted-foreground">
                      上次同步 {lastSyncStatus ? `${lastSyncStatus} · ` : ''}
                      {formatRelative(source.lastSyncAt)}
                    </span>
                    <div className="ml-auto flex flex-wrap items-center gap-2">
                      {caps.sources ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={test.isPending}
                          title="提交一次只读远程连接测试，结果写入任务"
                          onClick={() =>
                            test.mutate(source.id, {
                              onSuccess: (r) => {
                                setProbeJobs((p) => ({ ...p, [source.id]: r.jobId }));
                                toastSuccess('已提交连接测试，结果见下方');
                              },
                              onError: toastError,
                            })
                          }
                        >
                          检查配置
                        </Button>
                      ) : null}
                      {caps.execute ? (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={sync.isPending || !syncable}
                          title={
                            !syncable
                              ? '来源未启用，无法同步'
                              : sync.isPending
                                ? '正在提交同步任务'
                                : '立即提交一次同步任务'
                          }
                          onClick={() =>
                            sync.mutate(source.id, {
                              onSuccess: (r) => {
                                selectSource(source.id);
                                setSyncJobs((p) => [...p, { id: r.jobId, sourceId: source.id }]);
                                toastSuccess('已提交同步任务');
                              },
                              onError: toastError,
                            })
                          }
                        >
                          立即同步
                        </Button>
                      ) : null}
                      {caps.sources ? (
                        <>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={`编辑来源 ${source.name}`}
                            onClick={() => setEditing(source)}
                          >
                            <Pencil />
                          </Button>
                          <Button
                            variant="destructive"
                            size="icon-sm"
                            aria-label={`删除来源 ${source.name}`}
                            onClick={() => {
                              setDeleteDocuments(false);
                              deleteConfirm.ask(source);
                            }}
                          >
                            <Trash2 />
                          </Button>
                        </>
                      ) : null}
                    </div>
                  </div>
                  <span className="truncate text-xs text-muted-foreground">
                    {sourceTargetSummary(source)}
                  </span>
                  {source.lastError ? (
                    <span className="text-sm text-danger">{source.lastError}</span>
                  ) : null}
                  {probeJobs[source.id] ? (
                    <SourceProbeStatus jobId={probeJobs[source.id] ?? ''} />
                  ) : null}
                  <CollapsibleContent animated>
                    <SourceRuns sourceId={source.id} onOpenDocument={onOpenDocument} />
                  </CollapsibleContent>
                </Collapsible>
              </li>
            );
          })}
        </ul>
      </ListStateBoundary>
      <CursorListFooter query={sources} autoDrain label="其余来源" className="justify-start" />
      {creating ? <SourceDialog baseId={baseId} onClose={() => setCreating(false)} /> : null}
      {editing ? (
        <SourceDialog baseId={baseId} source={editing} onClose={() => setEditing(null)} />
      ) : null}
      <ActionConfirm
        state={deleteConfirm}
        title="删除来源"
        description={(s) =>
          deleteDocuments
            ? `将删除「${s.name}」及其导入的全部文档与分块。此操作不可撤销。`
            : `将删除「${s.name}」，已导入的文档保留但停用、不再参与检索。`
        }
      >
        <div className="flex items-center gap-2 text-xs text-fg">
          <Checkbox
            id="knowledge-source-delete-documents"
            checked={deleteDocuments}
            onCheckedChange={setDeleteDocuments}
          />
          <FieldLabel htmlFor="knowledge-source-delete-documents">同时删除已导入的文档</FieldLabel>
        </div>
      </ActionConfirm>
    </div>
  );
}
