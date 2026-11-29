import type { MenuController } from '@ui-sdk/react/menu';
import type { DataColumn } from '../../components/data-table.js';
import { MappedStatusBadge } from '../../components/list-scaffold.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Avatar, AvatarFallback } from '../../components/ui/avatar.js';
import {
  Card,
  CardAction,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from '../../components/ui/card.js';
import type { Account } from '../../lib/api.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import { col } from '../../lib/table-columns.js';
import {
  ACCOUNT_STATUS_MAP,
  AccountRowActions,
  accountInitial,
  RoleBadges,
} from './account-dialogs.js';

export function buildAccountColumns({
  selfBusinessId,
  canManage,
  canManageRoles,
  rowMenu,
  onInspect,
  onMenuTrigger,
}: {
  selfBusinessId: string | null;
  canManage: boolean;
  canManageRoles: boolean;
  rowMenu: MenuController<Account>;
  onInspect: (account: Account, el: HTMLElement) => void;
  onMenuTrigger: (el: HTMLElement) => void;
}): DataColumn<Account>[] {
  return [
    {
      id: 'account',
      header: '账户',
      locked: true,
      width: 'minmax(164px,1.5fr)',
      sortValue: (row) => row.name,
      cell: (row) => (
        <div className="flex min-w-0 items-center gap-2.5">
          <Avatar aria-hidden="true" className="size-7 shrink-0">
            <AvatarFallback>{accountInitial(row.name, row.username)}</AvatarFallback>
          </Avatar>
          <div className="flex min-w-0 flex-col">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span
                className="min-w-0 [overflow-wrap:anywhere] font-medium text-fg"
                title={row.name}
              >
                {row.name}
              </span>
              {selfBusinessId === row.businessId ? (
                <StatusBadge tone="brand" className="shrink-0">
                  当前账户
                </StatusBadge>
              ) : null}
            </div>
            <span
              className="min-w-0 [overflow-wrap:anywhere] font-mono text-xs text-muted-foreground"
              title={`@${row.username}`}
            >
              @{row.username}
            </span>
          </div>
        </div>
      ),
    },
    col.mono('businessId', '业务 ID', (row) => row.businessId, {
      hiddenByDefault: true,
      width: 'minmax(120px,1fr)',
    }),
    {
      id: 'roles',
      header: '角色',
      width: 'minmax(112px,1fr)',
      sortValue: (row) => row.roles.map((r) => r.name).join('、') || null,
      cell: (row) => <RoleBadges roles={row.roles} limit={2} inTable />,
    },
    col.status('status', '状态', (row) => row.status, ACCOUNT_STATUS_MAP, { width: '72px' }),
    col.date('createdAt', '创建时间', (row) => row.createdAt, { mode: 'date', width: '100px' }),
    col.actions(
      (row) => (
        <AccountRowActions
          account={row}
          canManage={canManage}
          canManageRoles={canManageRoles}
          menu={rowMenu}
          onMenuTrigger={onMenuTrigger}
          className="justify-end"
          onInspect={onInspect}
        />
      ),
      { width: '96px' },
    ),
  ];
}

export function AccountCardsGrid({
  items,
  selfBusinessId,
  canManage,
  canManageRoles,
  rowMenu,
  onInspect,
  onMenuTrigger,
}: {
  items: readonly Account[];
  selfBusinessId: string | null;
  canManage: boolean;
  canManageRoles: boolean;
  rowMenu: MenuController<Account>;
  onInspect: (account: Account, el: HTMLElement) => void;
  onMenuTrigger: (el: HTMLElement) => void;
}) {
  return (
    <ul
      aria-label="账户列表"
      className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,280px),1fr))] gap-4 pt-2"
    >
      {items.map((account) => (
        <li key={account.businessId} className="min-w-0">
          <Card size="sm" hover="shadow" className="h-full">
            <CardHeader className="grid-cols-[minmax(0,1fr)_auto]! items-start">
              <div className="flex min-w-0 items-center gap-2.5">
                <Avatar aria-hidden="true" className="size-8">
                  <AvatarFallback>{accountInitial(account.name, account.username)}</AvatarFallback>
                </Avatar>
                <div className="flex min-w-0 flex-col">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <CardTitle className="min-w-0 truncate" title={account.name}>
                      {account.name}
                    </CardTitle>
                    {selfBusinessId === account.businessId ? (
                      <StatusBadge tone="brand" className="shrink-0">
                        当前账户
                      </StatusBadge>
                    ) : null}
                  </div>
                  <span
                    className="truncate font-mono text-xs text-muted-foreground"
                    title={`@${account.username}`}
                  >
                    @{account.username}
                  </span>
                </div>
              </div>
              <CardAction className="col-start-2 row-start-1 self-start">
                <MappedStatusBadge value={account.status} map={ACCOUNT_STATUS_MAP} />
              </CardAction>
            </CardHeader>
            <CardContent className="flex flex-1 flex-col justify-between gap-2.5">
              <RoleBadges roles={account.roles} limit={3} />
              <span
                className="text-xs text-muted-foreground"
                title={formatDateTime(account.createdAt)}
              >
                创建于 {formatRelative(account.createdAt)}
              </span>
            </CardContent>
            <CardFooter className="justify-between gap-2">
              <span
                className="min-w-0 truncate font-mono text-xs text-muted-foreground"
                title={account.businessId}
              >
                {account.businessId}
              </span>
              <AccountRowActions
                account={account}
                canManage={canManage}
                canManageRoles={canManageRoles}
                menu={rowMenu}
                onMenuTrigger={onMenuTrigger}
                onInspect={onInspect}
              />
            </CardFooter>
          </Card>
        </li>
      ))}
    </ul>
  );
}
