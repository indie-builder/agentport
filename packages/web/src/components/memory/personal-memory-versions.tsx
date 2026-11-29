import type { MemoryChange } from '@agentport/shared';
import { ChevronRight, History, RotateCcw } from 'lucide-react';
import { useState } from 'react';
import { cn } from '../../lib/cn.js';
import { formatDateTime } from '../../lib/format.js';
import { usePersonalMemoryVersions } from '../../lib/queries.js';
import { ListStateBoundary } from '../list-scaffold.js';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../motion-collapsible.js';
import { PageSection } from '../page.js';
import { Button } from '../ui/button.js';

export function PersonalMemoryVersions({
  canWrite,
  pending,
  dirty,
  rollbackError,
  onSelectRollback,
  onReload,
}: {
  canWrite: boolean;
  pending: boolean;
  dirty: boolean;
  rollbackError: string | null;
  onSelectRollback: (change: MemoryChange) => void;
  onReload: () => void;
}) {
  const versions = usePersonalMemoryVersions();
  const [versionsOpen, setVersionsOpen] = useState(false);
  const versionItems = versions.data?.items ?? [];

  return (
    <PageSection>
      <Collapsible open={versionsOpen} onOpenChange={setVersionsOpen}>
        <CollapsibleTrigger
          render={
            <Button variant="plain" size="none" className="justify-start" aria-label="版本历史" />
          }
        >
          <span className="inline-flex h-7 items-center gap-1 rounded-lg text-sm text-fg group-hover/button:bg-hover">
            <ChevronRight
              className={cn(
                'size-3.5 transition-transform duration-150 ease-out-soft',
                versionsOpen && 'rotate-90',
              )}
              aria-hidden="true"
            />
            版本历史{versionItems.length > 0 ? `（${versionItems.length}）` : ''}
          </span>
        </CollapsibleTrigger>
        <CollapsibleContent animated>
          <aside aria-label="个人记忆版本" className="flex min-w-0 flex-col gap-2 pt-2">
            <ListStateBoundary
              isLoading={versions.isPending}
              loadingRows={3}
              error={versions.data === undefined ? versions.error : undefined}
              refreshError={
                versions.data !== undefined && versions.isError ? versions.error : undefined
              }
              onRetry={() => void versions.refetch()}
              isEmpty={versionItems.length === 0}
              empty={{
                scale: 'inline',
                icon: <History className="size-4" aria-hidden="true" />,
                title: '保存修改后会自动记录版本历史',
              }}
            >
              <ul className="divide-y border-y">
                {versionItems.map((change) => {
                  const preview = change.after.content?.trim().split('\n')[0] ?? '';
                  return (
                    <li key={change.id} className="flex items-start gap-2 py-2.5">
                      <div className="min-w-0 flex-1">
                        <div className="text-sm text-fg">{formatDateTime(change.createdAt)}</div>
                        <div
                          className="truncate text-xs text-muted-foreground"
                          title={change.after.content ?? ''}
                        >
                          {preview || '空内容'}
                        </div>
                        {change.reversesChangeId ? (
                          <div className="text-xs text-muted-foreground">回滚记录</div>
                        ) : null}
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={pending || dirty || !canWrite}
                        title={
                          !canWrite
                            ? '没有修改个人记忆的权限'
                            : dirty
                              ? '先保存或放弃当前草稿再回滚'
                              : undefined
                        }
                        aria-label={`回滚 ${formatDateTime(change.createdAt)} 的保存`}
                        onClick={() => onSelectRollback(change)}
                      >
                        <RotateCcw data-icon="inline-start" aria-hidden="true" />
                        回滚
                      </Button>
                    </li>
                  );
                })}
              </ul>
            </ListStateBoundary>
            {rollbackError ? (
              <div role="alert" className="text-sm text-danger">
                {rollbackError}
                <Button variant="link" size="sm" onClick={onReload}>
                  重新加载
                </Button>
              </div>
            ) : null}
          </aside>
        </CollapsibleContent>
      </Collapsible>
    </PageSection>
  );
}
