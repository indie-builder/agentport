import { errorMessage } from '../lib/api.js';
import { cn } from '../lib/cn.js';
import { PageNote } from './page.js';
import { ErrorState } from './states.js';
import { Button } from './ui/button.js';

export function CursorListFooter({
  query,
  label = '',
  errorTitle,
  errorVariant = 'state',
  showEndLabel = false,
  disabled = false,
  autoDrain = false,
  drainingLabel,
  retryLabel,
  className,
}: {
  query: {
    hasNextPage: boolean;
    isFetchingNextPage: boolean;
    isFetchNextPageError: boolean;
    error?: unknown;
    fetchNextPage: () => Promise<unknown>;
  };
  label?: string;
  errorTitle?: string;
  errorVariant?: 'state' | 'note';
  showEndLabel?: boolean;
  disabled?: boolean;
  autoDrain?: boolean;
  drainingLabel?: string;
  retryLabel?: string;
  className?: string;
}) {
  const retry = () => {
    void query.fetchNextPage();
  };
  if (query.isFetchNextPageError) {
    if (drainingLabel !== undefined && errorTitle === undefined) {
      return (
        <div className={cn('flex flex-wrap items-center gap-3', className)}>
          <span className="text-xs text-muted-foreground">{drainingLabel}</span>
          <Button variant="outline" size="sm" onClick={retry}>
            {retryLabel ?? `重试加载${label}`}
          </Button>
        </div>
      );
    }
    if (errorVariant === 'note') {
      return (
        <PageNote
          tone="danger"
          title={errorTitle ?? `更多${label}没有加载出来`}
          {...(query.error == null ? {} : { description: errorMessage(query.error) })}
          action={
            <Button variant="outline" size="sm" onClick={retry}>
              {retryLabel ?? '重试'}
            </Button>
          }
        />
      );
    }
    return (
      <div className={cn('flex justify-center', className)}>
        {errorTitle !== undefined ? (
          <ErrorState error={query.error} onRetry={retry} title={errorTitle} />
        ) : (
          <Button variant="outline" size="sm" onClick={retry}>
            {retryLabel ?? `重试加载${label}`}
          </Button>
        )}
      </div>
    );
  }
  if (query.hasNextPage) {
    if (autoDrain) {
      return drainingLabel !== undefined ? (
        <div className={cn('flex flex-wrap items-center gap-3', className)}>
          <span className="text-xs text-muted-foreground">{drainingLabel}</span>
        </div>
      ) : null;
    }
    return (
      <div className={cn('flex justify-center', className)}>
        <Button
          variant="outline"
          size="sm"
          disabled={disabled || query.isFetchingNextPage}
          aria-busy={query.isFetchingNextPage}
          onClick={retry}
        >
          {query.isFetchingNextPage ? '加载中…' : `加载更多${label}`}
        </Button>
      </div>
    );
  }
  return showEndLabel ? (
    <div className="text-center text-xs text-muted-foreground">已到末尾</div>
  ) : null;
}
