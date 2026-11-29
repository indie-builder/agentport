import type { RuntimeEnvironmentVersionSummary } from '@agentport/shared';
import { RotateCcw } from 'lucide-react';
import { useState } from 'react';
import { CodeBlock } from '../../components/code-block.js';
import { CopyButton } from '../../components/copy-button.js';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { RecordRows } from '../../components/record-rows.js';
import { BuildStatusLabel } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import { SegmentedToggle } from '../../components/view-toggle.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
import { formatRelative, shortId } from '../../lib/format.js';
import { useRuntimeEnvironmentVersion } from '../../lib/queries.js';

type InspectorView = 'log' | 'dockerfile';
const inspectorViewOptions: readonly { value: InspectorView; label: string }[] = [
  { value: 'log', label: '构建日志' },
  { value: 'dockerfile', label: 'Dockerfile 快照' },
];

export function VersionInspectorSheet({
  environmentId,
  versionId,
  onlineVersionId,
  canPublish,
  publishPending,
  onPublish,
  onClose,
  finalFocus,
}: {
  environmentId: string;
  versionId: string;
  onlineVersionId: string | null;
  canPublish: boolean;
  publishPending: boolean;
  onPublish: (version: RuntimeEnvironmentVersionSummary) => void;
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
}) {
  const versionDialog = useDialogClose(onClose);
  const selectedVersion = useRuntimeEnvironmentVersion(environmentId, versionId);
  const [inspectorView, setInspectorView] = useState<InspectorView>('log');
  const data = selectedVersion.data;
  const canPublishSelected = canPublish && data?.status === 'ready' && data.id !== onlineVersionId;

  return (
    <InspectorSheet
      open={versionDialog.open}
      onOpenChange={(next) => {
        if (!next) versionDialog.close();
      }}
      onOpenChangeComplete={versionDialog.onOpenChangeComplete}
      size="lg"
      title={`版本 ${shortId(versionId)}`}
      eyebrow={data ? <BuildStatusLabel status={data.status} /> : null}
      finalFocus={finalFocus}
      footer={
        canPublishSelected ? (
          <div className="flex justify-end">
            <Button
              disabled={publishPending}
              onClick={() => {
                if (data) onPublish(data);
              }}
            >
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
                  value: (
                    <span className="inline-flex max-w-full items-center justify-end gap-1">
                      <span className="truncate font-mono text-xs" title={data.id}>
                        {data.id}
                      </span>
                      <CopyButton value={data.id} label="复制版本 ID" />
                    </span>
                  ),
                },
                {
                  label: '镜像',
                  value: data.imageId ? (
                    <span className="inline-flex max-w-full items-center justify-end gap-1">
                      <span className="truncate font-mono text-xs" title={data.imageId}>
                        {data.imageId}
                      </span>
                      <CopyButton value={data.imageId} label="复制镜像 ID" />
                    </span>
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  ),
                },
                {
                  label: '开始时间',
                  value: formatRelative(data.startedAt ?? data.createdAt),
                },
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
