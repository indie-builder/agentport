import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { Archive, ArchiveRestore, ArrowLeft, Bot, EllipsisVertical, Trash2 } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { AgentAvatar } from '../../components/agent/agent-avatar.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { DialogShell } from '../../components/dialog-shell.js';
import { Page, PageBody, PageHeader, PageTopbar } from '../../components/page.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import { Dialog } from '../../components/ui/dialog.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { can, hasAnyGrant } from '../../lib/access.js';
import {
  meQuery,
  useAgentAccess,
  useAgentDetail,
  useAgentSummary,
  useArchiveAgent,
  useDeleteAgent,
  useRestoreAgent,
  useUpdateAgent,
} from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { AgentEditor } from './agent-editor.js';
import { AgentMembersDialog, TransferAgentDialog } from './agent-member-dialogs.js';
import { RestrictedAgentTabs } from './restricted-agent-tabs.js';
import { activeAgentTab } from './shared.js';

function EarlyStatePage({ children }: { children: ReactNode }) {
  return (
    <Page>
      <PageTopbar>
        <PageHeader title="专家" />
      </PageTopbar>
      <PageBody>{children}</PageBody>
    </Page>
  );
}

export function AgentDetailPage() {
  const params = useParams({ from: '/_shell/agents/$agentId' });
  const navigate = useNavigate();
  const me = useQuery(meQuery);
  const summary = useAgentSummary(params.agentId);
  const access = useAgentAccess(params.agentId);
  const permissions = access.data?.permissionIds ?? [];
  const canReadConfig = !summary.data?.isDefault && hasAnyGrant(permissions, 'agents.config.read');
  const detail = useAgentDetail(params.agentId, canReadConfig);
  const remove = useDeleteAgent();
  const archive = useArchiveAgent();
  const restore = useRestoreAgent();
  const toggleEnable = useUpdateAgent();
  const location = useLocation();
  const search = useSearch({ from: '/_shell/agents/$agentId' });
  const [editorPending, setEditorPending] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const settleBlockedNavigation = useRef<(() => void) | null>(null);
  const [membersOpen, setMembersOpen] = useState(false);
  const [transferOpen, setTransferOpen] = useState(false);
  const [warnings, setWarnings] = useState<string[]>(() => location.state?.importWarnings ?? []);

  const pending =
    editorPending ||
    remove.isPending ||
    archive.isPending ||
    restore.isPending ||
    toggleEnable.isPending;
  const backTo = search.backTo ?? '/agents';
  const backToList = () => void navigate({ href: backTo });

  const full = canReadConfig ? (detail.data ?? null) : null;
  const current = full ?? summary.data;
  const loading = summary.isPending || access.isPending || (canReadConfig && detail.isPending);
  const failed = summary.isError || access.isError || (canReadConfig && detail.isError);

  useEffect(() => {
    if (!remove.isSuccess) return;
    settleBlockedNavigation.current?.();
    void navigate({ href: backTo });
  }, [remove.isSuccess, navigate, backTo]);

  if (remove.isSuccess)
    return (
      <EarlyStatePage>
        <LoadingState rows={6} />
      </EarlyStatePage>
    );

  if (!current || access.isPending) {
    if (loading)
      return (
        <EarlyStatePage>
          <LoadingState rows={6} />
        </EarlyStatePage>
      );
    if (failed) {
      return (
        <EarlyStatePage>
          <ErrorState
            error={summary.error ?? access.error ?? detail.error}
            onRetry={() => {
              void summary.refetch();
              void access.refetch();
              if (canReadConfig) void detail.refetch();
            }}
          />
        </EarlyStatePage>
      );
    }
    return (
      <EarlyStatePage>
        <EmptyState
          variant="permission"
          scale="page"
          icon={<Bot className="size-5" aria-hidden="true" />}
          title="无法访问这位专家"
          description="它可能已被删除，或当前账户没有访问权限。"
          action={
            <Button variant="outline" onClick={backToList}>
              <ArrowLeft data-icon="inline-start" /> 返回找专家
            </Button>
          }
        />
      </EarlyStatePage>
    );
  }

  if (current.isDefault) {
    return (
      <Page>
        <PageTopbar>
          <PageHeader
            title={current.name}
            actions={
              <Link to="/chat" search={{}} className={buttonVariants()}>
                前往对话
              </Link>
            }
          />
        </PageTopbar>
      </Page>
    );
  }

  const agentId = params.agentId;
  const canUse = hasAnyGrant(permissions, 'agents.use');
  const canEnable = hasAnyGrant(permissions, 'agents.enable');
  const canManageMembers = hasAnyGrant(permissions, 'agents.members.manage');
  const canTransfer = hasAnyGrant(permissions, 'agents.transfer');
  const canDelete = hasAnyGrant(permissions, 'agents.delete');
  const isArchived =
    summary.data?.archivedAt != null ||
    summary.data?.deletedAt != null ||
    full?.archivedAt != null ||
    full?.deletedAt != null;
  const canViewRuns = can(me.data, 'runs.read');
  const roleLabel = current.role?.trim() || '通用助手';
  const configTabActive =
    full !== null && canReadConfig && activeAgentTab(search.tab, permissions) === 'config';
  const deleteInHeader = canDelete && !configTabActive;

  return (
    <Page>
      <PageTopbar>
        <PageHeader
          leading={<AgentAvatar agent={current} className="size-11" />}
          title={current.name}
          eyebrow={
            <span className="flex flex-wrap items-center gap-1.5">
              <StatusBadge className="h-auto max-w-full">
                <span className="whitespace-normal break-words">{roleLabel}</span>
              </StatusBadge>
              {full?.hasDraft ? <StatusBadge tone="warn">有未发布改动</StatusBadge> : null}
            </span>
          }
          actions={
            <>
              <Button variant="outline" onClick={backToList} disabled={pending}>
                <ArrowLeft data-icon="inline-start" /> 返回列表
              </Button>
              {canEnable && !canReadConfig ? (
                <Button
                  variant="outline"
                  disabled={pending}
                  onClick={() =>
                    toggleEnable.mutate(
                      { id: agentId, input: { enabled: !current.enabled } },
                      {
                        onSuccess: () => {
                          toastSuccess(current.enabled ? '专家已停用' : '专家已启用');
                          void summary.refetch();
                          void access.refetch();
                        },
                        onError: toastError,
                      },
                    )
                  }
                >
                  {current.enabled ? '停用专家' : '启用专家'}
                </Button>
              ) : null}
              {canUse && current.enabled ? (
                <Link
                  to="/chat"
                  search={{ agent: agentId }}
                  className={buttonVariants()}
                  disabled={pending}
                >
                  开始对话
                </Link>
              ) : (
                <Button
                  variant="outline"
                  disabled
                  aria-describedby={current.enabled ? 'agent-use-denied' : undefined}
                  title={
                    current.enabled
                      ? '当前账户没有使用该专家的权限'
                      : '专家已停用，启用后才能开始对话'
                  }
                >
                  开始对话
                </Button>
              )}
              {canViewRuns || canManageMembers || canTransfer || canDelete ? (
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label="专家管理操作"
                        disabled={pending}
                      />
                    }
                  >
                    <EllipsisVertical />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-44">
                    <DropdownMenuGroup>
                      {canViewRuns ? (
                        <DropdownMenuItem
                          inset={canDelete}
                          render={<Link to="/runs" search={{ agent: agentId }} />}
                        >
                          查看运行
                        </DropdownMenuItem>
                      ) : null}
                      {canManageMembers ? (
                        <DropdownMenuItem inset={canDelete} onSelect={() => setMembersOpen(true)}>
                          管理成员
                        </DropdownMenuItem>
                      ) : null}
                      {canTransfer ? (
                        <DropdownMenuItem inset={canDelete} onSelect={() => setTransferOpen(true)}>
                          转交负责人
                        </DropdownMenuItem>
                      ) : null}
                      {canDelete && !isArchived ? (
                        <DropdownMenuItem
                          data-agent-confirm={`归档专家「${current.name}」`}
                          onSelect={() =>
                            archive.mutate(agentId, {
                              onSuccess: () => {
                                toastSuccess('已归档专家');
                                backToList();
                              },
                              onError: toastError,
                            })
                          }
                        >
                          <Archive /> 归档专家
                        </DropdownMenuItem>
                      ) : null}
                      {canDelete && isArchived ? (
                        <DropdownMenuItem
                          data-agent-confirm={`恢复专家「${current.name}」`}
                          onSelect={() =>
                            restore.mutate(agentId, {
                              onSuccess: () => {
                                toastSuccess('已恢复专家');
                                void summary.refetch();
                                void access.refetch();
                              },
                              onError: toastError,
                            })
                          }
                        >
                          <ArchiveRestore /> 恢复专家
                        </DropdownMenuItem>
                      ) : null}
                      {deleteInHeader ? (
                        <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(true)}>
                          <Trash2 /> 删除专家
                        </DropdownMenuItem>
                      ) : null}
                    </DropdownMenuGroup>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            </>
          }
        />
        {current.enabled && !canUse ? (
          <p id="agent-use-denied" className="text-sm text-muted-foreground">
            当前账户没有使用该专家的权限，无法开始对话。
          </p>
        ) : null}
      </PageTopbar>

      {full ? (
        <AgentEditor
          key={agentId}
          agent={full}
          permissions={permissions}
          canViewRuns={canViewRuns}
          deletePending={remove.isPending}
          onPendingChange={setEditorPending}
          onDeleteRequest={() => setDeleting(true)}
        />
      ) : (
        <RestrictedAgentTabs
          key={agentId}
          agentId={agentId}
          agent={current}
          canViewRuns={canViewRuns}
          permissions={permissions}
          onPendingChange={setEditorPending}
          externalPending={remove.isPending || toggleEnable.isPending}
          settleNavigationRef={settleBlockedNavigation}
        />
      )}

      <ConfirmDialog
        open={deleting}
        onClose={() => setDeleting(false)}
        title={`删除专家「${current.name}」`}
        description="专家会移入「已删除」并停止被发现，会话、消息与绑定关系都会保留，可随时恢复。"
        confirmDisabled={pending}
        onConfirm={async () => {
          if (pending) return;
          await remove.mutateAsync(agentId);
        }}
      />
      {membersOpen ? (
        <AgentMembersDialog
          agentId={agentId}
          agentName={current.name}
          onClose={() => setMembersOpen(false)}
        />
      ) : null}
      {transferOpen ? (
        <TransferAgentDialog
          agentId={agentId}
          agentName={current.name}
          currentOwner={summary.data?.ownerBusinessId ?? ''}
          onClose={() => setTransferOpen(false)}
        />
      ) : null}
      <Dialog open={warnings.length > 0} onOpenChange={(open) => !open && setWarnings([])}>
        <DialogShell title="导入提示" description="专家已导入，请检查以下配置。">
          <ul className="flex flex-col gap-2 text-sm">
            {warnings.map((warning) => (
              <li key={warning} className="whitespace-pre-wrap break-all">
                {warning}
              </li>
            ))}
          </ul>
        </DialogShell>
      </Dialog>
    </Page>
  );
}
