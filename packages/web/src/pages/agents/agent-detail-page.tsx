import type { PermissionId } from '@agentport/shared';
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
import { activeAgentTab } from './shared.js';

const Shell = ({ title = '专家', children }: { title?: string; children: ReactNode }) => (
  <Page>
    <PageTopbar>
      <PageHeader title={title} />
    </PageTopbar>
    <PageBody>{children}</PageBody>
  </Page>
);

export function AgentDetailPage() {
  const { agentId } = useParams({ from: '/_shell/agents/$agentId' });
  const navigate = useNavigate();
  const me = useQuery(meQuery);
  const summary = useAgentSummary(agentId);
  const access = useAgentAccess(agentId);
  const permissions = access.data?.permissionIds ?? [];
  const canReadConfig = !summary.data?.isDefault && hasAnyGrant(permissions, 'agents.config.read');
  const detail = useAgentDetail(agentId, canReadConfig);
  const remove = useDeleteAgent();
  const archive = useArchiveAgent();
  const restore = useRestoreAgent();
  const toggleEnable = useUpdateAgent();
  const location = useLocation();
  const search = useSearch({ from: '/_shell/agents/$agentId' });
  const [editorPending, setEditorPending] = useState(false);
  const [modal, setModal] = useState<null | 'delete' | 'members' | 'transfer'>(null);
  const [warnings, setWarnings] = useState<string[]>(() => location.state?.importWarnings ?? []);
  const settleNav = useRef<(() => void) | null>(null);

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

  useEffect(() => {
    if (!remove.isSuccess) return;
    settleNav.current?.();
    void navigate({ href: backTo });
  }, [remove.isSuccess, navigate, backTo]);

  if (remove.isSuccess)
    return (
      <Shell>
        <LoadingState rows={6} />
      </Shell>
    );
  if (!current || access.isPending) {
    if (summary.isPending || access.isPending || (canReadConfig && detail.isPending)) {
      return (
        <Shell>
          <LoadingState rows={6} />
        </Shell>
      );
    }
    if (summary.isError || access.isError || (canReadConfig && detail.isError)) {
      return (
        <Shell>
          <ErrorState
            error={summary.error ?? access.error ?? detail.error}
            onRetry={() => {
              void summary.refetch();
              void access.refetch();
              if (canReadConfig) void detail.refetch();
            }}
          />
        </Shell>
      );
    }
    return (
      <Shell>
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
      </Shell>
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

  const allow = (p: PermissionId) => hasAnyGrant(permissions, p);
  const canUse = allow('agents.use');
  const canDelete = allow('agents.delete');
  const canViewRuns = can(me.data, 'runs.read');
  const isArchived = Boolean(
    summary.data?.archivedAt ?? summary.data?.deletedAt ?? full?.archivedAt ?? full?.deletedAt,
  );
  const deleteInHeader =
    canDelete && !(full && canReadConfig && activeAgentTab(search.tab, permissions) === 'config');
  const roleBadge = (
    <StatusBadge className="h-auto max-w-full">
      <span className="whitespace-normal break-words">{current.role?.trim() || '通用助手'}</span>
    </StatusBadge>
  );

  return (
    <Page>
      <PageTopbar>
        <PageHeader
          leading={<AgentAvatar agent={current} className="size-11" />}
          title={current.name}
          eyebrow={
            full?.hasDraft ? (
              <span className="flex flex-wrap items-center gap-1.5">
                {roleBadge}
                <StatusBadge tone="warn">有未发布改动</StatusBadge>
              </span>
            ) : (
              roleBadge
            )
          }
          actions={
            <>
              <Button variant="outline" onClick={backToList} disabled={pending}>
                <ArrowLeft data-icon="inline-start" /> 返回列表
              </Button>
              {allow('agents.enable') && !canReadConfig && (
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
              )}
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
              {(canViewRuns ||
                allow('agents.members.manage') ||
                allow('agents.transfer') ||
                canDelete) && (
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label="专家管理操作"
                        disabled={pending}
                      >
                        <EllipsisVertical />
                      </Button>
                    }
                  />
                  <DropdownMenuContent align="end" className="w-44">
                    <DropdownMenuGroup>
                      {canViewRuns && (
                        <DropdownMenuItem
                          inset={canDelete}
                          render={<Link to="/runs" search={{ agent: agentId }} />}
                        >
                          查看运行
                        </DropdownMenuItem>
                      )}
                      {allow('agents.members.manage') && (
                        <DropdownMenuItem inset={canDelete} onSelect={() => setModal('members')}>
                          管理成员
                        </DropdownMenuItem>
                      )}
                      {allow('agents.transfer') && (
                        <DropdownMenuItem inset={canDelete} onSelect={() => setModal('transfer')}>
                          转交负责人
                        </DropdownMenuItem>
                      )}
                      {canDelete && !isArchived && (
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
                          <Archive className="size-4" /> 归档专家
                        </DropdownMenuItem>
                      )}
                      {canDelete && isArchived && (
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
                          <ArchiveRestore className="size-4" /> 恢复专家
                        </DropdownMenuItem>
                      )}
                      {deleteInHeader && (
                        <DropdownMenuItem variant="destructive" onSelect={() => setModal('delete')}>
                          <Trash2 className="size-4" /> 删除专家
                        </DropdownMenuItem>
                      )}
                    </DropdownMenuGroup>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </>
          }
        />
        {current.enabled && !canUse && (
          <p id="agent-use-denied" className="text-sm text-muted-foreground">
            当前账户没有使用该专家的权限，无法开始对话。
          </p>
        )}
      </PageTopbar>

      <AgentEditor
        key={`${agentId}-${full ? 'full' : 'summary'}`}
        agentId={agentId}
        summary={current}
        full={full}
        permissions={permissions}
        canViewRuns={canViewRuns}
        externalPending={remove.isPending || toggleEnable.isPending}
        onPendingChange={setEditorPending}
        onDeleteRequest={() => setModal('delete')}
        settleNavigationRef={settleNav}
      />

      <ConfirmDialog
        open={modal === 'delete'}
        onClose={() => setModal(null)}
        title={`删除专家「${current.name}」`}
        description="专家会移入「已删除」并停止被发现，会话、消息与绑定关系都会保留，可随时恢复。"
        confirmDisabled={pending}
        onConfirm={async () => {
          if (!pending) await remove.mutateAsync(agentId);
        }}
      />
      {modal === 'members' && (
        <AgentMembersDialog
          agentId={agentId}
          agentName={current.name}
          onClose={() => setModal(null)}
        />
      )}
      {modal === 'transfer' && (
        <TransferAgentDialog
          agentId={agentId}
          agentName={current.name}
          currentOwner={summary.data?.ownerBusinessId ?? ''}
          onClose={() => setModal(null)}
        />
      )}
      <Dialog open={warnings.length > 0} onOpenChange={(open) => !open && setWarnings([])}>
        <DialogShell title="导入提示" description="专家已导入，请检查以下配置。">
          <ul className="flex flex-col gap-2 text-sm">
            {warnings.map((w) => (
              <li key={w} className="whitespace-pre-wrap break-all">
                {w}
              </li>
            ))}
          </ul>
        </DialogShell>
      </Dialog>
    </Page>
  );
}
