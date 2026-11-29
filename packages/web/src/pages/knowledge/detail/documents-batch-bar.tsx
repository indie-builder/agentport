import { Toolbar, ToolbarButton } from '@ui-sdk/react/toolbar';
import { Download } from 'lucide-react';
import { buttonVariants } from '../../../components/ui/button.js';
import { cn } from '../../../lib/cn.js';
import type { KnowledgeCaps } from './shared.js';

export type BatchActionKind = 'move' | 'copy' | 'tag' | 'delete' | 'reprocess';

export function DocumentsBatchBar({
  caps,
  count,
  downloadPending,
  onAction,
  onDownload,
  onClear,
}: {
  caps: KnowledgeCaps;
  count: number;
  downloadPending: boolean;
  onAction: (action: BatchActionKind) => void;
  onDownload: () => void;
  onClear: () => void;
}) {
  return (
    <Toolbar
      aria-label="批量操作"
      className="flex min-w-0 flex-wrap items-center gap-2 rounded-item bg-sunken px-3 py-2"
    >
      <span className="text-xs text-fg">已选 {count} 个</span>
      {caps.content
        ? (
            [
              ['move', '移动'],
              ['copy', '复制'],
              ['tag', '标签'],
            ] as const
          ).map(([action, label]) => (
            <ToolbarButton
              key={action}
              className={buttonVariants({ variant: 'outline', size: 'sm' })}
              onClick={() => onAction(action)}
            >
              {label}
            </ToolbarButton>
          ))
        : null}
      {caps.execute ? (
        <ToolbarButton
          className={buttonVariants({ variant: 'outline', size: 'sm' })}
          onClick={() => onAction('reprocess')}
        >
          重新解析
        </ToolbarButton>
      ) : null}
      <ToolbarButton
        className={buttonVariants({ variant: 'outline', size: 'sm' })}
        disabled={downloadPending || count > 200}
        aria-busy={downloadPending}
        title={count > 200 ? '一次最多下载 200 个文档' : undefined}
        onClick={onDownload}
      >
        <Download data-icon="inline-start" aria-hidden="true" />
        {downloadPending ? '下载中…' : '下载'}
      </ToolbarButton>
      {caps.content ? (
        <ToolbarButton
          className={buttonVariants({ variant: 'destructive', size: 'sm' })}
          onClick={() => onAction('delete')}
        >
          删除
        </ToolbarButton>
      ) : null}
      <ToolbarButton
        className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }), 'ml-auto')}
        onClick={onClear}
      >
        取消选择
      </ToolbarButton>
    </Toolbar>
  );
}
