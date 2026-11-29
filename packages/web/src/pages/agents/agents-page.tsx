import {
  AGENT_PACKAGE_MAX_BYTES,
  type AgentInput,
  type AgentSummary,
  MARKDOWN_FILE_MAX_BYTES,
} from '@agentport/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { createMenuController } from '@ui-sdk/react/menu';
import { Archive, Trash2 } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { Page, PageBody, PageTopbar } from '../../components/page.js';
import { Button } from '../../components/ui/button.js';
import { createFileInputController } from '../../components/ui/file-input.js';
import { can } from '../../lib/access.js';
import { api } from '../../lib/api.js';
import {
  AGENTS_QUERY_KEY,
  meQuery,
  OVERVIEW_QUERY_KEY,
  SERVERS_QUERY_KEY,
  SKILLS_QUERY_KEY,
  useAgentsBrowse,
  useAgentTags,
  useArchiveAgent,
  useDeleteAgent,
  useDrainPages,
  useRestoreAgent,
  useRuntimeEnvironments,
  useSetAgentFavorite,
} from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { AgentCardItem, AgentRowMenu, CreateAgentFanCards } from './agent-cards.js';
import {
  AgentsHeader,
  type AgentsSearchPatch,
  AgentsToolbar,
  buildActiveFilters,
} from './agents-toolbar.js';
import { CreateAgentDialog } from './create-agent-dialog.js';
import { EmployeeBadgeDialog } from './employee-badge-dialog.js';
import { ImportAgentDialog } from './import-agent-dialog.js';

export function AgentsPage() {
  const me = useQuery(meQuery);
  const canCreate = can(me.data, 'agents.create');
  const canImport = can(me.data, 'agents.import');
  const canUse = can(me.data, 'agents.use');
  const canDeleteAny = can(me.data, 'agents.delete');
  const currentBusinessId = me.data?.authenticated ? me.data.user.businessId : '';
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const search = useSearch({ from: '/_shell/agents/' });
  const query = search.q ?? '';
  const sort = search.order === 'recent' ? 'recent' : (search.sort ?? 'newest');
  const status = search.status ?? 'enabled';
  const role = search.role ?? '';
  const lifecycle = search.lifecycle ?? 'active';
  const tag = search.tag ?? '';
  const favoriteOnly = search.favorite === '1';

  const agents = useAgentsBrowse({
    status: lifecycle,
    ...(query.trim() === '' ? {} : { q: query.trim() }),
    ...(tag === '' ? {} : { tag }),
    ...(favoriteOnly ? { favorite: 'true' as const } : {}),
    ...(sort === 'name' || sort === 'recent' ? { sort } : {}),
  });
  const agentTags = useAgentTags();
  const favorite = useSetAgentFavorite();
  const archive = useArchiveAgent();
  const restore = useRestoreAgent();
  const remove = useDeleteAgent();
  const runtimeEnvironments = useRuntimeEnvironments();
  useDrainPages(runtimeEnvironments);

  const [creating, setCreating] = useState(false);
  const [createRole, setCreateRole] = useState<AgentInput['role'] | null>(null);
  const [deleting, setDeleting] = useState<{ id: string; name: string } | null>(null);
  const [importing, setImporting] = useState(false);
  const [pendingImport, setPendingImport] = useState<File | null>(null);
  const [pendingFavoriteIds, setPendingFavoriteIds] = useState<Set<string>>(() => new Set());
  const [badgeId, setBadgeId] = useState<string | null>(null);
  const badgeTriggerRef = useRef<HTMLElement | null>(null);
  const [importController] = useState(createFileInputController);
  const createButtonRef = useRef<HTMLButtonElement>(null);
  const moreTriggerRef = useRef<HTMLButtonElement>(null);
  const editorTriggerRef = useRef<HTMLElement | null>(null);
  const [rowMenu] = useState(() => createMenuController<AgentSummary>());

  const updateSearch = (patch: AgentsSearchPatch, replace = false) =>
    void navigate({
      to: '/agents',
      search: { ...search, ...patch },
      ...(replace ? { replace: true } : {}),
    });

  const openAgent = (id: string) =>
    void navigate({
      to: '/agents/$agentId',
      params: { agentId: id },
      search: { backTo: location.href },
    });

  const importFile = async (file: File, runtimeEnvironmentId?: string): Promise<void> => {
    setImporting(true);
    try {
      const isMarkdown = file.name.toLowerCase().endsWith('.md');
      if (file.size > (isMarkdown ? MARKDOWN_FILE_MAX_BYTES : AGENT_PACKAGE_MAX_BYTES)) {
        toastError(
          new Error(
            isMarkdown ? 'agent.md 不能超过 128 KB，请精简后重试。' : '导入文件不能超过 1 MiB。',
          ),
        );
        return;
      }
      const result = isMarkdown
        ? await api.importAgentFile(await file.text())
        : await api.importAgent(file, undefined, runtimeEnvironmentId);
      await Promise.all(
        [AGENTS_QUERY_KEY[0], SERVERS_QUERY_KEY[0], SKILLS_QUERY_KEY[0], OVERVIEW_QUERY_KEY[0]].map(
          (key) => queryClient.invalidateQueries({ queryKey: [key] }),
        ),
      );
      toastSuccess(
        `已导入「${result.agent.name}」${result.warnings.length > 0 ? `，${result.warnings.length} 条提示` : ''}`,
      );
      void navigate({
        to: '/agents/$agentId',
        params: { agentId: result.agent.id },
        search: { backTo: location.href },
        state: { importWarnings: [...new Set(result.warnings)] },
      });
    } catch (error) {
      toastError(error);
    } finally {
      setImporting(false);
    }
  };

  const hasRoleData = (agents.data ?? []).some((agent) => agent.role !== undefined);
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return (agents.data ?? []).filter(
      (agent) =>
        (lifecycle !== 'active' || status === 'all' || agent.enabled === (status === 'enabled')) &&
        (!hasRoleData || !role || (agent.role?.trim() || '通用助手') === role) &&
        (needle === '' ||
          [agent.name, agent.slug, agent.description, agent.role?.trim() || '通用助手']
            .join(' ')
            .toLowerCase()
            .includes(needle)),
    );
  }, [agents.data, lifecycle, status, role, hasRoleData, query]);

  const activeFilters = buildActiveFilters(
    { query, lifecycle, status, role, tag, favoriteOnly },
    updateSearch,
  );
  const hasSearchOrAttrFilter = Boolean(
    query.trim() || tag || favoriteOnly || role || (lifecycle === 'active' && status !== 'enabled'),
  );
  const showCreateCards =
    canCreate && lifecycle === 'active' && !(activeFilters.length > 0 && filtered.length === 0);
  const noDataNoFilter =
    Boolean(agents.data) &&
    !agents.hasNextPage &&
    agents.data?.length === 0 &&
    !hasSearchOrAttrFilter;
  const badgeAgent = badgeId
    ? ((agents.data ?? []).find((agent) => agent.id === badgeId) ?? null)
    : null;
  const editorReturnFocus = () =>
    editorTriggerRef.current?.isConnected ? editorTriggerRef.current : createButtonRef.current;

  const toggleFavorite = (agent: AgentSummary) => {
    if (pendingFavoriteIds.has(agent.id)) return;
    setPendingFavoriteIds((prev) => new Set(prev).add(agent.id));
    void favorite
      .mutateAsync({ id: agent.id, favorite: !agent.isFavorite })
      .catch(toastError)
      .finally(() =>
        setPendingFavoriteIds((prev) => {
          const next = new Set(prev);
          next.delete(agent.id);
          return next;
        }),
      );
  };

  return (
    <Page>
      <PageTopbar>
        <AgentsHeader
          canCreate={canCreate}
          canImport={canImport}
          importing={importing}
          importController={importController}
          createButtonRef={createButtonRef}
          moreTriggerRef={moreTriggerRef}
          onCreateClick={(el) => {
            editorTriggerRef.current = el;
            setCreateRole(role || '通用助手');
            setCreating(true);
          }}
          onImportOpen={() => {
            editorTriggerRef.current = moreTriggerRef.current;
            importController.open();
          }}
          onImportFile={(file) => void importFile(file)}
          onPendingImport={setPendingImport}
        />
        <AgentsToolbar
          query={query}
          lifecycle={lifecycle}
          status={status}
          role={role}
          tag={tag}
          favoriteOnly={favoriteOnly}
          sort={sort}
          hasRoleData={hasRoleData}
          tagOptions={agentTags.data?.items ?? []}
          onUpdateSearch={updateSearch}
        />
      </PageTopbar>
      <PageBody>
        <ListStateBoundary
          isLoading={agents.isPending || (noDataNoFilter && me.isPending)}
          loadingRows={4}
          loadingLayout="cards"
          error={
            agents.isError && !agents.isFetchNextPageError
              ? agents.error
              : noDataNoFilter && me.isError
                ? me.error
                : undefined
          }
          onRetry={() => void (agents.isError ? agents.refetch() : me.refetch())}
          isEmpty={
            !showCreateCards && Boolean(agents.data) && !agents.hasNextPage && filtered.length === 0
          }
          isFiltered={Boolean(agents.data?.length) || hasSearchOrAttrFilter}
          activeFilters={activeFilters}
          onClearFilters={() =>
            updateSearch({
              q: undefined,
              role: undefined,
              tag: undefined,
              favorite: undefined,
              lifecycle: undefined,
              order: undefined,
              status: undefined,
            })
          }
          filteredEmpty={{ title: '没有匹配的专家' }}
          empty={
            lifecycle === 'active'
              ? {
                  scale: 'page',
                  title: '还没有可用的专家',
                  description: '管理员为你分配专家或开启创建权限后，会显示在这里。',
                  secondaryAction: (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        void queryClient.invalidateQueries({ queryKey: meQuery.queryKey })
                      }
                    >
                      刷新权限
                    </Button>
                  ),
                }
              : {
                  scale: 'section',
                  icon:
                    lifecycle === 'archived' ? (
                      <Archive className="size-5" aria-hidden="true" />
                    ) : (
                      <Trash2 className="size-5" aria-hidden="true" />
                    ),
                  title: lifecycle === 'archived' ? '没有已归档的专家' : '回收站为空',
                  secondaryAction: (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => updateSearch({ lifecycle: undefined })}
                    >
                      返回使用中的专家
                    </Button>
                  ),
                }
          }
        >
          {agents.data && (showCreateCards || filtered.length > 0) ? (
            <ul
              aria-label="专家列表"
              className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,256px),1fr))] gap-4 pt-2"
            >
              {showCreateCards ? (
                <CreateAgentFanCards
                  disabled={importing}
                  onCreate={(nextRole, el) => {
                    editorTriggerRef.current = el;
                    setCreateRole(nextRole);
                    setCreating(true);
                  }}
                />
              ) : null}
              {filtered.map((agent) => (
                <AgentCardItem
                  key={agent.id}
                  agent={agent}
                  backTo={location.href}
                  lifecycle={lifecycle}
                  canUse={canUse}
                  importing={importing}
                  favoritePending={pendingFavoriteIds.has(agent.id)}
                  rowMenu={rowMenu}
                  onToggleFavorite={toggleFavorite}
                  onTriggerMenu={(el) => {
                    editorTriggerRef.current = el;
                  }}
                  onOpenBadge={(id, el) => {
                    badgeTriggerRef.current = el;
                    setBadgeId(id);
                  }}
                />
              ))}
            </ul>
          ) : null}
        </ListStateBoundary>
        <CursorListFooter query={agents} errorTitle="列表没有加载完" />
      </PageBody>

      <EmployeeBadgeDialog
        agent={badgeAgent}
        onClose={() => setBadgeId(null)}
        finalFocus={() =>
          badgeTriggerRef.current?.isConnected
            ? badgeTriggerRef.current
            : document.getElementById('agents-search')
        }
      />

      <ConfirmDialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        title={`删除专家「${deleting?.name ?? ''}」`}
        description="专家会移入「已删除」并停止被发现，会话、消息与绑定关系都会保留，可随时恢复。"
        finalFocus={editorReturnFocus}
        onConfirm={async () => {
          if (!deleting) return;
          await remove.mutateAsync(deleting.id);
          setDeleting(null);
        }}
      />

      {creating ? (
        <CreateAgentDialog
          initialRole={createRole ?? '通用助手'}
          finalFocus={editorReturnFocus}
          onClose={() => {
            setCreating(false);
            setCreateRole(null);
          }}
          onCreated={(agent) => {
            setCreating(false);
            openAgent(agent.id);
          }}
        />
      ) : null}

      {pendingImport ? (
        <ImportAgentDialog
          file={pendingImport}
          environments={runtimeEnvironments.data ?? []}
          environmentsError={runtimeEnvironments.isError}
          finalFocus={editorReturnFocus}
          onClose={() => setPendingImport(null)}
          onImport={(runtimeEnvironmentId) => {
            const file = pendingImport;
            setPendingImport(null);
            void importFile(file, runtimeEnvironmentId);
          }}
        />
      ) : null}

      <AgentRowMenu
        rowMenu={rowMenu}
        importing={importing}
        canDeleteFor={(agent) =>
          canDeleteAny &&
          (agent.ownerBusinessId === currentBusinessId || can(me.data, 'agents.transfer'))
        }
        restorePending={restore.isPending}
        archivePending={archive.isPending}
        onConfigure={(id) =>
          void navigate({
            to: '/agents/$agentId',
            params: { agentId: id },
            search: { tab: 'config', backTo: location.href },
          })
        }
        onRestore={(id) =>
          restore.mutate(id, { onSuccess: () => toastSuccess('已恢复专家'), onError: toastError })
        }
        onArchive={(id) =>
          archive.mutate(id, { onSuccess: () => toastSuccess('已归档专家'), onError: toastError })
        }
        onDelete={(agent) => setDeleting(agent)}
      />
    </Page>
  );
}
