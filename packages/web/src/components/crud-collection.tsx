import type { RowData } from '@tanstack/react-table';
import type { ComponentProps, ReactNode, RefObject } from 'react';
import type { RESOURCE_SECTIONS } from '../lib/access.js';
import { cn } from '../lib/cn.js';
import { ConfirmDialog } from './confirm-dialog.js';
import { CursorListFooter } from './cursor-list-footer.js';
import { type DataColumn, DataTable } from './data-table.js';
import { DetailInspector, type DetailInspectorProps } from './detail-inspector.js';
import { FilterPopover } from './filter-popover.js';
import { Page, PageBody, PageHeader, PageToolbar, PageTopbar } from './page.js';
import { type RecordRow, RecordRows } from './record-rows.js';
import { ResourcePage } from './resource-page.js';
import { SearchInput } from './search-input.js';
import {
  ActiveFilterChips,
  type EmptyFilterChip,
  EmptyState,
  ErrorState,
  LoadingState,
} from './states.js';
import { Card, CardAction, CardContent, CardFooter, CardHeader, CardTitle } from './ui/card.js';
import { defined } from './ui/part-class.js';
import { type ListView, ViewToggle } from './view-toggle.js';

export type CrudCardSpec<T> = {
  title: (row: T) => ReactNode;
  subtitle?: ((row: T) => ReactNode) | undefined;
  badge?: ((row: T) => ReactNode) | undefined;
  actions?: ((row: T) => ReactNode) | undefined;
  rows?: ((row: T) => RecordRow[]) | undefined;
  footer?: ((row: T) => ReactNode) | undefined;
  onClick?: ((row: T, trigger: HTMLElement) => void) | undefined;
  hover?: 'static' | 'shadow' | 'lift' | undefined;
};

export type CrudConfirmSpec = {
  open: boolean;
  title: string;
  description: string;
  confirmLabel?: string | undefined;
  tone?: 'danger' | 'default' | undefined;
  onConfirm: () => Promise<unknown>;
  onClose: () => void;
  triggerRef?: RefObject<HTMLElement | null> | undefined;
};

type EmptyProps = ComponentProps<typeof EmptyState>;

export type CrudCollectionProps<T> = {
  section?: keyof typeof RESOURCE_SECTIONS | undefined;
  title?: string | undefined;
  description?: string | undefined;
  eyebrow?: ReactNode | undefined;
  headerActions?: ReactNode | undefined;
  sort?: 'newest' | 'name' | undefined;
  onSortChange?: ((next: 'newest' | 'name') => void) | undefined;
  rows: T[];
  rowKey: (row: T) => string;
  rowLabel?: ((row: T) => string) | undefined;
  columns: DataColumn<T>[];
  tableLabel?: string | undefined;
  storageKey?: string | undefined;
  onRowClick?: ((row: T, trigger: HTMLElement) => void) | undefined;
  rowInteractive?: ((row: T) => boolean) | undefined;
  renderExpanded?: ((row: T) => ReactNode | null) | undefined;
  view?: ListView | undefined;
  onViewChange?: ((view: ListView) => void) | undefined;
  card?: CrudCardSpec<T> | undefined;
  renderCard?: ((row: T) => ReactNode) | undefined;
  cardGridClassName?: string | undefined;
  search?: string | undefined;
  onSearchChange?: ((value: string) => void) | undefined;
  searchPlaceholder?: string | undefined;
  leadingFilters?: ReactNode | undefined;
  filters?: ReactNode | undefined;
  menuFilters?: ReactNode | undefined;
  activeFilterCount?: number | undefined;
  filterChips?: readonly EmptyFilterChip[] | undefined;
  onClearFilters?: (() => void) | undefined;
  toolbarActions?: ReactNode | undefined;
  status: 'pending' | 'error' | 'success';
  error?: unknown;
  onRetry?: (() => void) | undefined;
  count?: number | undefined;
  countLabel?: string | undefined;
  countPartial?: boolean | undefined;
  loadingRows?: number | undefined;
  empty: EmptyProps;
  filteredEmpty?: EmptyProps | undefined;
  beforeContent?: ReactNode | undefined;
  cursorFooter?: ComponentProps<typeof CursorListFooter> | undefined;
  inspector?: DetailInspectorProps<T> | undefined;
  confirm?: CrudConfirmSpec | null | undefined;
  extra?: ReactNode | undefined;
};

const GRID_CLS = 'grid grid-cols-[repeat(auto-fill,minmax(min(100%,288px),1fr))] gap-4 pt-1';
const INTERACTIVE_SEL = 'button,a,input,select,textarea,[role="menuitem"]';

export function CrudCollection<T extends RowData>(p: CrudCollectionProps<T>) {
  const view = p.view ?? 'table';
  const hasFilters = Boolean(p.search?.trim() || p.filterChips?.length);
  const count = p.count ?? (p.status === 'success' ? p.rows.length : undefined);
  const toolbarEnd = (
    <>
      {p.toolbarActions}
      {p.onViewChange && <ViewToggle value={view} onChange={p.onViewChange} />}
    </>
  );

  const autoRows = (row: T): RecordRow[] =>
    p.columns
      .filter((c, i) => i > 0 && !c.hiddenByDefault && c.cell)
      .map((c) => ({ label: c.header, value: c.cell?.(row) ?? '—', mono: Boolean(c.numeric) }));

  const body = (
    <>
      {p.beforeContent}
      {p.filterChips && p.filterChips.length > 0 && (
        <ActiveFilterChips filters={p.filterChips} onClearAll={p.onClearFilters} />
      )}
      {p.status === 'pending' ? (
        <LoadingState rows={p.loadingRows ?? 4} layout={view === 'cards' ? 'cards' : 'rows'} />
      ) : p.status === 'error' && p.rows.length === 0 ? (
        <ErrorState error={p.error} {...defined({ onRetry: p.onRetry })} />
      ) : p.rows.length === 0 ? (
        <EmptyState
          {...(hasFilters && p.filteredEmpty ? p.filteredEmpty : p.empty)}
          activeFilters={hasFilters ? p.filterChips : undefined}
        />
      ) : view === 'cards' ? (
        <ul className={cn(GRID_CLS, p.cardGridClassName)}>
          {p.rows.map((row) => {
            const key = p.rowKey(row);
            if (p.renderCard) return <li key={key}>{p.renderCard(row)}</li>;
            const onClick = p.card?.onClick ?? p.onRowClick;
            const rows = p.card?.rows ? p.card.rows(row) : autoRows(row);
            const footer = p.card?.footer?.(row);
            return (
              <li key={key} className="min-w-0">
                <Card
                  hover={p.card?.hover ?? (onClick ? 'lift' : 'shadow')}
                  className="h-full"
                  onClick={
                    onClick
                      ? (e) => {
                          if (!(e.target as HTMLElement).closest(INTERACTIVE_SEL))
                            onClick(row, e.currentTarget);
                        }
                      : undefined
                  }
                >
                  <CardHeader>
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <CardTitle className="min-w-0 truncate">
                          {p.card ? p.card.title(row) : p.columns[0]?.cell?.(row)}
                        </CardTitle>
                        {p.card?.badge?.(row)}
                      </div>
                      {p.card?.subtitle && (
                        <div className="mt-1 truncate text-xs text-muted-foreground">
                          {p.card.subtitle(row)}
                        </div>
                      )}
                    </div>
                    {p.card?.actions && <CardAction>{p.card.actions(row)}</CardAction>}
                  </CardHeader>
                  {rows.length > 0 && (
                    <CardContent>
                      <RecordRows rows={rows} />
                    </CardContent>
                  )}
                  {footer && <CardFooter>{footer}</CardFooter>}
                </Card>
              </li>
            );
          })}
        </ul>
      ) : (
        <DataTable
          rows={p.rows}
          columns={p.columns}
          rowKey={p.rowKey}
          label={p.tableLabel ?? p.title ?? '列表'}
          {...defined({
            rowLabel: p.rowLabel,
            storageKey: p.storageKey,
            onRowClick: p.onRowClick,
            rowInteractive: p.rowInteractive,
            renderExpanded: p.renderExpanded,
          })}
        />
      )}
      {p.cursorFooter && <CursorListFooter {...p.cursorFooter} />}
      {p.inspector && <DetailInspector {...p.inspector} />}
      {p.confirm && (
        <ConfirmDialog
          open={p.confirm.open}
          onClose={p.confirm.onClose}
          title={p.confirm.title}
          description={p.confirm.description}
          onConfirm={p.confirm.onConfirm}
          finalFocus={
            p.confirm.triggerRef
              ? () =>
                  p.confirm?.triggerRef?.current?.isConnected ? p.confirm.triggerRef.current : null
              : undefined
          }
          {...defined({ confirmLabel: p.confirm.confirmLabel, tone: p.confirm.tone })}
        />
      )}
      {p.extra}
    </>
  );

  if (p.section) {
    return (
      <ResourcePage
        section={p.section}
        query={p.search ?? ''}
        onQueryChange={p.onSearchChange ?? (() => {})}
        status={p.status}
        count={count}
        leadingFilters={p.leadingFilters}
        filters={p.filters}
        menuFilters={p.menuFilters}
        actions={p.headerActions}
        toolbarActions={toolbarEnd}
        {...defined({ countPartial: p.countPartial, activeFilterCount: p.activeFilterCount })}
        {...(p.sort && p.onSortChange ? { sort: p.sort, onSortChange: p.onSortChange } : {})}
      >
        {body}
      </ResourcePage>
    );
  }

  return (
    <Page>
      <PageTopbar>
        <PageHeader
          title={p.title ?? ''}
          eyebrow={p.eyebrow}
          actions={p.headerActions}
          {...defined({ description: p.description })}
        />
        {(p.onSearchChange ||
          p.filters ||
          p.menuFilters ||
          p.leadingFilters ||
          p.onViewChange ||
          p.toolbarActions) && (
          <PageToolbar>
            {p.leadingFilters && (
              <div className="flex min-w-0 flex-wrap items-center gap-2">{p.leadingFilters}</div>
            )}
            {p.onSearchChange && (
              <SearchInput
                label={p.searchPlaceholder ?? `搜索${p.title ?? ''}`}
                placeholder={p.searchPlaceholder ?? `搜索${p.title ?? ''}…`}
                value={p.search ?? ''}
                onChange={p.onSearchChange}
                className="w-56 min-w-0"
              />
            )}
            {p.menuFilters ? (
              <FilterPopover activeCount={p.activeFilterCount ?? 0}>{p.menuFilters}</FilterPopover>
            ) : p.filters ? (
              <div className="flex min-w-0 flex-wrap items-center gap-2">{p.filters}</div>
            ) : null}
            <div className="ml-auto flex min-w-0 flex-wrap items-center gap-3">
              {p.countLabel && p.status === 'success' && count !== undefined && (
                <span role="status" className="text-xs text-muted-foreground">
                  {p.countPartial ? '已加载' : '共'} {count} {p.countLabel}
                </span>
              )}
              {toolbarEnd}
            </div>
          </PageToolbar>
        )}
      </PageTopbar>
      <PageBody>{body}</PageBody>
    </Page>
  );
}
