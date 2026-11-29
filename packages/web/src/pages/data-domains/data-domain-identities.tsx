import { useQuery } from '@tanstack/react-query';
import { Plus, Users } from 'lucide-react';
import { useRef, useState } from 'react';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { PageSection } from '../../components/page.js';
import { Button } from '../../components/ui/button.js';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../../components/ui/table.js';
import { can } from '../../lib/access.js';
import type { DataDomainIdentity } from '../../lib/api.js';
import { formatRelative } from '../../lib/format.js';
import {
  accountQuery,
  meQuery,
  useDataDomainIdentities,
  useRemoveDataDomainIdentity,
} from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { IdentityDialog } from './data-domain-identity-dialog.js';

export function DataDomainIdentities({
  dataDomainId,
  canUpdate,
}: {
  dataDomainId: string;
  canUpdate: boolean;
}) {
  const me = useQuery(meQuery);
  const canReadAccounts = can(me.data, 'accounts.read');
  const identities = useDataDomainIdentities(dataDomainId);
  const accounts = useQuery({
    ...accountQuery({ q: '', limit: 100, offset: 0 }),
    enabled: canUpdate && canReadAccounts,
  });
  const remove = useRemoveDataDomainIdentity();
  const [editing, setEditing] = useState<DataDomainIdentity | null | undefined>(undefined);
  const [removing, setRemoving] = useState<DataDomainIdentity | null>(null);
  const addTriggerRef = useRef<HTMLButtonElement>(null);
  const rowTriggerRef = useRef<HTMLElement | null>(null);
  const removeTriggerRef = useRef<HTMLElement | null>(null);
  const accountNames = new Map(
    (accounts.data?.items ?? []).map((account) => [account.businessId, account.name]),
  );
  const rows = identities.data ?? [];

  return (
    <PageSection
      title="身份与权限"
      actions={
        canUpdate ? (
          <Button
            ref={addTriggerRef}
            onClick={(event) => {
              rowTriggerRef.current = event.currentTarget;
              setEditing(null);
            }}
          >
            <Plus data-icon="inline-start" /> 新增身份
          </Button>
        ) : undefined
      }
    >
      <ListStateBoundary
        isLoading={identities.isPending}
        error={identities.error}
        onRetry={() => void identities.refetch()}
        loadingRows={3}
        isEmpty={rows.length === 0}
        empty={{
          icon: <Users aria-hidden="true" />,
          title: '配置行级身份属性',
          description: '配置后，查询会按当前业务用户自动应用对应过滤条件。',
          action: canUpdate ? (
            <Button
              variant="outline"
              size="sm"
              onClick={(event) => {
                rowTriggerRef.current = event.currentTarget;
                setEditing(null);
              }}
            >
              <Plus data-icon="inline-start" aria-hidden="true" /> 新增身份
            </Button>
          ) : undefined,
        }}
      >
        <Table aria-label="身份属性">
          <TableHeader>
            <TableRow>
              <TableHead>业务用户</TableHead>
              <TableHead>属性</TableHead>
              <TableHead>更新时间</TableHead>
              {canUpdate ? <TableHead className="text-right">操作</TableHead> : null}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((identity) => {
              const name = accountNames.get(identity.businessId);
              return (
                <TableRow key={identity.businessId}>
                  <TableCell>
                    <div className="flex min-w-0 flex-col gap-0.5">
                      {name ? <span className="truncate">{name}</span> : null}
                      <code className="font-mono text-xs text-muted-foreground">
                        {identity.businessId}
                      </code>
                    </div>
                  </TableCell>
                  <TableCell>
                    <div className="flex max-w-2xl flex-wrap gap-x-3 gap-y-1">
                      {Object.entries(identity.properties).map(([key, value]) => (
                        <code
                          key={key}
                          className="min-w-0 font-mono text-xs text-fg [overflow-wrap:anywhere]"
                        >
                          <span className="text-muted-foreground">{key}=</span>
                          {value || '—'}
                        </code>
                      ))}
                    </div>
                  </TableCell>
                  <TableCell className="text-muted-foreground">
                    {formatRelative(identity.updatedAt)}
                  </TableCell>
                  {canUpdate ? (
                    <TableCell>
                      <div className="flex justify-end gap-2">
                        <Button
                          variant="outline"
                          size="sm"
                          aria-label={`编辑身份 ${name || identity.businessId}`}
                          onClick={(event) => {
                            rowTriggerRef.current = event.currentTarget;
                            setEditing(identity);
                          }}
                        >
                          编辑
                        </Button>
                        <Button
                          variant="destructive"
                          size="sm"
                          aria-label={`删除身份 ${name || identity.businessId}`}
                          onClick={(event) => {
                            removeTriggerRef.current = event.currentTarget;
                            setRemoving(identity);
                          }}
                        >
                          删除
                        </Button>
                      </div>
                    </TableCell>
                  ) : null}
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </ListStateBoundary>

      {editing !== undefined ? (
        <IdentityDialog
          dataDomainId={dataDomainId}
          identity={editing}
          canReadAccounts={canReadAccounts}
          getReturnFocus={() =>
            rowTriggerRef.current?.isConnected
              ? rowTriggerRef.current
              : addTriggerRef.current?.isConnected
                ? addTriggerRef.current
                : null
          }
          onClose={() => setEditing(undefined)}
        />
      ) : null}

      {removing ? (
        <ConfirmDialog
          open
          title="删除身份属性"
          description={`删除业务用户 ${removing.businessId} 的全部身份属性，此操作不可撤销。`}
          onClose={() => setRemoving(null)}
          finalFocus={() =>
            removeTriggerRef.current?.isConnected ? removeTriggerRef.current : null
          }
          onConfirm={async () => {
            await remove.mutateAsync({ id: dataDomainId, businessId: removing.businessId });
            toastSuccess('已删除身份属性');
          }}
        />
      ) : null}
    </PageSection>
  );
}
