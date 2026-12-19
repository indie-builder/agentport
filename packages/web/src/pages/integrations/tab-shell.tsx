import type { ApiToken, WebhookEndpoint } from '@agentport/shared';
import * as I from 'lucide-react';
import type { ReactNode } from 'react';

import * as CC from '../../components/crud-collection.js';
import { type DetailInspectorProps, useInspector } from '../../components/detail-inspector.js';
import { FilterSelect } from '../../components/filter-select.js';
import * as S from '../../components/integrations/shared.js';
import type { RowActionItem } from '../../components/row-actions-menu.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import type { ListView } from '../../components/view-toggle.js';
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
  error: unknown;
  refetch: () => Promise<unknown>;
};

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
  headerActions: ReactNode;
  tabsList: ReactNode;
  onCreate: () => void;
};

export function IntegrationTab<T extends { id: string; name: string }>(
  p: SharedTabProps & {
    queryRes: CursorQuery;
    allRows: T[];
    rows: T[];
    cols: ColSpec<T>[];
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
  const actCol: ColSpec<T>[] = p.canManage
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
        ],
      ]
    : [];

  return (
    <CC.CrudCollection
      title="集成"
      headerActions={p.headerActions}
      leadingFilters={p.tabsList}
      rowKey={(r) => r.id}
      rowLabel={(r) => r.name}
      rows={p.rows}
      columns={mkCols<T>([...p.cols, ...actCol])}
      tableLabel={tableLabel}
      storageKey={storageKey}
      view={p.view}
      onViewChange={(view) => p.patch({ view })}
      search={p.query}
      onSearchChange={(v) => p.patch({ q: v || undefined })}
      searchPlaceholder={searchPlaceholder}
      filters={p.filterSpecs.map(([k, val, lbl, , o, cls]) => (
        <FilterSelect
          key={k}
          value={val}
          onValueChange={(v) => p.patch({ [k]: v === 'all' ? undefined : v })}
          options={o}
          label={lbl}
          className={cls}
        />
      ))}
      filterChips={chips}
      onClearFilters={clearFilters}
      count={p.rows.length}
      countLabel={countLabel}
      countPartial={Boolean(p.queryRes.hasNextPage)}
      status={
        p.queryRes.isPending || (draining && !p.rows.length) ? 'pending' : p.queryRes.isError ? 'error' : 'success'
      }
      error={p.queryRes.error}
      onRetry={() => void p.queryRes.refetch()}
      onRowClick={insp.open}
      card={{ badge: p.badge }}
      empty={{
        variant: 'stage',
        scale: 'section',
        specimen: 'integrations',
        title: eTitle,
        description: eDesc,
        action: p.canManage ? (
          <Button onClick={p.onCreate}>
            <I.Plus data-icon="inline-start" aria-hidden="true" /> {eBtn}
          </Button>
        ) : undefined,
        footer: p.canManage ? undefined : '当前账户没有管理集成的权限。',
      }}
      filteredEmpty={{
        variant: 'filter',
        scale: 'section',
        title: fTitle,
        action: (
          <Button variant="outline" size="sm" onClick={clearFilters}>
            清除全部筛选
          </Button>
        ),
      }}
      cursorFooter={{
        className: 'pt-2',
        query: p.queryRes,
        autoDrain: hasFilters && !capped,
        errorVariant: 'note',
        errorTitle: errTitle,
      }}
      inspector={{ ...p.inspector, item: inspected, onClose: insp.close, triggerRef: insp.triggerRef }}
      confirm={p.confirm}
      extra={<CC.RowActionsMenu menu={rowMenu} items={p.menuItems} />}
    />
  );
}
