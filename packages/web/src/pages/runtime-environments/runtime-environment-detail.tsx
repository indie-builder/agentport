import type {
  RuntimeEnvironmentVersionStatus,
  RuntimeEnvironmentVersionSummary,
} from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { EllipsisVertical, Hammer, RotateCcw, Trash2 } from 'lucide-react';
import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import { BackLink } from '../../components/back-link.js';
import { CodeBlock } from '../../components/code-block.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { CopyButton } from '../../components/copy-button.js';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import { FilterSelect } from '../../components/filter-select.js';
import { FormField, RhfInput } from '../../components/form-fields.js';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import {
  ActionConfirm,
  ListStateBoundary,
  useActionConfirm,
} from '../../components/list-scaffold.js';
import { Page, PageBody, PageHeader, PageTopbar } from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import { SourceEditor } from '../../components/source-editor.js';
import { BuildStatusLabel } from '../../components/status-badge.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs.js';
import { SegmentedToggle } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
import { useFormBlocker } from '../../lib/form.js';
import { formatRelative, shortId } from '../../lib/format.js';
import {
  meQuery,
  useBuildRuntimeEnvironment,
  useDeleteRuntimeEnvironment,
  usePublishRuntimeEnvironment,
  useRuntimeEnvironment,
  useRuntimeEnvironmentVersion,
  useRuntimeEnvironmentVersions,
  useUpdateRuntimeEnvironment,
} from '../../lib/queries.js';
import { buildFilterChips, patchSearch, type SearchPatch } from '../../lib/search.js';
import { col } from '../../lib/table-columns.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

type DetailTab = 'versions' | 'dockerfile';
type BuildStatus = RuntimeEnvironmentVersionStatus;
type InspectorView = 'log' | 'dockerfile';

const statusOptions = [
  { value: 'all', label: '全部状态' },
  { value: 'queued', label: '排队中' },
  { value: 'building', label: '构建中' },
  { value: 'ready', label: '就绪' },
  { value: 'failed', label: '失败' },
];

const inspectorViewOptions: readonly { value: InspectorView; label: string }[] = [
  { value: 'log', label: '构建日志' },
  { value: 'dockerfile', label: 'Dockerfile 快照' },
];

const runtimeEnvironmentFormSchema = z.object({
  name: z.string().superRefine((value, ctx) => {
    if (value.trim() === '') ctx.addIssue({ code: 'custom', message: '不能为空，请填写后再保存' });
  }),
  dockerfile: z.string(),
});

export function RuntimeEnvironmentDetailPage() {
  const { environmentId } = useParams({ from: '/_shell/runtime-environments/$environmentId' });
  const search = useSearch({ from: '/_shell/runtime-environments/$environmentId' });
  const navigate = useNavigate();
  const me = useQuery(meQuery);
  const canUpdate = can(me.data, 'runtime_environments.update');
  const canBuild = can(me.data, 'runtime_environments.build');
  const canPublish = can(me.data, 'runtime_environments.publish');
  const canDelete = can(me.data, 'runtime_environments.delete');
  const backTo = search.backTo ?? '/runtime-environments';
  const activeTab: DetailTab = search.tab ?? 'versions';
  const statusFilter = search.status;
  const selectedVersionId = search.version;
  const environment = useRuntimeEnvironment(environmentId);
  const versions = useRuntimeEnvironmentVersions(environmentId);
  const update = useUpdateRuntimeEnvironment();
  const build = useBuildRuntimeEnvironment();
  const publish = usePublishRuntimeEnvironment();
  const remove = useDeleteRuntimeEnvironment();
  const form = useZodForm(runtimeEnvironmentFormSchema, {
    defaultValues: { name: '', dockerfile: '' },
  });
  const { control, reset, handleSubmit, formState } = form;
  const [leaving, setLeaving] = useState(false);
  const baselineIdRef = useRef<string | null>(null);
  const logTriggerRef = useRef<HTMLElement | null>(null);
  const readIsDirty = useEffectEvent(() => form.formState.isDirty);

  useEffect(() => {
    const data = environment.data;
    if (!data || (baselineIdRef.current === data.id && readIsDirty())) return;
    reset({ name: data.name, dockerfile: data.dockerfile });
    baselineIdRef.current = data.id;
  }, [environment.data, reset]);

  const updateSearch = (patch: SearchPatch<typeof search>) =>
    void navigate({
      from: '/runtime-environments/$environmentId',
      to: '/runtime-environments/$environmentId',
      params: { environmentId },
      search: (prev) => patchSearch(prev, patch),
      replace: true,
    });

  const dirty = !leaving && formState.isDirty;
  const pending = update.isPending || remove.isPending;
  const blocker = useFormBlocker(dirty, pending, { ignoreSamePath: true });
  const blockerRef = useRef(blocker);
  useEffect(() => {
    blockerRef.current = blocker;
  }, [blocker]);

  const confirmDelete = useActionConfirm<string>(async (id) => {
    await remove.mutateAsync(id);
    blockerRef.current.reset?.();
    setLeaving(true);
    toastSuccess('已删除运行环境');
    void navigate({ href: backTo, ignoreBlocker: true });
  });

  const shownVersions = useMemo(() => {
    const list = [...(versions.data ?? [])].sort(
      (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
    );
    return statusFilter ? list.filter((v) => v.status === statusFilter) : list;
  }, [versions.data, statusFilter]);

  const onlineVersionId = environment.data?.onlineVersionId ?? null;

  const openInspector = useEffectEvent((versionId: string, trigger: HTMLElement) => {
    logTriggerRef.current = trigger;
    updateSearch({ version: versionId });
  });

  const publishVersion = useEffectEvent((version: RuntimeEnvironmentVersionSummary) => {
    publish.mutate(
      { id: environmentId, versionId: version.id },
      {
        onSuccess: () => toastSuccess('线上版本已更新，只影响之后创建的容器'),
        onError: toastError,
      },
    );
  });

  const versionColumns = useMemo<DataColumn<RuntimeEnvironmentVersionSummary>[]>(
    () => [
      {
        id: 'version',
        header: '版本',
        locked: true,
        width: 'minmax(150px,1.2fr)',
        sortValue: (v) => v.id,
        cell: (v) => (
          <div className="flex items-center gap-2">
            <code className="font-mono text-xs text-fg">{shortId(v.id)}</code>
            {v.id === onlineVersionId ? <Badge variant="secondary">线上</Badge> : null}
          </div>
        ),
      },
      {
        id: 'status',
        header: '状态',
        width: 'minmax(100px,0.8fr)',
        sortValue: (v) => v.status,
        cell: (v) => <BuildStatusLabel status={v.status} />,
      },
      col.mono('image', '镜像', (v) => v.imageId, { format: shortId, width: 'minmax(130px,1fr)' }),
      col.date('startedAt', '开始', (v) => v.startedAt ?? v.createdAt, {
        mode: 'relative',
        width: 'minmax(120px,0.9fr)',
      }),
      col.actions(
        (v) => (
          <>
            <Button
              variant="outline"
              size="sm"
              aria-label={`查看版本 ${shortId(v.id)} 的构建日志`}
              onClick={(e) => {
                e.stopPropagation();
                openInspector(v.id, e.currentTarget);
              }}
            >
              日志
            </Button>
            {canPublish && v.status === 'ready' && v.id !== onlineVersionId ? (
              <Button
                variant="outline"
                size="sm"
                disabled={publish.isPending}
                onClick={(e) => {
                  e.stopPropagation();
                  publishVersion(v);
                }}
              >
                <RotateCcw data-icon="inline-start" /> 设为线上
              </Button>
            ) : null}
          </>
        ),
        { width: 'minmax(160px,1fr)' },
      ),
    ],
    [canPublish, onlineVersionId, publish.isPending],
  );

  if (environment.data === undefined) {
    return (
      <Page>
        <PageTopbar>
          <PageHeader title="运行环境" />
        </PageTopbar>
        <PageBody>
          <ListStateBoundary
            isLoading={environment.isPending}
            error={environment.error}
            onRetry={() => void environment.refetch()}
            loadingRows={4}
            isEmpty={false}
          >
            {null}
          </ListStateBoundary>
        </PageBody>
      </Page>
    );
  }

  const current = environment.data;

  const save = handleSubmit(async (values) => {
    if (!canUpdate) return;
    try {
      const saved = await update.mutateAsync({
        id: current.id,
        patch: { name: values.name.trim(), dockerfile: values.dockerfile },
      });
      reset({ name: saved.name, dockerfile: saved.dockerfile });
      baselineIdRef.current = saved.id;
      toastSuccess('已保存');
    } catch (error) {
      toastError(error);
    }
  });

  const startBuild = () => {
    if (dirty) return toastError(new Error('请先保存配置，再构建新版本。'));
    build.mutate(current.id, { onSuccess: () => toastSuccess('已提交构建'), onError: toastError });
  };

  return (
    <Page>
      <Tabs
        value={activeTab}
        onValueChange={(next, details) => {
          details.cancel();
          if (next !== activeTab && (next === 'versions' || next === 'dockerfile'))
            updateSearch({ tab: next });
        }}
        className="min-h-0 flex-1 gap-4"
      >
        <PageTopbar>
          <PageHeader
            title={current.name}
            eyebrow={
              <div className="flex flex-wrap items-center gap-1.5">
                {current.isDefault ? <Badge variant="secondary">默认</Badge> : null}
                {current.onlineVersionId ? (
                  <Badge variant="mono">线上 {shortId(current.onlineVersionId)}</Badge>
                ) : (
                  <Badge variant="outline">未发布线上版本</Badge>
                )}
              </div>
            }
            leading={
              <BackLink to={backTo} label={search.backTo ? '返回来源' : '返回运行环境列表'} />
            }
            actions={
              canBuild || canDelete ? (
                <>
                  {canBuild ? (
                    <Button onClick={startBuild} disabled={build.isPending}>
                      <Hammer data-icon="inline-start" />
                      {build.isPending ? '提交中…' : '构建新版本'}
                    </Button>
                  ) : null}
                  {canDelete ? (
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        render={
                          <Button variant="ghost" size="icon" aria-label="运行环境操作">
                            <EllipsisVertical />
                          </Button>
                        }
                      />
                      <DropdownMenuContent align="end">
                        <DropdownMenuGroup>
                          <DropdownMenuItem
                            variant="destructive"
                            disabled={current.isDefault}
                            title={current.isDefault ? '默认运行环境不能删除' : undefined}
                            onSelect={() => confirmDelete.ask(current.id)}
                          >
                            <Trash2 aria-hidden="true" /> 删除
                          </DropdownMenuItem>
                        </DropdownMenuGroup>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : null}
                </>
              ) : undefined
            }
          />
          <div className="border-b border-line">
            <TabsList variant="line" aria-label="运行环境分区">
              <TabsTrigger value="versions">
                版本与构建
                {versions.data !== undefined ? (
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {versions.data.length}
                  </span>
                ) : null}
              </TabsTrigger>
              <TabsTrigger value="dockerfile">
                Dockerfile 配置
                {dirty ? (
                  <>
                    <span
                      className="size-1.5 rounded-full bg-fg"
                      title="有未保存更改"
                      aria-hidden="true"
                    />
                    <span className="sr-only">（有未保存更改）</span>
                  </>
                ) : null}
              </TabsTrigger>
            </TabsList>
          </div>
        </PageTopbar>

        <PageBody>
          <TabsContent value="versions" className="flex min-w-0 flex-col gap-4">
            {activeTab === 'versions' ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <FilterSelect
                    value={statusFilter ?? 'all'}
                    onValueChange={(next) =>
                      updateSearch({ status: next === 'all' ? undefined : (next as BuildStatus) })
                    }
                    options={statusOptions}
                    label="按构建状态筛选"
                    className="w-36"
                  />
                </div>
                <ListStateBoundary
                  isLoading={versions.isPending}
                  error={versions.error}
                  onRetry={() => void versions.refetch()}
                  loadingRows={3}
                  isEmpty={shownVersions.length === 0}
                  isFiltered={Boolean(statusFilter) && (versions.data?.length ?? 0) > 0}
                  activeFilters={buildFilterChips([
                    statusFilter
                      ? {
                          key: 'status',
                          label: '状态',
                          value:
                            statusOptions.find((o) => o.value === statusFilter)?.label ??
                            statusFilter,
                          onRemove: () => updateSearch({ status: undefined }),
                        }
                      : null,
                  ])}
                  onClearFilters={() => updateSearch({ status: undefined })}
                  filteredEmpty={{ title: '该状态下没有构建版本' }}
                  empty={{
                    icon: <Hammer className="size-5" aria-hidden="true" />,
                    title: '构建第一个镜像版本',
                    description: '保存 Dockerfile 配置后触发构建，就绪版本可设为线上环境。',
                    action: canBuild ? (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={startBuild}
                        disabled={build.isPending}
                      >
                        构建新版本
                      </Button>
                    ) : undefined,
                  }}
                >
                  <DataTable
                    rows={shownVersions}
                    columns={versionColumns}
                    rowKey={(v) => v.id}
                    rowLabel={(v) => `版本 ${shortId(v.id)}`}
                    label="构建版本列表"
                    storageKey="pace.runtime-environment.versions-columns"
                    hideRowCount
                    onRowClick={(v, trigger) => openInspector(v.id, trigger)}
                  />
                </ListStateBoundary>
              </>
            ) : null}
          </TabsContent>

          <TabsContent value="dockerfile" className="flex min-h-0 flex-1 flex-col">
            {activeTab === 'dockerfile' ? (
              <form className="flex min-h-0 flex-1 flex-col gap-4" onSubmit={save}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <RhfInput
                    control={control}
                    name="name"
                    id="runtime-environment-name"
                    label="名称"
                    orientation="horizontal"
                    required
                    readOnly={!canUpdate}
                    disabled={update.isPending}
                    autoComplete="off"
                    className="w-auto items-start gap-3"
                    inputClassName="w-64"
                  />
                  {canUpdate ? (
                    <div className="flex items-center gap-3">
                      {dirty ? (
                        <span className="text-xs text-muted-foreground">有未保存更改</span>
                      ) : null}
                      <Button type="submit" disabled={!dirty || update.isPending}>
                        {update.isPending ? '保存中…' : '保存更改'}
                      </Button>
                    </div>
                  ) : null}
                </div>
                <FormField
                  label="Dockerfile"
                  htmlFor="runtime-environment-dockerfile"
                  disabled={update.isPending}
                  className="flex min-h-0 flex-1 flex-col"
                >
                  <Controller
                    control={control}
                    name="dockerfile"
                    render={({ field }) => (
                      <SourceEditor
                        id="runtime-environment-dockerfile"
                        language="text"
                        aria-label="Dockerfile"
                        value={field.value}
                        onChange={field.onChange}
                        onBlur={field.onBlur}
                        readOnly={!canUpdate}
                        disabled={update.isPending}
                        className="min-h-[360px] flex-1"
                      />
                    )}
                  />
                </FormField>
              </form>
            ) : null}
          </TabsContent>
        </PageBody>
      </Tabs>

      {selectedVersionId ? (
        <VersionInspectorSheet
          key={selectedVersionId}
          environmentId={current.id}
          versionId={selectedVersionId}
          onlineVersionId={current.onlineVersionId}
          canPublish={canPublish}
          publishPending={publish.isPending}
          onPublish={publishVersion}
          onClose={() => updateSearch({ version: undefined })}
          finalFocus={() => (logTriggerRef.current?.isConnected ? logTriggerRef.current : null)}
        />
      ) : null}

      <ActionConfirm
        state={confirmDelete}
        title="删除运行环境"
        description={`删除「${current.name}」及其全部构建版本记录，此操作不可撤销。`}
      />
      <ConfirmDialog
        open={blocker.status === 'blocked'}
        onClose={() => blocker.reset?.()}
        title="放弃未保存的更改？"
        description={
          update.isPending
            ? '正在保存，请等待请求完成。'
            : remove.isPending
              ? '正在删除，请等待请求完成。'
              : '离开后运行环境配置的修改会丢失。'
        }
        confirmLabel="放弃并离开"
        confirmDisabled={pending}
        onConfirm={async () => blocker.proceed()}
      />
    </Page>
  );
}

function CopyIdValue({ value, copyLabel }: { value: string | null; copyLabel: string }) {
  if (!value) return <span className="text-muted-foreground">—</span>;
  return (
    <span className="inline-flex max-w-full items-center justify-end gap-1">
      <span className="truncate font-mono text-xs" title={value}>
        {value}
      </span>
      <CopyButton value={value} label={copyLabel} />
    </span>
  );
}

function VersionInspectorSheet(p: {
  environmentId: string;
  versionId: string;
  onlineVersionId: string | null;
  canPublish: boolean;
  publishPending: boolean;
  onPublish: (version: RuntimeEnvironmentVersionSummary) => void;
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
}) {
  const versionDialog = useDialogClose(p.onClose);
  const selectedVersion = useRuntimeEnvironmentVersion(p.environmentId, p.versionId);
  const [inspectorView, setInspectorView] = useState<InspectorView>('log');
  const data = selectedVersion.data;

  return (
    <InspectorSheet
      open={versionDialog.open}
      onOpenChange={(next) => {
        if (!next) versionDialog.close();
      }}
      onOpenChangeComplete={versionDialog.onOpenChangeComplete}
      size="lg"
      title={`版本 ${shortId(p.versionId)}`}
      eyebrow={data ? <BuildStatusLabel status={data.status} /> : null}
      finalFocus={p.finalFocus}
      footer={
        p.canPublish && data?.status === 'ready' && data.id !== p.onlineVersionId ? (
          <div className="flex justify-end">
            <Button disabled={p.publishPending} onClick={() => p.onPublish(data)}>
              <RotateCcw data-icon="inline-start" /> 设为线上
            </Button>
          </div>
        ) : undefined
      }
    >
      <ListStateBoundary
        isLoading={selectedVersion.isPending}
        error={selectedVersion.error}
        onRetry={() => void selectedVersion.refetch()}
        loadingRows={3}
        isEmpty={!data}
      >
        {data ? (
          <div className="flex flex-col gap-4">
            <RecordRows
              rows={[
                {
                  label: '版本 ID',
                  value: <CopyIdValue value={data.id} copyLabel="复制版本 ID" />,
                },
                {
                  label: '镜像',
                  value: <CopyIdValue value={data.imageId} copyLabel="复制镜像 ID" />,
                },
                { label: '开始时间', value: formatRelative(data.startedAt ?? data.createdAt) },
                {
                  label: '完成时间',
                  value: data.finishedAt ? formatRelative(data.finishedAt) : '—',
                },
              ]}
            />
            {data.error ? (
              <div
                role="alert"
                className="flex flex-col gap-1 rounded-item border border-danger/20 bg-danger-soft px-3 py-2.5 text-sm"
              >
                <p className="font-medium text-danger [overflow-wrap:anywhere]">{data.error}</p>
                <p className="text-xs text-muted-foreground">
                  检查 Dockerfile 并保存更改，再点「构建新版本」重试。
                </p>
              </div>
            ) : null}
            <div className="flex flex-col gap-3">
              <div>
                <SegmentedToggle
                  label="切换版本详情内容"
                  value={inspectorView}
                  options={inspectorViewOptions}
                  onChange={setInspectorView}
                />
              </div>
              {inspectorView === 'log' ? (
                <div className="flex flex-col gap-2">
                  {data.buildLog ? (
                    <CodeBlock code={data.buildLog} maxHeight="55dvh" copyLabel="复制日志" />
                  ) : (
                    <div className="rounded-item border border-line bg-sunken px-3 py-6 text-center text-xs text-muted-foreground">
                      {data.status === 'queued' || data.status === 'building'
                        ? '构建还没有输出日志'
                        : '没有日志'}
                    </div>
                  )}
                  {data.logTruncated ? (
                    <p className="text-xs text-muted-foreground">日志已截断，仅保留最近部分。</p>
                  ) : null}
                </div>
              ) : (
                <CodeBlock
                  code={data.dockerfile}
                  lineNumbers
                  maxHeight="55dvh"
                  copyLabel="复制 Dockerfile"
                />
              )}
            </div>
          </div>
        ) : null}
      </ListStateBoundary>
    </InspectorSheet>
  );
}
