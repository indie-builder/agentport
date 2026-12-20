import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import type { ComponentProps, ReactNode, RefObject } from 'react';

import { canAny, RESOURCE_MENU, RESOURCE_SECTIONS } from '../lib/access.js';
import { cn } from '../lib/cn.js';
import { meQuery } from '../lib/queries.js';
import { ConfirmDialog } from './confirm-dialog.js';
import { CursorListFooter } from './cursor-list-footer.js';
import { col, type DataColumn, DataTable } from './data-table.js';
import { DetailInspector, type DetailInspectorProps } from './detail-inspector.js';
import { FilterPopover } from './filter-popover.js';
import { FilterSelect, toOpts } from './filter-select.js';
import { Page, PageBody, PageHeader, PageToolbar, PageTopbar } from './page.js';
import { type RecordRow, RecordRows } from './record-rows.js';
import { RowActionsMenu, RowActionTrigger, useRowActionsMenu } from './row-actions-menu.js';
import { SearchInput } from './search-input.js';
import { ActiveFilterChips, type EmptyFilterChip, EmptyState, ErrorState, LoadingState, mkChip } from './states.js';
import { Card, CardAction, CardContent, CardFooter, CardHeader, CardTitle } from './ui/card.js';
import { defined } from './ui/part-class.js';
import { type ListView, ViewToggle } from './view-toggle.js';

export { col, mkChip, RowActionsMenu, RowActionTrigger, toOpts, useRowActionsMenu };

type CrudCardSpec<T> = {
  title?: ((row: T) => ReactNode) | undefined;
  subtitle?: ((row: T) => ReactNode) | undefined;
  badge?: ((row: T) => ReactNode) | undefined;
  actions?: ((row: T) => ReactNode) | undefined;
  rows?: ((row: T) => RecordRow[]) | undefined;
  footer?: ((row: T) => ReactNode) | undefined;
  onClick?: ((row: T, trigger: HTMLElement) => void) | undefined;
  hover?: 'static' | 'shadow' | 'lift' | undefined;
};

type CrudConfirmSpec = {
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
const SORT_OPTS = [
  { value: 'newest', label: '最新创建' },
  { value: 'name', label: '名称排序' },
];

function CollectionToolbar({
  leadingFilters,
  search,
  onSearchChange,
  searchLabel,
  searchPlaceholder,
  menuFilters,
  filters,
  activeFilterCount,
  sort,
  onSortChange,
  statusText,
  toolbarEnd,
}: {
  leadingFilters?: ReactNode | undefined;
  search?: string | undefined;
  onSearchChange?: ((value: string) => void) | undefined;
  searchLabel: string;
  searchPlaceholder: string;
  menuFilters?: ReactNode | undefined;
  filters?: ReactNode | undefined;
  activeFilterCount?: number | undefined;
  sort?: 'newest' | 'name' | undefined;
  onSortChange?: ((value: 'newest' | 'name') => void) | undefined;
  statusText?: string | null | undefined;
  toolbarEnd?: ReactNode | undefined;
}) {
  return (
    <PageToolbar>
      {leadingFilters && <div className="flex min-w-0 flex-wrap items-center gap-2">{leadingFilters}</div>}
      {onSearchChange && (
        <SearchInput
          label={searchLabel}
          placeholder={searchPlaceholder}
          value={search ?? ''}
          onChange={onSearchChange}
          className="w-56 min-w-0"
        />
      )}
      {menuFilters ? (
        <FilterPopover activeCount={activeFilterCount ?? 0}>{menuFilters}</FilterPopover>
      ) : filters ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2">{filters}</div>
      ) : null}
      {onSortChange && sort && (
        <FilterSelect
          label="资源排序"
          value={sort}
          onValueChange={(v) => (v === 'newest' || v === 'name') && onSortChange(v)}
          options={SORT_OPTS}
          className="w-32"
        />
      )}
      {(statusText || toolbarEnd) && (
        <div className="ml-auto flex min-w-0 flex-wrap items-center gap-3">
          {statusText && (
            <span role="status" className="text-xs text-muted-foreground">
              {statusText}
            </span>
          )}
          {toolbarEnd}
        </div>
      )}
    </PageToolbar>
  );
}

export function ResourceNav({ section, actions }: { section: keyof typeof RESOURCE_SECTIONS; actions?: ReactNode }) {
  const current = RESOURCE_SECTIONS[section];
  const me = useQuery(meQuery);
  const visible = RESOURCE_MENU.filter((i) => canAny(me.data, i.permissionIds));
  return (
    <>
      <PageHeader title={current.label} className="sr-only" />
      <div className="flex min-h-12 flex-wrap items-center gap-4">
        <nav aria-label="资源类型">
          <ul className="inline-flex min-h-8 w-fit max-w-full flex-wrap items-center justify-start gap-x-4 gap-y-2 text-muted-foreground">
            {visible.map(({ to, label: title, icon: Icon }) => (
              <li key={to} className="flex-none">
                <Link
                  to={to}
                  aria-current={to === current.to ? 'page' : undefined}
                  className={cn(
                    "relative inline-flex h-8 flex-none items-center justify-center gap-1.5 rounded-md border border-transparent px-1.5 py-0.5 text-sm font-medium whitespace-nowrap text-muted-foreground transition-[color,background-color,border-color,box-shadow] duration-150 ease-out-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:bg-primary after:opacity-0 after:transition-opacity",
                    to === current.to ? 'text-primary after:opacity-100' : 'hover:text-foreground',
                  )}
                >
                  <Icon data-icon="inline-start" />
                  {title}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        {actions && <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">{actions}</div>}
      </div>
    </>
  );
}

const resourceStatus = (
  status: 'pending' | 'error' | 'success',
  count: number | undefined,
  partial: boolean | undefined,
  label: string,
) =>
  status === 'pending'
    ? '加载中…'
    : status === 'error'
      ? '数量不可用'
      : count !== undefined
        ? `${partial ? '已加载' : '共'} ${count} 个${label}`
        : null;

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
  canExpand?: ((row: T) => boolean) | undefined;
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

const GRID_CLS = 'grid grid-cols-[repeat(auto-fill,minmax(min(100%,256px),1fr))] gap-4 pt-2';
const INTERACTIVE_SEL = 'button,a,input,select,textarea,[role="menuitem"]';

export function CrudCollection<T>(p: CrudCollectionProps<T>) {
  const view = p.view ?? 'table';
  const hasFilters = Boolean(p.search?.trim() || p.filterChips?.length);
  const count = p.count ?? (p.status === 'success' ? p.rows.length : undefined);
  const resLabel = p.section ? RESOURCE_SECTIONS[p.section].label : undefined;
  const showViewToggle = Boolean(p.onViewChange && (p.rows.length > 0 || p.status === 'pending' || hasFilters));
  const showToolbar = Boolean(
    resLabel ||
    p.onSearchChange ||
    p.filters ||
    p.menuFilters ||
    p.leadingFilters ||
    showViewToggle ||
    p.toolbarActions,
  );
  const statusText = resLabel
    ? resourceStatus(p.status, count, p.countPartial, resLabel)
    : p.countLabel && p.status === 'success' && count !== undefined
      ? `${p.countPartial ? '已加载' : '共'} ${count} ${p.countLabel}`
      : null;
  const toolbarEnd =
    p.toolbarActions || showViewToggle ? (
      <>
        {p.toolbarActions}
        {showViewToggle && p.onViewChange && <ViewToggle value={view} onChange={p.onViewChange} />}
      </>
    ) : null;

  const actionsCol = p.columns.find((c) => c.id === 'actions');
  const autoRows = (row: T): RecordRow[] =>
    p.columns
      .filter((c, i) => i > 0 && c.id !== 'actions' && !c.hiddenByDefault && c.cell)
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
            const actions = p.card?.actions ? p.card.actions(row) : actionsCol?.cell?.(row);
            const footer = p.card?.footer?.(row);
            return (
              <li key={key} className="min-w-0">
                <Card
                  hover={p.card?.hover ?? 'shadow'}
                  className="h-full"
                  onClick={
                    onClick
                      ? (e) => {
                          if (!(e.target as HTMLElement).closest(INTERACTIVE_SEL)) onClick(row, e.currentTarget);
                        }
                      : undefined
                  }
                >
                  <CardHeader>
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <CardTitle className="min-w-0 truncate">
                          {p.card?.title ? p.card.title(row) : p.columns[0]?.cell?.(row)}
                        </CardTitle>
                        {p.card?.badge?.(row)}
                      </div>
                      {p.card?.subtitle && (
                        <div className="mt-1 truncate text-xs text-muted-foreground">{p.card.subtitle(row)}</div>
                      )}
                    </div>
                    {actions && <CardAction>{actions}</CardAction>}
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
          hideRowCount={Boolean(showToolbar && statusText)}
          {...defined({
            rowLabel: p.rowLabel,
            storageKey: p.storageKey,
            onRowClick: p.onRowClick,
            rowInteractive: p.rowInteractive,
            renderExpanded: p.renderExpanded,
            canExpand: p.canExpand,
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
              ? () => (p.confirm?.triggerRef?.current?.isConnected ? p.confirm.triggerRef.current : null)
              : undefined
          }
          {...defined({ confirmLabel: p.confirm.confirmLabel, tone: p.confirm.tone })}
        />
      )}
      {p.extra}
    </>
  );

  return (
    <Page>
      <PageTopbar>
        {p.section ? (
          <ResourceNav section={p.section} actions={p.headerActions} />
        ) : (
          <PageHeader
            title={p.title ?? ''}
            eyebrow={p.eyebrow}
            actions={p.headerActions}
            {...defined({ description: p.description })}
          />
        )}
        {showToolbar && (
          <CollectionToolbar
            leadingFilters={p.leadingFilters}
            search={p.search}
            onSearchChange={p.onSearchChange}
            searchLabel={resLabel ? `搜索${resLabel}` : (p.searchPlaceholder ?? `搜索${p.title ?? ''}`)}
            searchPlaceholder={resLabel ? `搜索${resLabel}…` : (p.searchPlaceholder ?? `搜索${p.title ?? ''}…`)}
            menuFilters={p.menuFilters}
            filters={p.filters}
            activeFilterCount={p.activeFilterCount}
            sort={resLabel ? p.sort : undefined}
            onSortChange={resLabel ? p.onSortChange : undefined}
            statusText={statusText}
            toolbarEnd={toolbarEnd}
          />
        )}
      </PageTopbar>
      <PageBody>{body}</PageBody>
    </Page>
  );
}
