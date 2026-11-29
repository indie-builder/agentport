import type {
  RuntimeEnvironmentVersionStatus,
  RuntimeEnvironmentVersionSummary,
} from '@agentport/shared';
import { Hammer, RotateCcw } from 'lucide-react';
import { useEffectEvent, useMemo, useRef } from 'react';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import { FilterSelect } from '../../components/filter-select.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { BuildStatusLabel } from '../../components/status-badge.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { shortId } from '../../lib/format.js';
import { usePublishRuntimeEnvironment, useRuntimeEnvironmentVersions } from '../../lib/queries.js';
import { col } from '../../lib/table-columns.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { VersionInspectorSheet } from './version-inspector-sheet.js';

type BuildStatus = RuntimeEnvironmentVersionStatus;

const statusOptions = [
  { value: 'all', label: '全部状态' },
  { value: 'queued', label: '排队中' },
  { value: 'building', label: '构建中' },
  { value: 'ready', label: '就绪' },
  { value: 'failed', label: '失败' },
];

export function EnvironmentVersionsTab({
  environmentId,
  onlineVersionId,
  statusFilter,
  selectedVersionId,
  canBuild,
  canPublish,
  buildPending,
  onStartBuild,
  onUpdateSearch,
}: {
  environmentId: string;
  onlineVersionId: string | null;
  statusFilter: BuildStatus | undefined;
  selectedVersionId: string | undefined;
  canBuild: boolean;
  canPublish: boolean;
  buildPending: boolean;
  onStartBuild: () => void;
  onUpdateSearch: (patch: {
    status?: BuildStatus | undefined;
    version?: string | undefined;
  }) => void;
}) {
  const versions = useRuntimeEnvironmentVersions(environmentId);
  const publish = usePublishRuntimeEnvironment();
  const logTriggerRef = useRef<HTMLElement | null>(null);

  const openInspector = useEffectEvent((versionId: string, trigger: HTMLElement): void => {
    logTriggerRef.current = trigger;
    onUpdateSearch({ version: versionId });
  });

  const publishVersion = useEffectEvent((version: RuntimeEnvironmentVersionSummary): void => {
    publish.mutate(
      { id: environmentId, versionId: version.id },
      {
        onSuccess: () => toastSuccess('线上版本已更新，只影响之后创建的容器'),
        onError: toastError,
      },
    );
  });

  const shownVersions = useMemo(() => {
    const list = [...(versions.data ?? [])].sort(
      (left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt),
    );
    return statusFilter ? list.filter((version) => version.status === statusFilter) : list;
  }, [versions.data, statusFilter]);

  const versionColumns = useMemo<DataColumn<RuntimeEnvironmentVersionSummary>[]>(
    () => [
      {
        id: 'version',
        header: '版本',
        locked: true,
        width: 'minmax(150px,1.2fr)',
        sortValue: (version) => version.id,
        cell: (version) => (
          <div className="flex items-center gap-2">
            <code className="font-mono text-xs text-fg">{shortId(version.id)}</code>
            {version.id === onlineVersionId ? <Badge variant="secondary">线上</Badge> : null}
          </div>
        ),
      },
      {
        id: 'status',
        header: '状态',
        width: 'minmax(100px,0.8fr)',
        sortValue: (version) => version.status,
        cell: (version) => <BuildStatusLabel status={version.status} />,
      },
      col.mono('image', '镜像', (v) => v.imageId, {
        format: shortId,
        width: 'minmax(130px,1fr)',
      }),
      col.date('startedAt', '开始', (v) => v.startedAt ?? v.createdAt, {
        mode: 'relative',
        width: 'minmax(120px,0.9fr)',
      }),
      col.actions(
        (version) => {
          const online = version.id === onlineVersionId;
          return (
            <>
              <Button
                variant="outline"
                size="sm"
                aria-label={`查看版本 ${shortId(version.id)} 的构建日志`}
                onClick={(event) => {
                  event.stopPropagation();
                  openInspector(version.id, event.currentTarget);
                }}
              >
                日志
              </Button>
              {canPublish && version.status === 'ready' && !online ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={publish.isPending}
                  onClick={(event) => {
                    event.stopPropagation();
                    publishVersion(version);
                  }}
                >
                  <RotateCcw data-icon="inline-start" /> 设为线上
                </Button>
              ) : null}
            </>
          );
        },
        { width: 'minmax(160px,1fr)' },
      ),
    ],
    [canPublish, onlineVersionId, publish.isPending],
  );

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <FilterSelect
          value={statusFilter ?? 'all'}
          onValueChange={(next) =>
            onUpdateSearch({ status: next === 'all' ? undefined : (next as BuildStatus) })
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
        activeFilters={
          statusFilter
            ? [
                {
                  key: 'status',
                  label: '状态',
                  value:
                    statusOptions.find((option) => option.value === statusFilter)?.label ??
                    statusFilter,
                  onRemove: () => onUpdateSearch({ status: undefined }),
                },
              ]
            : undefined
        }
        onClearFilters={() => onUpdateSearch({ status: undefined })}
        filteredEmpty={{ title: '该状态下没有构建版本' }}
        empty={{
          icon: <Hammer className="size-5" aria-hidden="true" />,
          title: '构建第一个镜像版本',
          description: '保存 Dockerfile 配置后触发构建，就绪版本可设为线上环境。',
          action: canBuild ? (
            <Button variant="outline" size="sm" onClick={onStartBuild} disabled={buildPending}>
              构建新版本
            </Button>
          ) : undefined,
        }}
      >
        <DataTable
          rows={shownVersions}
          columns={versionColumns}
          rowKey={(version) => version.id}
          rowLabel={(version) => `版本 ${shortId(version.id)}`}
          label="构建版本列表"
          storageKey="pace.runtime-environment.versions-columns"
          hideRowCount
          onRowClick={(version, trigger) => openInspector(version.id, trigger)}
        />
      </ListStateBoundary>

      {selectedVersionId ? (
        <VersionInspectorSheet
          key={selectedVersionId}
          environmentId={environmentId}
          versionId={selectedVersionId}
          onlineVersionId={onlineVersionId}
          canPublish={canPublish}
          publishPending={publish.isPending}
          onPublish={publishVersion}
          onClose={() => onUpdateSearch({ version: undefined })}
          finalFocus={() => (logTriggerRef.current?.isConnected ? logTriggerRef.current : null)}
        />
      ) : null}
    </>
  );
}
