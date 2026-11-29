import { CircleAlert, RefreshCw } from 'lucide-react';
import { errorMessage } from '../lib/api.js';
import { Button } from './ui/button.js';
import { Skeleton } from './ui/skeleton.js';

export { ActiveFilterChips, type EmptyFilterChip, EmptyState } from './empty-state.js';

const LOADING_LAYOUT = {
  rows: { list: 'flex flex-col gap-2', item: 'h-11 w-full' },
  cards: {
    list: 'grid grid-cols-[repeat(auto-fill,minmax(min(100%,256px),1fr))] gap-4 pt-2',
    item: 'h-52 w-full rounded-card',
  },
  list: {
    list: 'grid grid-cols-1 gap-x-6 gap-y-0.5 @4xl:grid-cols-2',
    item: 'h-14.5 w-full rounded-item',
  },
} as const;

export function LoadingState({
  rows = 3,
  layout = 'rows',
}: {
  rows?: number;
  layout?: 'rows' | 'cards' | 'list';
}) {
  const spec = LOADING_LAYOUT[layout];
  const grid = (
    <div className={spec.list}>
      {Array.from({ length: rows }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: 骨架屏是静态占位
        <Skeleton key={i} className={spec.item} />
      ))}
    </div>
  );
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label="加载中"
      className={layout === 'list' ? '@container' : undefined}
    >
      {grid}
    </div>
  );
}

export function ErrorState({
  error,
  onRetry,
  title = '内容没有加载出来',
}: {
  error: unknown;
  onRetry?: () => void;
  title?: string;
}) {
  return (
    <div
      role="alert"
      className="flex items-start gap-3 rounded-card border border-line bg-danger-soft p-3.5 text-sm"
    >
      <CircleAlert className="mt-0.5 size-4 shrink-0 text-danger" />
      <div className="min-w-0 flex-1">
        <div className="font-medium text-fg">{title}</div>
        <div className="mt-0.5 break-words text-sm text-muted-foreground">
          {errorMessage(error)}
        </div>
      </div>
      {onRetry ? (
        <Button variant="outline" size="sm" onClick={onRetry}>
          <RefreshCw className="size-3.5" aria-hidden="true" /> 重试
        </Button>
      ) : null}
    </div>
  );
}
