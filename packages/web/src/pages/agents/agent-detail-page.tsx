import type { PermissionId } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { Archive, ArchiveRestore, ArrowLeft, Bot, Trash2 } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';

import { AgentAvatar } from '../../components/agent/agent-avatar.js';
import { BackLink } from '../../components/back-link.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { DialogShell } from '../../components/dialog-shell.js';
import { Page, PageBody, PageHeader, PageTopbar } from '../../components/page.js';
import * as St from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import { Dialog } from '../../components/ui/dialog.js';
import { can, hasAnyGrant } from '../../lib/access.js';
import * as Q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { AgentEditor } from './agent-editor.js';
import { AgentMembersDialog, TransferAgentDialog } from './agent-member-dialogs.js';
import { ActionMenu } from './create-agent-dialog.js';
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
  const me = useQuery(Q.meQuery);
  const summary = Q.useAgentSummary(agentId);
  const access = Q.useAgentAccess(agentId);
  const permissions = access.data?.permissionIds ?? [];
  const canReadConfig = !summary.data?.isDefault && hasAnyGrant(permissions, 'agents.config.read');
  const detail = Q.useAgentDetail(agentId, canReadConfig);
  const remove = Q.useDeleteAgent();
  const archive = Q.useArchiveAgent();
  const restore = Q.useRestoreAgent();
  const toggleEnable = Q.useUpdateAgent();
  const location = useLocation();
  const search = useSearch({ from: '/_shell/agents/$agentId' });
  const [editorPending, setEditorPending] = useState(false);
  const [modal, setModal] = useState<null | 'delete' | 'members' | 'transfer'>(null);
  const [warnings, setWarnings] = useState<string[]>(() => location.state?.importWarnings ?? []);
  const settleNav = useRef<(() => void) | null>(null);

  const pending = editorPending || remove.isPending || archive.isPending || restore.isPending || toggleEnable.isPending;
  const backTo = search.backTo ?? '/agents';
  const backToList = () => void navigate({ href: backTo });
  const full = canReadConfig ? (detail.data ?? null) : null;
  const current = full ?? summary.data;

  useEffect(() => {
    if (!remove.isSuccess) return;
    settleNav.current?.();
    void navigate({ href: backTo });
  }, [remove.isSuccess, navigate, backTo]);

  const loading =
    remove.isSuccess ||
    ((!current || access.isPending) && (summary.isPending || access.isPending || (canReadConfig && detail.isPending)));
  if (loading)
    return (
      <Shell>
        <St.LoadingState rows={6} />
      </Shell>
    );
  if (!current) {
    if (summary.isError || access.isError || (canReadConfig && detail.isError)) {
      return (
        <Shell>
          <St.ErrorState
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
        <St.EmptyState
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
  const deleteInHeader = canDelete && !(full && canReadConfig && activeAgentTab(search.tab, permissions) === 'config');
  const refetchSummary = () => {
    void summary.refetch();
    void access.refetch();
  };
  const roleBadge = (
    <StatusBadge className="h-auto max-w-full">
      <span className="whitespace-normal break-words">{current.role?.trim() || '通用助手'}</span>
    </StatusBadge>
  );

  return (
    <Page>
      <PageTopbar>
        <PageHeader
          leading={
            <div className="flex items-center gap-3">
              <BackLink to={backTo} label="返回列表" />
              <AgentAvatar agent={current} className="size-11" />
            </div>
          }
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
                          refetchSummary();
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
                <Link to="/chat" search={{ agent: agentId }} className={buttonVariants()} disabled={pending}>
                  开始对话
                </Link>
              ) : (
                <Button
                  variant="outline"
                  disabled
                  aria-describedby={current.enabled ? 'agent-use-denied' : undefined}
                  title={current.enabled ? '当前账户没有使用该专家的权限' : '专家已停用，启用后才能开始对话'}
                >
                  开始对话
                </Button>
              )}
              <ActionMenu
                ariaLabel="专家管理操作"
                disabled={pending}
                contentClassName="w-44"
                items={[
                  canViewRuns && {
                    label: '查看运行',
                    inset: canDelete,
                    render: <Link to="/runs" search={{ agent: agentId }} />,
                  },
                  allow('agents.members.manage') && {
                    label: '管理成员',
                    inset: canDelete,
                    onSelect: () => setModal('members'),
                  },
                  allow('agents.transfer') && {
                    label: '转交负责人',
                    inset: canDelete,
                    onSelect: () => setModal('transfer'),
                  },
                  canDelete &&
                    !isArchived && {
                      label: '归档专家',
                      icon: Archive,
                      confirm: `归档专家「${current.name}」`,
                      onSelect: () =>
                        archive.mutate(agentId, {
                          onSuccess: () => {
                            toastSuccess('已归档专家');
                            backToList();
                          },
                          onError: toastError,
                        }),
                    },
                  canDelete &&
                    isArchived && {
                      label: '恢复专家',
                      icon: ArchiveRestore,
                      confirm: `恢复专家「${current.name}」`,
                      onSelect: () =>
                        restore.mutate(agentId, {
                          onSuccess: () => {
                            toastSuccess('已恢复专家');
                            refetchSummary();
                          },
                          onError: toastError,
                        }),
                    },
                  deleteInHeader && {
                    label: '删除专家',
                    icon: Trash2,
                    danger: true,
                    onSelect: () => setModal('delete'),
                  },
                ]}
              />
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
        <AgentMembersDialog agentId={agentId} agentName={current.name} onClose={() => setModal(null)} />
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
