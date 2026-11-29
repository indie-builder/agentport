import { GitCompare } from 'lucide-react';
import { type ComponentProps, type ReactNode, useRef } from 'react';
import { errorMessage } from '../lib/api.js';
import { cn } from '../lib/cn.js';
import { useDialogClose } from '../lib/dialog-guard.js';
import { DialogShell } from './dialog-shell.js';
import { PageNote } from './page.js';
import { type EmptyFilterChip, EmptyState, ErrorState, LoadingState } from './states.js';
import { StatusBadge } from './status-badge.js';
import { Button } from './ui/button.js';
import { Dialog } from './ui/dialog.js';

function defined<T extends Record<string, unknown>>(
  obj: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out as { [K in keyof T]?: Exclude<T[K], undefined> };
}

export type StatusTone = NonNullable<ComponentProps<typeof StatusBadge>['tone']>;

export interface StatusMapEntry {
  label: string;
  tone?: StatusTone | undefined;
}

export function MappedStatusBadge<T extends string>({
  value,
  map,
  fallback,
  className,
}: {
  value: T;
  map: Readonly<Partial<Record<T, StatusMapEntry>>>;
  fallback?: StatusMapEntry | undefined;
  className?: string | undefined;
}) {
  const entry = map[value] ?? fallback ?? { label: value, tone: 'default' as const };
  return (
    <StatusBadge tone={entry.tone ?? 'default'} {...defined({ className })}>
      {entry.label}
    </StatusBadge>
  );
}

export interface ListStateBoundaryProps {
  isLoading: boolean;
  error?: unknown;
  onRetry?: (() => void) | undefined;
  errorTitle?: string | undefined;
  refreshError?: unknown;
  refreshErrorTitle?: string | undefined;
  loadingRows?: number | undefined;
  loadingLayout?: 'rows' | 'cards' | 'list' | undefined;
  isEmpty: boolean;
  isFiltered?: boolean | undefined;
  activeFilters?: readonly EmptyFilterChip[] | undefined;
  onClearFilters?: (() => void) | undefined;
  empty?:
    | {
        title: string;
        description?: ReactNode | undefined;
        variant?: ComponentProps<typeof EmptyState>['variant'];
        specimen?: ComponentProps<typeof EmptyState>['specimen'];
        icon?: ReactNode | undefined;
        scale?: ComponentProps<typeof EmptyState>['scale'];
        action?: ReactNode | undefined;
        secondaryAction?: ReactNode | undefined;
        footer?: ReactNode | undefined;
      }
    | undefined;
  filteredEmpty?:
    | {
        title?: string | undefined;
        description?: ReactNode | undefined;
        scale?: ComponentProps<typeof EmptyState>['scale'];
        action?: ReactNode | undefined;
      }
    | undefined;
  children: ReactNode;
}

export function ListStateBoundary({
  isLoading,
  error,
  onRetry,
  errorTitle,
  refreshError,
  refreshErrorTitle = '刷新失败',
  loadingRows = 4,
  loadingLayout = 'rows',
  isEmpty,
  isFiltered = false,
  activeFilters,
  onClearFilters,
  empty,
  filteredEmpty,
  children,
}: ListStateBoundaryProps) {
  if (isLoading) return <LoadingState rows={loadingRows} layout={loadingLayout} />;
  if (error) return <ErrorState error={error} {...defined({ title: errorTitle, onRetry })} />;
  if (isEmpty) {
    if (isFiltered) {
      const action =
        filteredEmpty?.action ??
        (onClearFilters ? (
          <Button variant="outline" size="sm" onClick={onClearFilters}>
            清除全部筛选
          </Button>
        ) : undefined);
      return (
        <EmptyState
          variant="filter"
          scale={filteredEmpty?.scale ?? 'section'}
          title={filteredEmpty?.title ?? '没有符合条件的内容'}
          {...defined({ description: filteredEmpty?.description, activeFilters, action })}
        />
      );
    }
    return (
      <EmptyState
        variant={empty?.variant ?? 'stage'}
        scale={empty?.scale ?? 'section'}
        title={empty?.title ?? '暂无数据'}
        {...defined({
          specimen: empty?.specimen,
          icon: empty?.icon,
          description: empty?.description,
          action: empty?.action,
          secondaryAction: empty?.secondaryAction,
          footer: empty?.footer,
        })}
      />
    );
  }

  return (
    <>
      {refreshError ? (
        <PageNote
          tone="danger"
          title={refreshErrorTitle}
          description={errorMessage(refreshError)}
          action={
            onRetry ? (
              <Button variant="outline" size="sm" onClick={onRetry}>
                重试
              </Button>
            ) : undefined
          }
        />
      ) : null}
      {children}
    </>
  );
}

const SIDEBAR_WIDTH_CLASS = {
  '220px': 'md:grid-cols-[220px_minmax(0,1fr)]',
  '280px': 'md:grid-cols-[280px_minmax(0,1fr)]',
  '320px': 'md:grid-cols-[320px_minmax(0,1fr)]',
} as const;

export function SplitSidebarLayout({
  sidebar,
  children,
  sidebarWidth = '220px',
  divided = false,
  className,
  sidebarClassName,
  mainClassName,
}: {
  sidebar: ReactNode;
  children: ReactNode;
  sidebarWidth?: keyof typeof SIDEBAR_WIDTH_CLASS | undefined;
  divided?: boolean | undefined;
  className?: string | undefined;
  sidebarClassName?: string | undefined;
  mainClassName?: string | undefined;
}) {
  return (
    <div
      className={cn(
        'grid min-w-0 gap-5 md:items-start',
        SIDEBAR_WIDTH_CLASS[sidebarWidth],
        className,
      )}
    >
      <aside className={cn('flex min-w-0 flex-col gap-2', sidebarClassName)}>{sidebar}</aside>
      <div
        className={cn(
          'flex min-w-0 flex-col gap-4',
          divided && 'md:border-l md:border-line md:pl-5',
          mainClassName,
        )}
      >
        {children}
      </div>
    </div>
  );
}

function keyedLines(lines: readonly string[], prefix: string) {
  const counts = new Map<string, number>();
  return lines.map((line) => {
    const occurrence = (counts.get(line) ?? 0) + 1;
    counts.set(line, occurrence);
    return { key: `${prefix}-${line}-${occurrence}`, line };
  });
}

export interface DiffViewerDialogProps {
  open?: boolean | undefined;
  onClose: () => void;
  title: string;
  description?: string | undefined;
  addedLines: readonly string[];
  removedLines: readonly string[];
  addedLabel?: string | undefined;
  removedLabel?: string | undefined;
  mode?: 'split' | 'unified' | undefined;
  isLoading?: boolean | undefined;
  error?: unknown;
  onRetry?: (() => void) | undefined;
  emptyTitle?: string | undefined;
  headerSlot?: ReactNode | undefined;
  footerSlot?: ReactNode | undefined;
  className?: string | undefined;
  finalFocus?: ComponentProps<typeof DialogShell>['finalFocus'];
}

export function DiffViewerDialog({
  open = true,
  onClose,
  title,
  description,
  addedLines,
  removedLines,
  addedLabel = '新增行',
  removedLabel = '删除行',
  mode = 'split',
  isLoading = false,
  error,
  onRetry,
  emptyTitle = '两个版本无差异',
  headerSlot,
  footerSlot,
  className,
  finalFocus,
}: DiffViewerDialogProps) {
  const dialog = useDialogClose(onClose, open);
  const added = keyedLines(addedLines, 'add');
  const removed = keyedLines(removedLines, 'del');
  const isEmpty = !isLoading && !error && added.length === 0 && removed.length === 0;
  const groups = [
    { id: 'add', label: addedLabel, prefix: '+', tone: 'text-success', entries: added },
    { id: 'del', label: removedLabel, prefix: '−', tone: 'text-danger', entries: removed },
  ] as const;

  return (
    <Dialog
      open={dialog.open}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      onOpenChange={(next) => {
        if (!next) dialog.close();
      }}
    >
      <DialogShell
        title={title}
        {...defined({ description, finalFocus })}
        className={cn('max-w-215 sm:max-w-215', className)}
      >
        <div className="flex min-w-0 flex-col gap-4">
          {headerSlot}
          {isLoading ? <LoadingState rows={3} /> : null}
          {error ? <ErrorState error={error} {...defined({ onRetry })} /> : null}
          {isEmpty ? (
            <EmptyState
              variant="idle"
              scale="inline"
              icon={<GitCompare aria-hidden="true" />}
              title={emptyTitle}
            />
          ) : null}
          {!isLoading && !error && !isEmpty ? (
            mode === 'split' ? (
              <div className="grid min-w-0 gap-3 sm:grid-cols-2">
                {groups.map((col) => (
                  <div key={col.id} className="flex min-w-0 flex-col gap-1">
                    <span className={cn('text-xs font-medium', col.tone)}>{col.label}</span>
                    {col.entries.length === 0 ? (
                      <span className="text-xs text-muted-foreground">无</span>
                    ) : (
                      <ul className="flex flex-col gap-0.5 font-mono text-2xs">
                        {col.entries.map((e) => (
                          <li
                            key={e.key}
                            className={cn('whitespace-pre-wrap break-words', col.tone)}
                          >
                            {col.prefix} {e.line}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <ul className="flex min-w-0 flex-col gap-0.5 font-mono text-2xs">
                {[groups[1], groups[0]].flatMap((col) =>
                  col.entries.map((e) => (
                    <li key={e.key} className={cn('whitespace-pre-wrap break-words', col.tone)}>
                      {col.prefix} {e.line}
                    </li>
                  )),
                )}
              </ul>
            )
          ) : null}
          {footerSlot}
        </div>
      </DialogShell>
    </Dialog>
  );
}

export function useEntitySnapshot<T>(entity: T | null | undefined): T | null {
  const ref = useRef<T | null>(null);
  if (entity !== null && entity !== undefined) ref.current = entity;
  return entity ?? ref.current;
}
