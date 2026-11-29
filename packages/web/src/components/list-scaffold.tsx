import type { RowData } from '@tanstack/react-table';
import { GitCompare } from 'lucide-react';
import { type ComponentProps, type ReactNode, useCallback, useRef, useState } from 'react';
import { errorMessage } from '../lib/api.js';
import { cn } from '../lib/cn.js';
import { useDialogClose } from '../lib/dialog-guard.js';
import { ConfirmDialog } from './confirm-dialog.js';
import { CursorListFooter } from './cursor-list-footer.js';
import { type DataColumn, DataTable } from './data-table.js';
import { DialogShell } from './dialog-shell.js';
import { InspectorSheet, type InspectorSheetProps } from './inspector-sheet.js';
import { PageNote } from './page.js';
import { RecordRows } from './record-rows.js';
import { type EmptyFilterChip, EmptyState, ErrorState, LoadingState } from './states.js';
import { StatusBadge } from './status-badge.js';
import { Button } from './ui/button.js';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from './ui/card.js';
import { Dialog } from './ui/dialog.js';
import { FieldError } from './ui/field.js';
import type { ListView } from './view-toggle.js';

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

export interface ActionConfirmState<T> {
  target: T | null;
  pending: boolean;
  error: string | null;
  ask: (item: T) => void;
  close: () => void;
  confirm: () => Promise<boolean>;
}

const CONFIRM_ABORT = new Error('action-confirm-aborted');
type Resolvable<T, R> = R | ((item: T) => R);
const resolveOpt = <T, R>(value: Resolvable<T, R> | undefined, item: T | null): R | undefined =>
  item && value !== undefined
    ? typeof value === 'function'
      ? (value as (item: T) => R)(item)
      : value
    : undefined;

export function useActionConfirm<T>(
  onConfirm: (item: T) => Promise<void>,
  opts?: { onSuccess?: (item: T) => void },
): ActionConfirmState<T> {
  const [target, setTarget] = useState<T | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pendingRef = useRef(false);
  const cbRef = useRef({ onConfirm, onSuccess: opts?.onSuccess });
  cbRef.current = { onConfirm, onSuccess: opts?.onSuccess };
  const ask = useCallback((item: T) => {
    setError(null);
    setTarget(item);
  }, []);
  const close = useCallback(() => {
    if (!pendingRef.current) {
      setError(null);
      setTarget(null);
    }
  }, []);
  const confirm = useCallback(async () => {
    if (!target || pendingRef.current) return false;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    try {
      await cbRef.current.onConfirm(target);
      setTarget(null);
      cbRef.current.onSuccess?.(target);
      return true;
    } catch (err) {
      setError(errorMessage(err));
      return false;
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  }, [target]);
  return { target, pending, error, ask, close, confirm };
}

export function ActionConfirm<T>(props: {
  state: ActionConfirmState<T>;
  title: Resolvable<T, string>;
  description?: Resolvable<T, ReactNode> | undefined;
  confirmLabel?: string | undefined;
  pendingLabel?: string | undefined;
  tone?: 'danger' | 'default' | undefined;
  children?: Resolvable<T, ReactNode> | undefined;
}) {
  const item = useEntitySnapshot(props.state.target);
  const desc = resolveOpt(props.description, item);
  return (
    <ConfirmDialog
      open={props.state.target !== null}
      onClose={props.state.close}
      title={resolveOpt(props.title, item) ?? ''}
      description={typeof desc === 'string' ? desc : ''}
      confirmLabel={
        props.state.pending && props.pendingLabel
          ? props.pendingLabel
          : (props.confirmLabel ?? '删除')
      }
      tone={props.tone ?? 'danger'}
      onError={() => {}}
      onConfirm={async () => {
        if (!(await props.state.confirm())) throw CONFIRM_ABORT;
      }}
    >
      {typeof desc !== 'string' ? desc : null}
      {resolveOpt(props.children, item)}
      {props.state.error ? <FieldError>{props.state.error}</FieldError> : null}
    </ConfirmDialog>
  );
}

export interface EntityCardProps
  extends Pick<ComponentProps<typeof Card>, 'hover' | 'size' | 'gap' | 'muted' | 'className'> {
  title: ReactNode;
  titleAttr?: string | undefined;
  subtitle?: ReactNode | undefined;
  badge?: ReactNode | undefined;
  action?: ReactNode | undefined;
  footer?: ReactNode | undefined;
  onClick?: (() => void) | undefined;
  children?: ReactNode | undefined;
}

export function EntityCard(props: EntityCardProps) {
  const card = (
    <Card
      size={props.size ?? 'sm'}
      hover={props.hover ?? (props.onClick ? 'lift' : 'shadow')}
      {...defined({ gap: props.gap, muted: props.muted })}
      className={cn('h-full', props.className)}
    >
      <CardHeader>
        <CardTitle
          className="min-w-0 truncate"
          {...defined({
            title: props.titleAttr ?? (typeof props.title === 'string' ? props.title : undefined),
          })}
        >
          {props.title}
        </CardTitle>
        {props.subtitle ? <CardDescription>{props.subtitle}</CardDescription> : null}
        {props.badge || props.action ? (
          <CardAction className="flex items-center gap-1.5">
            {props.badge}
            {props.action}
          </CardAction>
        ) : null}
      </CardHeader>
      {props.children != null && props.children !== false ? (
        <CardContent className="flex min-w-0 flex-1 flex-col gap-3">{props.children}</CardContent>
      ) : null}
      {props.footer != null && props.footer !== false ? (
        <CardFooter className="justify-end gap-2">{props.footer}</CardFooter>
      ) : null}
    </Card>
  );
  return props.onClick ? (
    <button
      type="button"
      onClick={props.onClick}
      className="group block h-full w-full cursor-pointer rounded-card text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {card}
    </button>
  ) : (
    card
  );
}

type TableProps<T extends RowData> = Omit<
  ComponentProps<typeof DataTable<T>>,
  'rows' | 'columns' | 'rowKey' | 'label' | 'loading' | 'empty' | 'className'
>;

interface DataViewProps<T extends RowData>
  extends Omit<ListStateBoundaryProps, 'isEmpty' | 'children'>,
    TableProps<T> {
  view: ListView;
  items: T[];
  itemKey: (item: T) => string;
  label: string;
  isEmpty?: boolean | undefined;
  renderCard: (item: T) => ReactNode;
  columns?: DataColumn<T>[] | undefined;
  gridClassName?: string | undefined;
  tableClassName?: string | undefined;
  pagination?: ComponentProps<typeof CursorListFooter> | undefined;
}

function ListDataView<T extends RowData>({
  view,
  items,
  itemKey,
  label,
  isEmpty,
  loadingLayout,
  renderCard,
  columns,
  gridClassName,
  tableClassName,
  pagination,
  rowLabel,
  renderExpanded,
  storageKey,
  initialSorting,
  onRowClick,
  rowInteractive,
  hideRowCount,
  ...boundary
}: DataViewProps<T>) {
  return (
    <ListStateBoundary
      {...boundary}
      isEmpty={isEmpty ?? items.length === 0}
      loadingLayout={loadingLayout ?? (view === 'cards' ? 'cards' : 'rows')}
    >
      {view === 'cards' ? (
        <ul
          aria-label={label}
          className={cn(
            'm-0 grid list-none grid-cols-[repeat(auto-fill,minmax(min(100%,256px),1fr))] gap-4 p-0 pt-2',
            gridClassName,
          )}
        >
          {items.map((item) => (
            <li key={itemKey(item)} className="min-w-0">
              {renderCard(item)}
            </li>
          ))}
        </ul>
      ) : (
        <DataTable
          rows={items}
          columns={columns ?? []}
          rowKey={itemKey}
          label={label}
          {...defined({
            rowLabel,
            renderExpanded,
            storageKey,
            initialSorting,
            onRowClick,
            rowInteractive,
            hideRowCount,
            className: tableClassName,
          })}
        />
      )}
      {pagination ? <CursorListFooter {...pagination} /> : null}
    </ListStateBoundary>
  );
}

export { ListDataView as DataView };

export interface DetailSheetSection {
  title?: string | undefined;
  rows: ComponentProps<typeof RecordRows>['rows'];
}

export function DetailSheet<T>(
  props: Pick<
    InspectorSheetProps,
    'size' | 'closeDisabled' | 'finalFocus' | 'className' | 'onOpenChangeComplete'
  > & {
    item: T | null | undefined;
    onClose: () => void;
    title: Resolvable<T, string>;
    description?: Resolvable<T, ReactNode> | undefined;
    badge?: Resolvable<T, ReactNode> | undefined;
    actions?: Resolvable<T, ReactNode> | undefined;
    footer?: Resolvable<T, ReactNode> | undefined;
    sections?: Resolvable<T, readonly DetailSheetSection[]> | undefined;
    children?: Resolvable<T, ReactNode> | undefined;
  },
) {
  const snap = useEntitySnapshot(props.item);
  const resolvedSections = (resolveOpt(props.sections, snap) ?? []).filter(
    (s) => s.rows.length > 0,
  );
  return (
    <InspectorSheet
      open={props.item !== null && props.item !== undefined}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
      title={resolveOpt(props.title, snap) ?? ''}
      size={props.size}
      closeDisabled={props.closeDisabled}
      className={props.className}
      onOpenChangeComplete={props.onOpenChangeComplete}
      description={resolveOpt(props.description, snap)}
      eyebrow={resolveOpt(props.badge, snap)}
      actions={resolveOpt(props.actions, snap)}
      footer={resolveOpt(props.footer, snap)}
      {...defined({ finalFocus: props.finalFocus })}
    >
      {snap ? (
        <div className="flex flex-col gap-5">
          {resolvedSections.map((s) => (
            <section
              key={s.title ?? s.rows.map((r) => r.label).join('|')}
              className="flex flex-col gap-2"
            >
              {s.title ? (
                <h3 className="text-xs font-medium text-muted-foreground">{s.title}</h3>
              ) : null}
              <RecordRows rows={s.rows} />
            </section>
          ))}
          {resolveOpt(props.children, snap)}
        </div>
      ) : null}
    </InspectorSheet>
  );
}
