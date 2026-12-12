import { type AgentInput, type AgentSummary } from '@agentport/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import * as L from 'lucide-react';
import { useMemo, useRef, useState } from 'react';

import digitalTwinPortrait from '../../assets/agents/digital-twin.png';
import { AgentAvatar, createShowcaseAvatars } from '../../components/agent/agent-avatar.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { Page, PageBody, PageHeader, PageTopbar } from '../../components/page.js';
import { RowActionsMenu, useRowActionsMenu } from '../../components/row-actions-menu.js';
import * as St from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import * as D from '../../components/ui/dialog.js';
import { createFileInputController, FileInput } from '../../components/ui/file-input.js';
import { can } from '../../lib/access.js';
import { cn } from '../../lib/cn.js';
import { useTriggerFocus } from '../../lib/dialog-guard.js';
import { badgeCreatedAt } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { AgentCard } from './agent-card.js';
import { AgentImportDialog, importAgentPackage } from './agent-import-dialog.js';
import { CLEAR_FILTERS, EMPTY_META, roleOf } from './agents-list-constants.js';
import { AgentsToolbar } from './agents-toolbar.js';
import { ActionMenu, CreateAgentDialog } from './create-agent-dialog.js';

const BADGE_DOTS = Array.from({ length: 9 }, (_, i) => i);
const CLS = {
  fanExtra: 'h-full min-h-44 w-full disabled:pointer-events-none disabled:opacity-60',
  grid: 'grid grid-cols-[repeat(auto-fill,minmax(min(100%,256px),1fr))] gap-4 pt-2',
  bDlg: 'pointer-events-none top-0 left-1/2 flex h-[100dvh] max-h-none w-[calc(100vw-32px)] max-w-[520px] origin-top -translate-x-1/2 translate-y-0 flex-col overflow-hidden sm:max-w-[520px]',
  bWrap: 'pointer-events-none flex min-h-0 w-full flex-1 flex-col items-center overscroll-contain',
  bSec: 'pointer-events-auto flex min-h-0 w-full flex-1 items-start justify-center overflow-y-auto overscroll-contain px-6 pt-1.5 pb-8',
  bCard:
    'relative z-0 flex min-h-[480px] w-full max-w-[360px] flex-col gap-5 rounded-3xl border border-line bg-surface p-6 shadow-sm',
  lanyard: 'flex h-[22vh] min-h-24 w-24 flex-col items-center rounded-b-xl bg-badge-accent pt-4',
  lanyardTxt: 'text-xs font-semibold tracking-badge-lanyard text-primary-foreground/95 [writing-mode:vertical-rl]',
  slot: 'absolute -top-1.5 left-1/2 h-3 w-24 -translate-x-1/2 rounded-full border border-line bg-sunken',
  bName: 'text-3xl font-semibold tracking-tight break-words text-fg [overflow-wrap:anywhere]',
  bRole: 'text-base break-words text-muted-foreground [overflow-wrap:anywhere]',
  bDesc: 'mt-1.5 text-base break-words whitespace-pre-wrap text-fg [overflow-wrap:anywhere]',
};

export function AgentsPage() {
  const me = useQuery(Q.meQuery);
  const canCreate = can(me.data, 'agents.create');
  const canImport = can(me.data, 'agents.import');
  const canUse = can(me.data, 'agents.use');
  const canDeleteAny = can(me.data, 'agents.delete');
  const currentBizId = me.data?.authenticated ? me.data.user.businessId : '';
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const search = useSearch({ from: '/_shell/agents/' });
  const query = search.q ?? '';
  const status = search.status ?? 'enabled';
  const role = search.role ?? '';
  const lifecycle = search.lifecycle ?? 'active';
  const tag = search.tag ?? '';
  const favoriteOnly = search.favorite === '1';
  const sort = search.order === 'recent' ? 'recent' : (search.sort ?? 'newest');

  const setSearch = (patch: Partial<typeof search>, replace = false) =>
    navigate({ to: '/agents', search: { ...search, ...patch }, replace });
  const goDetail = (agentId: string, extra?: { tab?: 'config'; state?: { importWarnings: string[] } }) =>
    void navigate({
      to: '/agents/$agentId',
      params: { agentId },
      search: { ...(extra?.tab ? { tab: extra.tab } : {}), backTo: location.href },
      ...(extra?.state ? { state: extra.state } : {}),
    });

  const agents = Q.useAgentsBrowse({
    status: lifecycle,
    ...(query.trim() ? { q: query.trim() } : {}),
    ...(tag ? { tag } : {}),
    ...(favoriteOnly ? { favorite: 'true' as const } : {}),
    ...(sort === 'name' || sort === 'recent' ? { sort } : {}),
  });
  const [pendingImport, setPendingImport] = useState<File | null>(null);
  const agentTags = Q.useAgentTags();
  const favorite = Q.useSetAgentFavorite();
  const archive = Q.useArchiveAgent();
  const restore = Q.useRestoreAgent();
  const remove = Q.useDeleteAgent();

  const [createRole, setCreateRole] = useState<AgentInput['role'] | null>(null);
  const [deleting, setDeleting] = useState<{ id: string; name: string } | null>(null);
  const [importing, setImporting] = useState(false);
  const [pendingFavs, setPendingFavs] = useState<Set<string>>(() => new Set());
  const [badgeId, setBadgeId] = useState<string | null>(null);
  const [importCtrl] = useState(createFileInputController);
  const rowMenu = useRowActionsMenu<AgentSummary>();
  const createBtnRef = useRef<HTMLButtonElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const trigger = useTriggerFocus(createBtnRef);
  const badgeTrigger = useTriggerFocus();

  const allAgents = useMemo(() => agents.data ?? [], [agents.data]);
  const hasRoleData = allAgents.some((a) => a.role !== undefined);
  const activeFilterCount =
    Number(lifecycle !== 'active') + Number(status !== 'enabled') + Number(role !== '') + Number(tag !== '');
  const openCreate = (el: HTMLElement, nextRole: AgentInput['role']) => (trigger.capture(el), setCreateRole(nextRole));

  const importFile = async (file: File, runtimeEnvironmentId?: string) => {
    setImporting(true);
    try {
      await importAgentPackage({
        file,
        ...(runtimeEnvironmentId !== undefined ? { runtimeEnvironmentId } : {}),
        queryClient,
        onImported: (agentId, importWarnings) => goDetail(agentId, { state: { importWarnings } }),
      });
    } catch (e) {
      toastError(e);
    } finally {
      setImporting(false);
    }
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allAgents.filter(
      (a) =>
        (lifecycle !== 'active' || status === 'all' || a.enabled === (status === 'enabled')) &&
        (!hasRoleData || !role || roleOf(a) === role) &&
        (!q || `${a.name} ${a.slug} ${a.description} ${roleOf(a)}`.toLowerCase().includes(q)),
    );
  }, [allAgents, lifecycle, status, role, hasRoleData, query]);
  const drainAgents = Boolean(
    query.trim() || role || (lifecycle === 'active' && status !== 'enabled') || (agents.data && !filtered.length),
  );
  const drainKey = JSON.stringify([lifecycle, status, role, tag, favoriteOnly, sort, query.trim()]);
  const { capped, draining } = Q.useDrainPages(agents, drainAgents, Q.DEFAULT_MAX_DRAIN_PAGES, drainKey);

  const badgeAgent = badgeId ? (allAgents.find((a) => a.id === badgeId) ?? null) : null;
  const chip = (k: string, l: string, v: string | false, patch: Partial<typeof search>, rep = false) =>
    St.mkChip(k, l, v, () => setSearch(patch, rep));
  const activeFilters = [
    ...chip('q', '关键词', query.trim() || false, { q: undefined }, true),
    ...chip('lifecycle', '生命周期', lifecycle !== 'active' && (lifecycle === 'archived' ? '已归档' : '已删除'), {
      lifecycle: undefined,
    }),
    ...chip(
      'status',
      '状态',
      lifecycle === 'active' && status !== 'enabled' && (status === 'all' ? '全部' : '已停用'),
      { status: undefined },
    ),
    ...chip('role', '角色', role || false, { role: undefined }),
    ...chip('tag', '标签', tag || false, { tag: undefined }),
    ...chip('favorite', '收藏', favoriteOnly && '仅看收藏', { favorite: undefined }),
  ];
  const hasFilter = Boolean(
    query.trim() || tag || favoriteOnly || role || (lifecycle === 'active' && status !== 'enabled'),
  );
  const showCreateCards = canCreate && lifecycle === 'active' && !(activeFilters.length > 0 && !filtered.length);
  const tagOpts = [
    { value: '', label: '全部标签' },
    ...(agentTags.data?.items ?? []).map((t) => ({ value: t, label: t })),
  ];

  const toggleFav = (a: AgentSummary) => {
    if (pendingFavs.has(a.id)) return;
    setPendingFavs((p) => new Set(p).add(a.id));
    void favorite
      .mutateAsync({ id: a.id, favorite: !a.isFavorite })
      .catch(toastError)
      .finally(() => setPendingFavs((p) => new Set([...p].filter((id) => id !== a.id))));
  };

  const [emptyVariant, emptyScale, emptyTitle, emptyBtn, EmptyIcon, emptyDesc] = EMPTY_META[lifecycle];
  const loadingCards = agents.isPending || Boolean(agents.data && draining && !filtered.length && !showCreateCards);
  const listEmpty = Boolean(agents.data && !agents.hasNextPage && !agents.data.length && !hasFilter);

  return (
    <Page>
      <PageTopbar>
        <PageHeader
          title="找专家"
          actions={
            <>
              <FileInput
                controller={importCtrl}
                aria-label="导入专家文件"
                accept="application/zip,.zip,text/markdown,.md"
                disabled={importing}
                className="contents"
                onValueChange={(files, d) => {
                  d.cancel();
                  const f = files[0];
                  if (f) void (f.name.toLowerCase().endsWith('.md') ? importFile(f) : setPendingImport(f));
                }}
              />
              <Button
                ref={createBtnRef}
                disabled={importing}
                {...(canCreate ? {} : { className: 'hidden' })}
                onClick={(e) => openCreate(e.currentTarget, role || '通用助手')}
              >
                <L.Plus data-icon="inline-start" /> 新建专家
              </Button>
              {canCreate && canImport && (
                <ActionMenu
                  triggerRef={moreRef}
                  title="更多操作"
                  disabled={importing}
                  busy={importing}
                  items={[
                    {
                      label: importing ? '导入中…' : '导入专家',
                      icon: L.Upload,
                      title: '导入专家 ZIP 或 agent.md',
                      disabled: importing,
                      onSelect: () => {
                        trigger.capture(moreRef.current);
                        importCtrl.open();
                      },
                    },
                  ]}
                />
              )}
            </>
          }
        />
        <AgentsToolbar
          query={query}
          lifecycle={lifecycle}
          status={status}
          role={role}
          tag={tag}
          sort={sort}
          favoriteOnly={favoriteOnly}
          hasRoleData={hasRoleData}
          activeFilterCount={activeFilterCount}
          tagOpts={tagOpts}
          onPatchSearch={setSearch}
        />
      </PageTopbar>
      <PageBody>
        {loadingCards && <St.LoadingState rows={4} layout="cards" />}
        {agents.isError && !agents.isFetchNextPageError && (
          <St.ErrorState error={agents.error} onRetry={() => void agents.refetch()} />
        )}
        {listEmpty &&
          (me.isPending ? (
            <St.LoadingState rows={4} layout="cards" />
          ) : me.isError ? (
            <St.ErrorState error={me.error} onRetry={() => void me.refetch()} />
          ) : canCreate && lifecycle === 'active' ? null : (
            <St.EmptyState
              variant={emptyVariant}
              scale={emptyScale}
              icon={EmptyIcon && <EmptyIcon className="size-5" aria-hidden="true" />}
              title={emptyTitle}
              description={emptyDesc}
              secondaryAction={
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    lifecycle === 'active'
                      ? void queryClient.invalidateQueries({ queryKey: Q.meQuery.queryKey })
                      : setSearch({ lifecycle: undefined })
                  }
                >
                  {emptyBtn}
                </Button>
              }
            />
          ))}
        {agents.data &&
          !draining &&
          !(agents.isError && !agents.isFetchNextPageError) &&
          !filtered.length &&
          (agents.data.length > 0 || hasFilter) && (
            <St.EmptyState
              variant="filter"
              scale="section"
              title="没有匹配的专家"
              activeFilters={activeFilters}
              action={
                <Button variant="outline" size="sm" onClick={() => setSearch(CLEAR_FILTERS)}>
                  清除全部筛选
                </Button>
              }
            />
          )}

        {agents.data && (showCreateCards || filtered.length > 0) && (
          <ul aria-label="专家列表" className={CLS.grid}>
            {showCreateCards && (
              <>
                {(
                  [
                    [
                      '通用助手',
                      'scale-90',
                      createShowcaseAvatars.map((src) => (
                        <span key={src} className="agent-create-fan__chip">
                          <img src={src} alt="" />
                        </span>
                      )),
                      '新建专家',
                    ],
                    [
                      '数字分身',
                      'flex items-center justify-center',
                      <img
                        key="twin"
                        src={digitalTwinPortrait}
                        alt=""
                        className="agent-create-fan__portrait size-16 rounded-full object-cover"
                      />,
                      '创建数字分身',
                    ],
                  ] as const
                ).map(([nextRole, artCls, art, label]) => (
                  <li key={label} className="min-w-0">
                    <ButtonPrimitive
                      disabled={importing}
                      onClick={(e) => openCreate(e.currentTarget, nextRole)}
                      className={`agent-create-fan ${CLS.fanExtra}`}
                    >
                      <span className={`agent-create-fan__art ${artCls}`} aria-hidden="true">
                        {art}
                      </span>
                      <span className="agent-create-fan__label">
                        <L.Plus aria-hidden="true" />
                        <span>{label}</span>
                      </span>
                    </ButtonPrimitive>
                  </li>
                ))}
              </>
            )}
            {filtered.map((a) => (
              <AgentCard
                key={a.id}
                agent={a}
                lifecycle={lifecycle}
                canUse={canUse}
                importing={importing}
                favoritePending={pendingFavs.has(a.id)}
                backTo={location.href}
                rowMenu={rowMenu}
                onToggleFavorite={toggleFav}
                onCaptureTrigger={trigger.capture}
                onOpenBadge={(e, id) => {
                  badgeTrigger.track(e);
                  setBadgeId(id);
                }}
              />
            ))}
          </ul>
        )}
        <CursorListFooter query={agents} autoDrain={drainAgents && !capped} errorTitle="列表没有加载完" />
      </PageBody>

      <D.Dialog open={badgeAgent !== null} onOpenChange={(open) => !open && setBadgeId(null)}>
        <D.DialogContent
          variant="bare"
          showCloseButton={false}
          finalFocus={() => badgeTrigger.finalFocus() ?? document.getElementById('agents-search')}
          className={CLS.bDlg}
        >
          <D.DialogTitle className="sr-only">{badgeAgent ? `${badgeAgent.name} 的工牌` : '数字员工工牌'}</D.DialogTitle>
          <D.DialogClose
            render={<Button variant="outline" size="sm" className="pointer-events-auto absolute right-4 top-4 z-20" />}
          >
            关闭
          </D.DialogClose>
          <div className={CLS.bWrap}>{badgeAgent && <AgentEmployeeBadge agent={badgeAgent} />}</div>
        </D.DialogContent>
      </D.Dialog>

      <ConfirmDialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        title={`删除专家「${deleting?.name ?? ''}」`}
        description="专家会移入「已删除」并停止被发现，会话、消息与绑定关系都会保留，可随时恢复。"
        finalFocus={trigger.finalFocus}
        onConfirm={async () => {
          if (!deleting) return;
          await remove.mutateAsync(deleting.id);
          setDeleting(null);
        }}
      />
      {createRole && (
        <CreateAgentDialog
          initialRole={createRole}
          finalFocus={trigger.finalFocus}
          onClose={() => setCreateRole(null)}
          onCreated={(a) => (setCreateRole(null), goDetail(a.id))}
        />
      )}
      {pendingImport && (
        <AgentImportDialog
          file={pendingImport}
          finalFocus={trigger.finalFocus}
          onClose={() => setPendingImport(null)}
          onSubmitImport={importFile}
        />
      )}
      <RowActionsMenu
        menu={rowMenu}
        items={(a) => {
          const canDel = canDeleteAny && (a.ownerBusinessId === currentBizId || can(me.data, 'agents.transfer'));
          const archived = a.archivedAt != null;
          const deleted = a.deletedAt != null;
          const run = (m: typeof restore, msg: string) => () =>
            m.mutate(a.id, { onSuccess: () => toastSuccess(msg), onError: toastError });
          return [
            !archived &&
              !deleted && {
                label: '配置',
                icon: L.SlidersHorizontal,
                disabled: importing,
                onSelect: () => goDetail(a.id, { tab: 'config' }),
              },
            canDel &&
              (archived || deleted) && {
                label: '恢复',
                icon: L.ArchiveRestore,
                disabled: restore.isPending,
                onSelect: run(restore, '已恢复专家'),
              },
            canDel &&
              !archived &&
              !deleted && {
                label: '归档',
                icon: L.Archive,
                disabled: archive.isPending,
                onSelect: run(archive, '已归档专家'),
              },
            canDel && !deleted && { label: '删除', icon: L.Trash2, danger: true, onSelect: () => setDeleting(a) },
          ];
        }}
      />
    </Page>
  );
}

function AgentEmployeeBadge({ agent }: { agent: AgentSummary }) {
  const createdAt = badgeCreatedAt(agent.createdAt);
  const dotCls = cn('size-1.5 rounded-full', agent.enabled ? 'bg-badge-accent' : 'bg-subtle');
  const stCls = cn('inline-flex items-center gap-1.5', agent.enabled ? 'text-badge-accent' : 'text-muted-foreground');
  return (
    <div className="badge-swing pointer-events-none flex h-full w-full flex-col items-center">
      <div aria-hidden="true" className="flex shrink-0 flex-col items-center">
        <div className={CLS.lanyard}>
          <span className={CLS.lanyardTxt}>PACE</span>
        </div>
        <svg
          viewBox="0 0 64 44"
          className="relative z-10 -mt-1 h-11 w-16 text-line-strong"
          fill="none"
          aria-hidden="true"
        >
          <circle cx="32" cy="12" r="9" stroke="currentColor" strokeWidth="5" />
          <rect
            x="18"
            y="20"
            width="28"
            height="16"
            rx="5"
            fill="var(--color-surface)"
            stroke="currentColor"
            strokeWidth="3"
          />
          <path d="M25 28 H39" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
        </svg>
      </div>
      {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- 滚动容器必须进入键盘序列才能滚动 */}
      <section tabIndex={0} aria-label="工牌内容" className={CLS.bSec}>
        <div className={CLS.bCard}>
          <div aria-hidden="true" className={CLS.slot} />
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-fg">
              <img src="/brand/pace-mark.svg" alt="" aria-hidden="true" className="size-6" />
              <span className="text-sm font-semibold tracking-badge-brand">PACE</span>
            </div>
            <div className="flex items-center gap-3">
              <div aria-hidden="true" className="grid grid-cols-3 gap-1.5">
                {BADGE_DOTS.map((i) => (
                  <span key={i} className="size-1 rounded-full bg-badge-accent/35" />
                ))}
              </div>
              <span className="text-xs text-muted-foreground">数字员工</span>
            </div>
          </div>
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
              <span>工号</span>
              <span className="min-w-0 font-mono break-all text-fg">{agent.id}</span>
              <span aria-hidden="true" className="text-line-strong">
                ·
              </span>
              <span className="sr-only">状态：</span>
              <span className={stCls}>
                <span aria-hidden="true" className={dotCls} />
                {agent.enabled ? '在职' : '已停用'}
              </span>
            </div>
            <div aria-hidden="true" className="h-0.5 w-8 rounded-full bg-badge-accent" />
          </div>
          <div className="flex items-start justify-between gap-4">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <div className={CLS.bName}>{agent.name}</div>
              <p className={CLS.bRole}>
                <span className="sr-only">角色：</span>
                {roleOf(agent)}
              </p>
            </div>
            <AgentAvatar agent={agent} variant="badge" className="size-24" />
          </div>
          <div className="rounded-dialog bg-badge-accent-soft p-4">
            <div className="text-sm font-medium text-badge-accent">职责简介</div>
            <p className={CLS.bDesc}>
              <span className="sr-only">介绍：</span>
              {agent.description.trim() || '未填写介绍'}
            </p>
          </div>
          <dl className="flex flex-col text-base">
            <div className="flex items-center justify-between gap-4 border-t border-line py-3">
              <dt className="inline-flex items-center gap-2 text-muted-foreground">
                <L.Calendar aria-hidden="true" className="text-badge-accent" /> 入职日期
              </dt>
              <dd className="min-w-0 text-right break-words text-fg">
                {createdAt.iso ? (
                  <time dateTime={createdAt.iso} title={createdAt.iso}>
                    {createdAt.label}
                  </time>
                ) : (
                  createdAt.label
                )}
              </dd>
            </div>
          </dl>
          <div className="mt-auto flex flex-col gap-1 border-t border-line pt-4">
            <p className="text-xs text-muted-foreground">本工牌信息同步自智能体定义，随身份信息更新。</p>
            <span className="font-mono text-2xs break-all text-muted-foreground">{agent.id}</span>
          </div>
        </div>
      </section>
    </div>
  );
}
