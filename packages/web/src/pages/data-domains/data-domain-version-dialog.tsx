import { FormDialog, FormField } from '../../components/form-fields.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { BuildStatusLabel } from '../../components/status-badge.js';
import { Textarea } from '../../components/ui/textarea.js';
import { formatRelative, shortId } from '../../lib/format.js';
import { dataDomainBuildShouldPoll, useDataDomainVersion } from '../../lib/queries.js';

export function DataDomainVersionDialog({
  domainId,
  versionId,
  finalFocus,
  onClose,
}: {
  domainId: string;
  versionId: string;
  finalFocus: () => HTMLElement | null;
  onClose: () => void;
}) {
  const selectedVersion = useDataDomainVersion(domainId, versionId);

  return (
    <FormDialog
      open
      onClose={onClose}
      title={`版本详情 · ${shortId(versionId)}`}
      finalFocus={finalFocus}
      className="max-w-3xl sm:max-w-3xl"
      footer={null}
    >
      <ListStateBoundary
        isLoading={selectedVersion.isPending}
        error={selectedVersion.error}
        onRetry={() => void selectedVersion.refetch()}
        loadingRows={3}
        isEmpty={!selectedVersion.data}
      >
        {selectedVersion.data ? (
          <div className="flex flex-col gap-4">
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-xs">
              <dt className="text-muted-foreground">状态</dt>
              <dd>
                <BuildStatusLabel status={selectedVersion.data.status} />
              </dd>
              <dt className="text-muted-foreground">版本 ID</dt>
              <dd className="min-w-0 font-mono text-fg [overflow-wrap:anywhere]">
                {selectedVersion.data.id}
              </dd>
              <dt className="text-muted-foreground">更新时间</dt>
              <dd className="text-fg">{formatRelative(selectedVersion.data.updatedAt)}</dd>
            </dl>
            <FormField label="构建日志" htmlFor="data-domain-version-log">
              <Textarea
                id="data-domain-version-log"
                readOnly
                rows={16}
                spellCheck={false}
                value={selectedVersion.data.logTail}
                placeholder={
                  dataDomainBuildShouldPoll([selectedVersion.data])
                    ? '构建还没有输出日志'
                    : selectedVersion.data.status === 'failed'
                      ? '构建失败，没有输出日志'
                      : '没有日志'
                }
                className="min-h-72 font-mono text-xs leading-5"
              />
              {selectedVersion.data.logTruncated ? (
                <p className="text-sm text-muted-foreground">日志已截断，仅保留最近部分。</p>
              ) : null}
            </FormField>
          </div>
        ) : null}
      </ListStateBoundary>
    </FormDialog>
  );
}
