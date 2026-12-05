import type {
  RuntimeEnvironmentVersionStatus,
  RuntimeEnvironmentVersionSummary,
} from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import * as I from 'lucide-react';
import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';
import { BackLink } from '../../components/back-link.js';
import { CodeBlock } from '../../components/code-block.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { CopyButton } from '../../components/copy-button.js';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import { DetailInspector, InspectorSection } from '../../components/detail-inspector.js';
import { FilterSelect } from '../../components/filter-select.js';
import * as P from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import { SourceEditor } from '../../components/source-editor.js';
import * as St from '../../components/states.js';
import { BuildStatusLabel } from '../../components/status-badge.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import * as DD from '../../components/ui/dropdown-menu.js';
import { Field, FieldError, FieldLabel } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import * as Tb from '../../components/ui/tabs.js';
import { SegmentedToggle } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import { useFormBlocker } from '../../lib/form.js';
import { formatRelative, shortId } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

type BuildStatus = RuntimeEnvironmentVersionStatus;
type DetailTab = 'versions' | 'dockerfile';
type InspectorView = 'log' | 'dockerfile';
type Ver = RuntimeEnvironmentVersionSummary;

const STATUS_OPTIONS = [
  ['all', '全部状态'],
  ['queued', '排队中'],
  ['building', '构建中'],
  ['ready', '就绪'],
  ['failed', '失败'],
].map(([value, label]) => ({ value: value ?? '', label: label ?? '' }));
const VIEW_OPTIONS: readonly { value: InspectorView; label: string }[] = [
  { value: 'log', label: '构建日志' },
  { value: 'dockerfile', label: 'Dockerfile 快照' },
];
const formSchema = z.object({
  name: z.string().refine((v) => v.trim() !== '', '不能为空，请填写后再保存'),
  dockerfile: z.string(),
});
const copyId = (v: string | null, label: string) =>
  v ? (
    <span className="inline-flex max-w-full items-center justify-end gap-1">
      <span className="truncate font-mono text-xs" title={v}>
        {v}
      </span>
      <CopyButton value={v} label={label} />
    </span>
  ) : (
    <span className="text-muted-foreground">—</span>
  );

function VersionInspectorBody({
  selected,
  view,
  setView,
}: {
  selected: ReturnType<typeof Q.useRuntimeEnvironmentVersion>;
  view: InspectorView;
  setView: (v: InspectorView) => void;
}) {
  if (selected.isPending) return <St.LoadingState rows={3} />;
  if (selected.isError)
    return <St.ErrorState error={selected.error} onRetry={() => void selected.refetch()} />;
  const sv = selected.data;
  if (!sv) return null;
  const rows = [
    { label: '版本 ID', value: copyId(sv.id, '复制版本 ID') },
    { label: '镜像', value: copyId(sv.imageId, '复制镜像 ID') },
    { label: '开始时间', value: formatRelative(sv.startedAt ?? sv.createdAt) },
    { label: '完成时间', value: sv.finishedAt ? formatRelative(sv.finishedAt) : '—' },
  ];
  const emptyLog =
    sv.status === 'queued' || sv.status === 'building' ? '构建还没有输出日志' : '没有日志';
  return (
    <>
      <RecordRows rows={rows} />
      {sv.error && (
        <div
          role="alert"
          className="flex flex-col gap-1 rounded-item border border-danger/20 bg-danger-soft px-3 py-2.5 text-sm"
        >
          <p className="font-medium text-danger [overflow-wrap:anywhere]">{sv.error}</p>
          <p className="text-xs text-muted-foreground">
            检查 Dockerfile 并保存更改，再点「构建新版本」重试。
          </p>
        </div>
      )}
      <InspectorSection divided={false}>
        <div>
          <SegmentedToggle
            label="切换版本详情内容"
            value={view}
            options={VIEW_OPTIONS}
            onChange={setView}
          />
        </div>
        {view === 'log' ? (
          <div className="flex flex-col gap-2">
            {sv.buildLog ? (
              <CodeBlock code={sv.buildLog} maxHeight="55dvh" copyLabel="复制日志" />
            ) : (
              <div className="rounded-item border border-line bg-sunken px-3 py-6 text-center text-xs text-muted-foreground">
                {emptyLog}
              </div>
            )}
            {sv.logTruncated && (
              <p className="text-xs text-muted-foreground">日志已截断，仅保留最近部分。</p>
            )}
          </div>
        ) : (
          <CodeBlock
            code={sv.dockerfile}
            lineNumbers
            maxHeight="55dvh"
            copyLabel="复制 Dockerfile"
          />
        )}
      </InspectorSection>
    </>
  );
}

export function RuntimeEnvironmentDetailPage() {
  const { environmentId } = useParams({ from: '/_shell/runtime-environments/$environmentId' });
  const search = useSearch({ from: '/_shell/runtime-environments/$environmentId' });
  const navigate = useNavigate();
  const me = useQuery(Q.meQuery).data;
  const canUpdate = can(me, 'runtime_environments.update');
  const canBuild = can(me, 'runtime_environments.build');
  const canPublish = can(me, 'runtime_environments.publish');
  const canDelete = can(me, 'runtime_environments.delete');
  const backTo = search.backTo ?? '/runtime-environments';
  const activeTab: DetailTab = search.tab ?? 'versions';
  const env = Q.useRuntimeEnvironment(environmentId);
  const versions = Q.useRuntimeEnvironmentVersions(environmentId);
  const selected = Q.useRuntimeEnvironmentVersion(environmentId, search.version ?? '');
  const update = Q.useUpdateRuntimeEnvironment();
  const build = Q.useBuildRuntimeEnvironment();
  const publish = Q.usePublishRuntimeEnvironment();
  const remove = Q.useDeleteRuntimeEnvironment();

  const form = useZodForm(formSchema, { defaultValues: { name: '', dockerfile: '' } });
  const { control, register, reset, handleSubmit, formState } = form;
  const nameErr = formState.errors.name?.message;
  const [confirmDel, setConfirmDel] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [view, setView] = useState<InspectorView>('log');
  const logRef = useRef<HTMLElement | null>(null);
  const delRef = useRef<HTMLButtonElement>(null);
  const baseId = useRef<string | null>(null);
  const readDirty = useEffectEvent(() => form.formState.isDirty);

  useEffect(() => {
    const d = env.data;
    if (!d || (baseId.current === d.id && readDirty())) return;
    reset({ name: d.name, dockerfile: d.dockerfile });
    baseId.current = d.id;
  }, [env.data, reset]);

  const patch = (p: {
    status?: BuildStatus | undefined;
    version?: string | undefined;
    tab?: DetailTab | undefined;
  }) =>
    void navigate({
      from: '/runtime-environments/$environmentId',
      to: '/runtime-environments/$environmentId',
      params: { environmentId },
      search: (prev) => ({ ...prev, ...p }),
      replace: true,
    });
  const openInspector = (version: string, trigger: HTMLElement) => {
    setView('log');
    logRef.current = trigger;
    patch({ version });
  };
  const publishVer = (v: Ver) => {
    if (env.data)
      publish.mutate(
        { id: env.data.id, versionId: v.id },
        {
          onSuccess: () => toastSuccess('线上版本已更新，只影响之后创建的容器'),
          onError: toastError,
        },
      );
  };

  const dirty = !leaving && formState.isDirty;
  const pending = update.isPending || remove.isPending;
  const blocker = useFormBlocker(dirty, pending, { ignoreSamePath: true });
  const blockerRef = useRef(blocker);
  useEffect(() => {
    blockerRef.current = blocker;
  }, [blocker]);

  const shown = useMemo(() => {
    const list = [...(versions.data ?? [])].sort(
      (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
    );
    return search.status ? list.filter((v) => v.status === search.status) : list;
  }, [versions.data, search.status]);

  if (env.isPending || !env.data) {
    return (
      <P.Page>
        <P.PageTopbar>
          <P.PageHeader title="运行环境" />
        </P.PageTopbar>
        <P.PageBody>
          {env.isPending ? (
            <St.LoadingState rows={4} />
          ) : (
            <St.ErrorState error={env.error} onRetry={() => void env.refetch()} />
          )}
        </P.PageBody>
      </P.Page>
    );
  }

  const cur = env.data;
  const clearStatus = () => patch({ status: undefined });
  const save = handleSubmit(async (v) => {
    if (!canUpdate) return;
    try {
      const saved = await update.mutateAsync({
        id: cur.id,
        patch: { name: v.name.trim(), dockerfile: v.dockerfile },
      });
      reset({ name: saved.name, dockerfile: saved.dockerfile });
      baseId.current = saved.id;
      toastSuccess('已保存');
    } catch (err) {
      toastError(err);
    }
  });
  const startBuild = () => {
    if (dirty) return toastError(new Error('请先保存配置，再构建新版本。'));
    build.mutate(cur.id, { onSuccess: () => toastSuccess('已提交构建'), onError: toastError });
  };

  const cols: DataColumn<Ver>[] = [
    {
      id: 'version',
      header: '版本',
      locked: true,
      width: 'minmax(150px,1.2fr)',
      sortValue: (v) => v.id,
      cell: (v) => (
        <div className="flex items-center gap-2">
          <code className="font-mono text-xs text-fg">{shortId(v.id)}</code>
          {v.id === cur.onlineVersionId && <Badge variant="secondary">线上</Badge>}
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
    {
      id: 'image',
      header: '镜像',
      width: 'minmax(130px,1fr)',
      sortValue: (v) => v.imageId,
      cell: (v) =>
        v.imageId ? (
          <code className="font-mono text-xs text-muted-foreground" title={v.imageId}>
            {shortId(v.imageId)}
          </code>
        ) : (
          <span className="text-muted-foreground">—</span>
        ),
    },
    {
      id: 'startedAt',
      header: '开始',
      width: 'minmax(120px,0.9fr)',
      sortValue: (v) => Date.parse(v.startedAt ?? v.createdAt),
      cell: (v) => (
        <span className="text-muted-foreground">{formatRelative(v.startedAt ?? v.createdAt)}</span>
      ),
    },
    {
      id: 'actions',
      header: '操作',
      locked: true,
      align: 'end',
      width: 'minmax(160px,1fr)',
      cell: (v) => (
        <div className="flex justify-end gap-2">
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
          {canPublish && v.status === 'ready' && v.id !== cur.onlineVersionId && (
            <Button
              variant="outline"
              size="sm"
              disabled={publish.isPending}
              onClick={(e) => {
                e.stopPropagation();
                publishVer(v);
              }}
            >
              <I.RotateCcw data-icon="inline-start" /> 设为线上
            </Button>
          )}
        </div>
      ),
    },
  ];

  const sv = selected.data;
  const canPubSel = canPublish && sv?.status === 'ready' && sv.id !== cur.onlineVersionId;
  const statusLabel =
    STATUS_OPTIONS.find((o) => o.value === search.status)?.label ?? search.status ?? '';

  return (
    <P.Page>
      <Tb.Tabs
        value={activeTab}
        onValueChange={(next, d) => {
          d.cancel();
          if (next !== activeTab && (next === 'versions' || next === 'dockerfile'))
            patch({ tab: next });
        }}
        className="min-h-0 flex-1 gap-4"
      >
        <P.PageTopbar>
          <P.PageHeader
            title={cur.name}
            eyebrow={
              <div className="flex flex-wrap items-center gap-1.5">
                {cur.isDefault && <Badge variant="secondary">默认</Badge>}
                {cur.onlineVersionId ? (
                  <Badge variant="mono">线上 {shortId(cur.onlineVersionId)}</Badge>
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
                  {canBuild && (
                    <Button onClick={startBuild} disabled={build.isPending}>
                      <I.Hammer data-icon="inline-start" />
                      {build.isPending ? '提交中…' : '构建新版本'}
                    </Button>
                  )}
                  {canDelete && (
                    <DD.DropdownMenu>
                      <DD.DropdownMenuTrigger
                        render={
                          <Button
                            ref={delRef}
                            variant="ghost"
                            size="icon"
                            aria-label="运行环境操作"
                          >
                            <I.EllipsisVertical />
                          </Button>
                        }
                      />
                      <DD.DropdownMenuContent align="end">
                        <DD.DropdownMenuGroup>
                          <DD.DropdownMenuItem
                            variant="destructive"
                            disabled={cur.isDefault}
                            title={cur.isDefault ? '默认运行环境不能删除' : undefined}
                            onSelect={() => setConfirmDel(true)}
                          >
                            <I.Trash2 aria-hidden="true" /> 删除
                          </DD.DropdownMenuItem>
                        </DD.DropdownMenuGroup>
                      </DD.DropdownMenuContent>
                    </DD.DropdownMenu>
                  )}
                </>
              ) : undefined
            }
          />
          <div className="border-b border-line">
            <Tb.TabsList variant="line" aria-label="运行环境分区">
              <Tb.TabsTrigger value="versions">
                版本与构建
                {versions.data !== undefined && (
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {versions.data.length}
                  </span>
                )}
              </Tb.TabsTrigger>
              <Tb.TabsTrigger value="dockerfile">
                Dockerfile 配置
                {dirty && (
                  <>
                    <span
                      className="size-1.5 rounded-full bg-fg"
                      title="有未保存更改"
                      aria-hidden="true"
                    />
                    <span className="sr-only">（有未保存更改）</span>
                  </>
                )}
              </Tb.TabsTrigger>
            </Tb.TabsList>
          </div>
        </P.PageTopbar>

        <P.PageBody>
          {env.isError && <St.ErrorState error={env.error} onRetry={() => void env.refetch()} />}
          <Tb.TabsContent value="versions" className="flex min-w-0 flex-col gap-4">
            {activeTab === 'versions' && (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <FilterSelect
                    value={search.status ?? 'all'}
                    onValueChange={(v) =>
                      patch({ status: v === 'all' ? undefined : (v as BuildStatus) })
                    }
                    options={STATUS_OPTIONS}
                    label="按构建状态筛选"
                    className="w-36"
                  />
                </div>
                {versions.isPending ? (
                  <St.LoadingState rows={3} />
                ) : versions.isError ? (
                  <St.ErrorState error={versions.error} onRetry={() => void versions.refetch()} />
                ) : versions.data?.length === 0 ? (
                  <St.EmptyState
                    variant="stage"
                    scale="section"
                    icon={<I.Hammer className="size-5" aria-hidden="true" />}
                    title="构建第一个镜像版本"
                    description="保存 Dockerfile 配置后触发构建，就绪版本可设为线上环境。"
                    action={
                      canBuild ? (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={startBuild}
                          disabled={build.isPending}
                        >
                          构建新版本
                        </Button>
                      ) : undefined
                    }
                  />
                ) : shown.length === 0 ? (
                  <St.EmptyState
                    variant="filter"
                    scale="section"
                    title="该状态下没有构建版本"
                    activeFilters={
                      search.status
                        ? [
                            {
                              key: 'status',
                              label: '状态',
                              value: statusLabel,
                              onRemove: clearStatus,
                            },
                          ]
                        : undefined
                    }
                    action={
                      <Button variant="outline" size="sm" onClick={clearStatus}>
                        清除筛选
                      </Button>
                    }
                  />
                ) : (
                  <DataTable
                    rows={shown}
                    columns={cols}
                    rowKey={(v) => v.id}
                    rowLabel={(v) => `版本 ${shortId(v.id)}`}
                    label="构建版本列表"
                    storageKey="pace.runtime-environment.versions-columns"
                    hideRowCount
                    onRowClick={(v, t) => openInspector(v.id, t)}
                  />
                )}
              </>
            )}
          </Tb.TabsContent>

          <Tb.TabsContent value="dockerfile" className="flex min-h-0 flex-1 flex-col">
            {activeTab === 'dockerfile' && (
              <form className="flex min-h-0 flex-1 flex-col gap-4" onSubmit={save}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <Field
                    orientation="horizontal"
                    className="w-auto items-start gap-3"
                    data-disabled={update.isPending}
                    data-invalid={Boolean(nameErr)}
                  >
                    <FieldLabel htmlFor="runtime-environment-name" className="h-8 shrink-0">
                      名称
                    </FieldLabel>
                    <div className="flex flex-col gap-1">
                      <Input
                        {...register('name')}
                        id="runtime-environment-name"
                        maxLength={64}
                        autoComplete="off"
                        readOnly={!canUpdate}
                        disabled={update.isPending}
                        aria-required="true"
                        aria-invalid={Boolean(nameErr)}
                        aria-describedby={nameErr ? 'runtime-environment-name-error' : undefined}
                        className="w-64"
                      />
                      <FieldError id="runtime-environment-name-error">{nameErr}</FieldError>
                    </div>
                  </Field>
                  {canUpdate && (
                    <div className="flex items-center gap-3">
                      {dirty && <span className="text-xs text-muted-foreground">有未保存更改</span>}
                      <Button type="submit" disabled={!dirty || update.isPending}>
                        {update.isPending ? '保存中…' : '保存更改'}
                      </Button>
                    </div>
                  )}
                </div>
                <Field className="flex min-h-0 flex-1 flex-col" data-disabled={update.isPending}>
                  <FieldLabel htmlFor="runtime-environment-dockerfile">Dockerfile</FieldLabel>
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
                </Field>
              </form>
            )}
          </Tb.TabsContent>
        </P.PageBody>
      </Tb.Tabs>

      <DetailInspector
        item={search.version ?? null}
        onClose={() => patch({ version: undefined })}
        triggerRef={logRef}
        size="lg"
        title={(id) => `版本 ${shortId(id)}`}
        eyebrow={sv ? <BuildStatusLabel status={sv.status} /> : undefined}
        footer={
          canPubSel ? (
            <div className="flex justify-end">
              <Button disabled={publish.isPending} onClick={() => sv && publishVer(sv)}>
                <I.RotateCcw data-icon="inline-start" /> 设为线上
              </Button>
            </div>
          ) : undefined
        }
      >
        {() => <VersionInspectorBody selected={selected} view={view} setView={setView} />}
      </DetailInspector>

      <ConfirmDialog
        open={confirmDel}
        title="删除运行环境"
        description={`删除「${cur.name}」及其全部构建版本记录，此操作不可撤销。`}
        onClose={() => setConfirmDel(false)}
        onConfirm={async () => {
          await remove.mutateAsync(cur.id);
          blockerRef.current.reset?.();
          setLeaving(true);
          toastSuccess('已删除运行环境');
          void navigate({ href: backTo, ignoreBlocker: true });
        }}
        finalFocus={() => (delRef.current?.isConnected ? delRef.current : null)}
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
    </P.Page>
  );
}
