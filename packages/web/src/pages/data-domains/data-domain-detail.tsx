import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { EllipsisVertical, Pencil, Trash2 } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { BackLink } from '../../components/back-link.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { Page, PageBody, PageHeader, PageSection, PageTopbar } from '../../components/page.js';
import { Badge } from '../../components/ui/badge.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { can } from '../../lib/access.js';
import { shortId } from '../../lib/format.js';
import {
  meQuery,
  useDataDomain,
  useDataDomainVersions,
  useDeleteDataDomain,
  useDrainPages,
  useServers,
} from '../../lib/queries.js';
import { toastSuccess } from '../../lib/toast.js';
import { DataDomainApprovals } from './data-domain-approvals.js';
import { DataDomainEnrichment } from './data-domain-enrichment.js';
import { DataDomainFormDialog } from './data-domain-form-dialog.js';
import { DataDomainIdentities } from './data-domain-identities.js';
import { DataDomainQueryLogs } from './data-domain-query-logs.js';
import { DataDomainVersionsSection } from './data-domain-versions.js';

export function DataDomainDetailPage() {
  const { dataDomainId } = useParams({ from: '/_shell/data-domains/$dataDomainId' });
  const search = useSearch({ from: '/_shell/data-domains/$dataDomainId' });
  const navigate = useNavigate();
  const me = useQuery(meQuery);
  const domain = useDataDomain(dataDomainId);
  const versions = useDataDomainVersions(dataDomainId);
  const remove = useDeleteDataDomain();
  const canUpdate = can(me.data, 'data_domains.update');
  const canDelete = can(me.data, 'data_domains.delete');
  const canBuild = can(me.data, 'data_domains.build');
  const canPublish = can(me.data, 'data_domains.publish');
  const canTest = can(me.data, 'data_domains.create');
  const canReadServers = can(me.data, 'servers.read');
  const servers = useServers(canReadServers);
  useDrainPages(servers);
  const backTo = search.backTo ?? '/data-domains';
  const [editing, setEditing] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [versionsBusy, setVersionsBusy] = useState(false);
  const [loadedDomainId, setLoadedDomainId] = useState(dataDomainId);
  if (loadedDomainId !== dataDomainId) {
    setLoadedDomainId(dataDomainId);
    setEditing(false);
  }
  const editTriggerRef = useRef<HTMLButtonElement>(null);
  const deleteTriggerRef = useRef<HTMLButtonElement>(null);

  const shownVersions = useMemo(
    () =>
      [...(versions.data ?? [])].sort(
        (left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt),
      ),
    [versions.data],
  );
  const readyVersions = useMemo(
    () => shownVersions.filter((version) => version.status === 'ready'),
    [shownVersions],
  );

  if (domain.data === undefined) {
    return (
      <Page>
        <PageTopbar>
          <PageHeader title="数据域" />
        </PageTopbar>
        <PageBody>
          <ListStateBoundary
            isLoading={domain.isPending}
            error={domain.error}
            onRetry={() => void domain.refetch()}
            loadingRows={4}
            isEmpty={false}
          >
            {null}
          </ListStateBoundary>
        </PageBody>
      </Page>
    );
  }

  const current = domain.data;
  const connector = servers.data?.find(
    (server) => server.kind === 'data_domain' && server.config.dataDomainId === current.id,
  );
  const connectorName = connector?.name ?? `dd-${current.slug}`;
  const interacting = versionsBusy || remove.isPending;

  const deleteDomain = async (): Promise<void> => {
    await remove.mutateAsync(current.id);
    toastSuccess('已删除数据域');
    void navigate({ href: backTo, ignoreBlocker: true });
  };

  return (
    <Page>
      <PageTopbar>
        <PageHeader
          title={current.name}
          eyebrow={
            current.onlineVersionId ? (
              <Badge variant="secondary">在线 {shortId(current.onlineVersionId)}</Badge>
            ) : (
              <Badge variant="outline">未发布</Badge>
            )
          }
          description={`${current.slug} · ${current.datasource}`}
          leading={<BackLink to={backTo} label={search.backTo ? '返回来源' : '返回数据域列表'} />}
          actions={
            canUpdate || canDelete ? (
              <>
                {canUpdate ? (
                  <Button
                    ref={editTriggerRef}
                    disabled={interacting}
                    onClick={() => setEditing(true)}
                  >
                    <Pencil data-icon="inline-start" /> 编辑
                  </Button>
                ) : null}
                {canDelete ? (
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <Button
                          ref={deleteTriggerRef}
                          variant="ghost"
                          size="icon"
                          aria-label="更多操作"
                          disabled={interacting}
                        >
                          <EllipsisVertical aria-hidden="true" />
                        </Button>
                      }
                    />
                    <DropdownMenuContent align="end" sideOffset={4} className="w-44">
                      <DropdownMenuItem
                        variant="destructive"
                        disabled={interacting}
                        onSelect={() => setConfirmingDelete(true)}
                      >
                        <Trash2 /> 删除
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : null}
              </>
            ) : undefined
          }
        />
      </PageTopbar>

      <PageBody>
        <PageSection title="配置" divided={false}>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
            <dt className="text-muted-foreground">标识</dt>
            <dd className="min-w-0">
              <code className="font-mono text-xs text-fg [overflow-wrap:anywhere]">
                {current.slug}
              </code>
            </dd>
            <dt className="text-muted-foreground">数据源</dt>
            <dd className="font-mono text-xs text-fg">{current.datasource}</dd>
            <dt className="text-muted-foreground">查询审批</dt>
            <dd className="text-fg">
              {current.queryApprovalMode === 'all' ? '每次查询需审批' : '关闭'}
            </dd>
            <dt className="text-muted-foreground">连接器</dt>
            <dd className="flex min-w-0 flex-wrap items-center gap-2">
              <code className="font-mono text-xs text-fg">{connectorName}</code>
              <Link
                to="/servers"
                search={{ q: connectorName, kind: 'data_domain' }}
                className={buttonVariants({ variant: 'outline', size: 'sm' })}
              >
                去连接器查看
              </Link>
            </dd>
            {current.description ? (
              <>
                <dt className="text-muted-foreground">描述</dt>
                <dd className="min-w-0 whitespace-pre-wrap break-words text-fg">
                  {current.description}
                </dd>
              </>
            ) : null}
          </dl>
          <p className="text-sm text-muted-foreground">
            在「专家编辑 → 连接器」中勾选 {connectorName}，专家即可通过该数据域查询。
          </p>
        </PageSection>

        <DataDomainIdentities dataDomainId={current.id} canUpdate={canUpdate} />
        <DataDomainApprovals dataDomainId={current.id} canUpdate={canUpdate} />
        <DataDomainQueryLogs dataDomainId={current.id} />

        <DataDomainVersionsSection
          domain={current}
          versions={shownVersions}
          versionsPending={versions.isPending}
          versionsError={versions.error}
          onRetryVersions={() => void versions.refetch()}
          selectedVersionId={search.version}
          onSelectVersion={(version) =>
            void navigate({
              to: '/data-domains/$dataDomainId',
              params: { dataDomainId },
              search: { ...search, version },
              replace: true,
            })
          }
          canBuild={canBuild}
          canPublish={canPublish}
          parentBusy={remove.isPending}
          onBusyChange={setVersionsBusy}
        />

        <PageSection title="语义补全">
          <DataDomainEnrichment
            key={current.id}
            dataDomainId={current.id}
            readyVersions={readyVersions}
            canBuild={canBuild}
          />
        </PageSection>
      </PageBody>

      {editing ? (
        <DataDomainFormDialog
          domain={current}
          canTest={canTest}
          getReturnFocus={() =>
            editTriggerRef.current?.isConnected ? editTriggerRef.current : null
          }
          onClose={() => setEditing(false)}
          onSaved={() => setEditing(false)}
        />
      ) : null}

      {confirmingDelete ? (
        <ConfirmDialog
          open
          title="删除数据域"
          description={`删除「${current.name}」及其全部构建版本记录，此操作不可撤销。`}
          onClose={() => setConfirmingDelete(false)}
          onConfirm={deleteDomain}
          finalFocus={() =>
            deleteTriggerRef.current?.isConnected ? deleteTriggerRef.current : null
          }
        />
      ) : null}
    </Page>
  );
}
