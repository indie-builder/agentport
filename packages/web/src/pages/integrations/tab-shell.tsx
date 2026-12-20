import type { ApiToken, WebhookEndpoint } from '@agentport/shared';
import * as I from 'lucide-react';
import type { ReactNode } from 'react';

import { ConfirmDialog } from '../../components/confirm-dialog.js';
import * as CC from '../../components/crud-collection.js';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { DataTable } from '../../components/data-table.js';
import { DetailInspector, type DetailInspectorProps, useInspector } from '../../components/detail-inspector.js';
import { FilterPopover } from '../../components/filter-popover.js';
import { FilterSelect } from '../../components/filter-select.js';
import * as S from '../../components/integrations/shared.js';
import { PageToolbar } from '../../components/page.js';
import { type RecordRow, RecordRows } from '../../components/record-rows.js';
import type { RowActionItem } from '../../components/row-actions-menu.js';
import { SearchInput } from '../../components/search-input.js';
import { ActiveFilterChips, EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '../../components/ui/card.js';
import { defined } from '../../components/ui/part-class.js';
import { type ListView, ViewToggle } from '../../components/view-toggle.js';
import { formatDateTime } from '../../lib/format.js';
import * as q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { type ColSpec, mkCols } from '../_shared-columns.js';

export type TokenStatus = 'all' | 'active' | 'revoked';
export type HookStatus = 'all' | 'enabled' | 'disabled';
export type HookDir = 'all' | 'outbound' | 'inbound';
export type ImPlatformFilter = 'all' | 'feishu' | 'wecom' | 'dingtalk' | 'slack';
export type SearchPatch = {
  q?: string | undefined;
  tokenStatus?: TokenStatus | undefined;
  webhookStatus?: HookStatus | undefined;
  direction?: HookDir | undefined;
  imPlatform?: ImPlatformFilter | undefined;
  view?: ListView | undefined;
};
export type FilterSpec = [keyof SearchPatch, string, string, string, { value: string; label: string }[], string];
type CursorQuery = NonNullable<CC.CrudCollectionProps<unknown>['cursorFooter']>['query'] & {
  isPending: boolean;
  isError: boolean;
  isSuccess: boolean;
  error: unknown;
  refetch: () => Promise<unknown>;
};

const GRID_CLS = 'grid grid-cols-[repeat(auto-fill,minmax(min(100%,256px),1fr))] gap-4 pt-2';
const INTERACTIVE_SEL = 'button,a,input,select,textarea,[role="menuitem"]';

export const span = (cls: string, text: string) => <span className={cls}>{text}</span>;
export const dtCell = (v: string | null) => S.trunc(formatDateTime(v), 'text-xs tabular-nums text-muted-foreground');
export const hookBadge = (e: WebhookEndpoint) => (
  <StatusBadge tone={e.enabled ? 'success' : e.disabledReason ? 'danger' : 'default'}>
    {e.enabled ? '已启用' : '已停用'}
  </StatusBadge>
);
export const tokenBadge = (t: ApiToken) => {
  const st = S.tokenState(t);
  return <StatusBadge tone={st.tone}>{st.label}</StatusBadge>;
};
export const monoList = (items: [string, string][]) => (
  <ul className="flex flex-col gap-2">
    {items.map(([label, code]) => (
      <li key={code} className="flex items-center justify-between gap-2 text-xs">
        <span className="min-w-0 truncate text-fg">{label}</span>
        <StatusBadge tone="mono">{code}</StatusBadge>
      </li>
    ))}
  </ul>
);
export const runAction = async (fn: () => Promise<unknown>, msg: string) => {
  try {
    await fn();
    toastSuccess(msg);
  } catch (err) {
    toastError(err);
  }
};

export type SharedTabProps = {
  canManage: boolean;
  view: ListView;
  query: string;
  patch: (s: SearchPatch) => void;
  onCreate: () => void;
};

export function IntegrationTab<T extends { id: string; name: string }>(
  p: SharedTabProps & {
    queryRes: CursorQuery;
    allRows: T[];
    rows: T[];
    cols: ColSpec<T>[];
    cardRows: (r: T) => RecordRow[];
    badge: (r: T) => ReactNode;
    meta: [string, string, string, string, string, string, string, string, string];
    filterSpecs: FilterSpec[];
    canAct?: (r: T) => boolean;
    menuItems: (r: T) => (RowActionItem | false | null | undefined)[];
    inspector: Omit<DetailInspectorProps<T>, 'item' | 'onClose' | 'triggerRef'>;
    confirm: CC.CrudCollectionProps<T>['confirm'];
    inspectorRef?: ReturnType<typeof useInspector<T>>;
  },
) {
  const rowMenu = CC.useRowActionsMenu<T>();
  const ownInsp = useInspector<T>();
  const insp = p.inspectorRef ?? ownInsp;
  const [tableLabel, storageKey, searchPlaceholder, countLabel, eTitle, eDesc, eBtn, fTitle, errTitle] = p.meta;
  const chips = [
    ...CC.mkChip('q', '关键词', p.query.trim() || false, () => p.patch({ q: undefined })),
    ...p.filterSpecs.flatMap(([k, val, , chip, o]) =>
      CC.mkChip(k, chip, val !== 'all' && (o.find((x) => x.value === val)?.label ?? val), () =>
        p.patch({ [k]: undefined }),
      ),
    ),
  ];
  const hasFilters = chips.length > 0;
  const clearFilters = () =>
    p.patch({ q: undefined, ...Object.fromEntries(p.filterSpecs.map(([k]) => [k, undefined])) });
  const drainKey = JSON.stringify([storageKey, p.query.trim(), p.filterSpecs.map(([k, val]) => [k, val])]);
  const { capped, draining } = q.useDrainPages(p.queryRes, hasFilters, q.DEFAULT_MAX_DRAIN_PAGES, drainKey);
  const inspected = insp.item ? (p.allRows.find((r) => r.id === insp.item?.id) ?? insp.item) : null;
  const columns = mkCols<T>([
    ...p.cols,
    ...(p.canManage
      ? [
          [
            'actions',
            '操作',
            (r) =>
              p.canAct && !p.canAct(r) ? null : (
                <CC.RowActionTrigger menu={rowMenu} row={r} label={`更多操作 ${r.name}`} />
              ),
            '72',
            'E',
          ] satisfies ColSpec<T>,
        ]
      : []),
  ]);
  const [inlineFilter, ...extraFilters] = p.filterSpecs;
  const extraActiveCount = extraFilters.filter(([, val]) => val !== 'all').length;
  const status =
    p.queryRes.isPending || (draining && !p.rows.length) ? 'pending' : p.queryRes.isError ? 'error' : 'success';
  const showViewToggle = p.rows.length > 0 || status === 'pending' || hasFilters;
  const statusText =
    status === 'success' ? `${p.queryRes.hasNextPage ? '已加载' : '共'} ${p.rows.length} ${countLabel}` : null;

  return (
    <>
      <PageToolbar>
        <SearchInput
          label={searchPlaceholder}
          placeholder={searchPlaceholder}
          value={p.query}
          onChange={(v) => p.patch({ q: v || undefined })}
          className="w-56 min-w-0"
        />
        {inlineFilter && (
          <FilterSelect
            value={inlineFilter[1]}
            onValueChange={(v) => p.patch({ [inlineFilter[0]]: v === 'all' ? undefined : v })}
            options={inlineFilter[4]}
            label={inlineFilter[2]}
            className={inlineFilter[5]}
          />
        )}
        {extraFilters.length > 0 && (
          <FilterPopover activeCount={extraActiveCount}>
            <div className="flex flex-col gap-2">
              {extraFilters.map(([k, val, lbl, chip, o]) => (
                <div key={k} className="flex flex-col gap-1">
                  <span className="text-xs text-muted-foreground">{chip}</span>
                  <FilterSelect
                    value={val}
                    onValueChange={(v) => p.patch({ [k]: v === 'all' ? undefined : v })}
                    options={o}
                    label={lbl}
                    className="w-full"
                  />
                </div>
              ))}
            </div>
          </FilterPopover>
        )}
        {(statusText || showViewToggle) && (
          <div className="ml-auto flex min-w-0 flex-wrap items-center gap-3">
            {statusText && (
              <span role="status" className="text-xs text-muted-foreground">
                {statusText}
              </span>
            )}
            {showViewToggle && <ViewToggle value={p.view} onChange={(view) => p.patch({ view })} />}
          </div>
        )}
      </PageToolbar>

      {chips.length > 0 && <ActiveFilterChips filters={chips} onClearAll={clearFilters} />}

      {status === 'pending' ? (
        <LoadingState rows={4} layout={p.view === 'cards' ? 'cards' : 'rows'} />
      ) : status === 'error' && p.rows.length === 0 ? (
        <ErrorState error={p.queryRes.error} onRetry={() => void p.queryRes.refetch()} />
      ) : p.rows.length === 0 ? (
        hasFilters ? (
          <EmptyState
            variant="filter"
            scale="section"
            title={fTitle}
            activeFilters={chips}
            action={
              <Button variant="outline" size="sm" onClick={clearFilters}>
                清除全部筛选
              </Button>
            }
          />
        ) : (
          <EmptyState
            variant="stage"
            scale="section"
            specimen="integrations"
            title={eTitle}
            description={eDesc}
            action={
              p.canManage ? (
                <Button variant="outline" size="sm" onClick={p.onCreate}>
                  <I.Plus data-icon="inline-start" aria-hidden="true" /> {eBtn}
                </Button>
              ) : undefined
            }
            footer={p.canManage ? undefined : '当前账户没有管理集成的权限。'}
          />
        )
      ) : p.view === 'cards' ? (
        <ul className={GRID_CLS}>
          {p.rows.map((row) => {
            const rows = p.cardRows(row);
            const showMenu = p.canManage && (!p.canAct || p.canAct(row));
            return (
              <li key={row.id} className="min-w-0">
                <Card
                  hover="shadow"
                  className="h-full"
                  onClick={(e) => {
                    if (!(e.target as HTMLElement).closest(INTERACTIVE_SEL)) insp.open(row, e.currentTarget);
                  }}
                >
                  <CardHeader>
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <CardTitle className="min-w-0 truncate">{columns[0]?.cell?.(row) ?? row.name}</CardTitle>
                      {p.badge(row)}
                    </div>
                    {showMenu && (
                      <CardAction>
                        <CC.RowActionTrigger menu={rowMenu} row={row} label={`更多操作 ${row.name}`} />
                      </CardAction>
                    )}
                  </CardHeader>
                  {rows.length > 0 && (
                    <CardContent>
                      <RecordRows rows={rows} />
                    </CardContent>
                  )}
                </Card>
              </li>
            );
          })}
        </ul>
      ) : (
        <DataTable
          rows={p.rows}
          columns={columns}
          rowKey={(r) => r.id}
          rowLabel={(r) => r.name}
          label={tableLabel}
          storageKey={storageKey}
          hideRowCount={Boolean(statusText)}
          onRowClick={insp.open}
        />
      )}

      <CursorListFooter
        className="pt-2"
        query={p.queryRes}
        autoDrain={hasFilters && !capped}
        errorVariant="note"
        errorTitle={errTitle}
      />
      <DetailInspector {...p.inspector} item={inspected} onClose={insp.close} triggerRef={insp.triggerRef} />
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
      <CC.RowActionsMenu menu={rowMenu} items={p.menuItems} />
    </>
  );
}
