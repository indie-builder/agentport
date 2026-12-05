import {
  AGENT_PACKAGE_MAX_BYTES,
  AGENT_ROLES,
  type AgentInput,
  type AgentSummary,
  MARKDOWN_FILE_MAX_BYTES,
} from '@agentport/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { createMenuController } from '@ui-sdk/react/menu';
import {
  Archive,
  ArchiveRestore,
  Calendar,
  EllipsisVertical,
  IdCard,
  Plus,
  SlidersHorizontal,
  Star,
  Trash2,
  Upload,
} from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import digitalTwinPortrait from '../../assets/agents/digital-twin.png';
import { AgentAvatar, createShowcaseAvatars } from '../../components/agent/agent-avatar.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { FilterPopover } from '../../components/filter-popover.js';
import { FilterSelect } from '../../components/filter-select.js';
import { FormDialog, SelectField } from '../../components/form-dialog.js';
import { Page, PageBody, PageHeader, PageToolbar, PageTopbar } from '../../components/page.js';
import { SearchInput } from '../../components/search-input.js';
import {
  type EmptyFilterChip,
  EmptyState,
  ErrorState,
  LoadingState,
} from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '../../components/ui/card.js';
import { Dialog, DialogClose, DialogContent, DialogTitle } from '../../components/ui/dialog.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { createFileInputController, FileInput } from '../../components/ui/file-input.js';
import { can } from '../../lib/access.js';
import { api } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { badgeCreatedAt, formatLastUsed } from '../../lib/format.js';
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
import { CreateAgentDialog } from './create-agent-dialog.js';

const LIFECYCLE_OPTS = [
  { value: 'active', label: '进行中' },
  { value: 'archived', label: '已归档' },
  { value: 'deleted', label: '已删除' },
];
const STATUS_OPTS = [
  { value: 'enabled', label: '已启用' },
  { value: 'all', label: '全部' },
  { value: 'disabled', label: '已停用' },
];
const SORT_OPTS = [
  { value: 'newest', label: '最新创建' },
  { value: 'recent', label: '最近使用' },
  { value: 'name', label: '名称排序' },
];
const ROLE_OPTS = [
  { value: '', label: '全部角色' },
  ...AGENT_ROLES.map((r) => ({ value: r, label: r })),
];
const BADGE_DOTS = Array.from({ length: 9 }, (_, i) => i);
const importSchema = z.object({ environmentId: z.string() });
const GRID_CLS = 'grid grid-cols-[repeat(auto-fill,minmax(min(100%,256px),1fr))] gap-4 pt-2';
const FAN_CLS =
  'agent-create-fan h-full min-h-44 w-full disabled:pointer-events-none disabled:opacity-60';
const LINK_TITLE_CLS =
  'block min-w-0 truncate rounded-item text-base font-medium text-fg transition-colors hover:text-primary hover:underline hover:underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
const TAG_CLS = 'rounded-tag bg-chip px-1.5 py-0.5 text-2xs text-muted-foreground';

export function AgentsPage() {
  const me = useQuery(meQuery);
  const [canCreate, canImport, canUse, canDeleteAny] = [
    can(me.data, 'agents.create'),
    can(me.data, 'agents.import'),
    can(me.data, 'agents.use'),
    can(me.data, 'agents.delete'),
  ];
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

  const setSearch = (patch: Partial<typeof search>, replace = false) =>
    void navigate({ to: '/agents', search: { ...search, ...patch }, replace });

  const agents = useAgentsBrowse({
    status: lifecycle,
    ...(query.trim() ? { q: query.trim() } : {}),
    ...(tag ? { tag } : {}),
    ...(favoriteOnly ? { favorite: 'true' as const } : {}),
    ...(sort === 'name' || sort === 'recent' ? { sort } : {}),
  });
  const agentTags = useAgentTags();
  const favorite = useSetAgentFavorite();
  const archive = useArchiveAgent();
  const restore = useRestoreAgent();
  const remove = useDeleteAgent();
  const runtimeEnvs = useRuntimeEnvironments();
  useDrainPages(runtimeEnvs);

  const [createRole, setCreateRole] = useState<AgentInput['role'] | null>(null);
  const [deleting, setDeleting] = useState<{ id: string; name: string } | null>(null);
  const [importing, setImporting] = useState(false);
  const [pendingImport, setPendingImport] = useState<File | null>(null);
  const [pendingFavs, setPendingFavs] = useState<Set<string>>(() => new Set());
  const [badgeId, setBadgeId] = useState<string | null>(null);
  const [importCtrl] = useState(createFileInputController);
  const [rowMenu] = useState(() => createMenuController<AgentSummary>());
  const badgeTriggerRef = useRef<HTMLElement | null>(null);
  const createBtnRef = useRef<HTMLButtonElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);

  const hasRoleData = (agents.data ?? []).some((a) => a.role !== undefined);
  const activeFilterCount =
    Number(lifecycle !== 'active') +
    Number(status !== 'enabled') +
    Number(role !== '') +
    Number(tag !== '');
  const returnFocus = () =>
    triggerRef.current?.isConnected ? triggerRef.current : createBtnRef.current;
  const openCreate = (el: HTMLElement, nextRole: AgentInput['role']) => {
    triggerRef.current = el;
    setCreateRole(nextRole);
  };

  const importFile = async (file: File, runtimeEnvironmentId?: string) => {
    setImporting(true);
    try {
      const isMd = file.name.toLowerCase().endsWith('.md');
      if (file.size > (isMd ? MARKDOWN_FILE_MAX_BYTES : AGENT_PACKAGE_MAX_BYTES)) {
        return toastError(
          new Error(isMd ? 'agent.md 不能超过 128 KB，请精简后重试。' : '导入文件不能超过 1 MiB。'),
        );
      }
      const res = isMd
        ? await api.importAgentFile(await file.text())
        : await api.importAgent(file, undefined, runtimeEnvironmentId);
      await Promise.all(
        [AGENTS_QUERY_KEY, SERVERS_QUERY_KEY, SKILLS_QUERY_KEY, OVERVIEW_QUERY_KEY].map(([k]) =>
          queryClient.invalidateQueries({ queryKey: [k] }),
        ),
      );
      toastSuccess(
        `已导入「${res.agent.name}」${res.warnings.length ? `，${res.warnings.length} 条提示` : ''}`,
      );
      void navigate({
        to: '/agents/$agentId',
        params: { agentId: res.agent.id },
        search: { backTo: location.href },
        state: { importWarnings: [...new Set(res.warnings)] },
      });
    } catch (e) {
      toastError(e);
    } finally {
      setImporting(false);
    }
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (agents.data ?? []).filter(
      (a) =>
        (lifecycle !== 'active' || status === 'all' || a.enabled === (status === 'enabled')) &&
        (!hasRoleData || !role || (a.role?.trim() || '通用助手') === role) &&
        (!q ||
          `${a.name} ${a.slug} ${a.description} ${a.role?.trim() || '通用助手'}`
            .toLowerCase()
            .includes(q)),
    );
  }, [agents.data, lifecycle, status, role, hasRoleData, query]);

  const badgeAgent = badgeId ? ((agents.data ?? []).find((a) => a.id === badgeId) ?? null) : null;
  const activeFilters = (
    [
      query.trim() && {
        key: 'q',
        label: '关键词',
        value: query.trim(),
        onRemove: () => setSearch({ q: undefined }, true),
      },
      lifecycle !== 'active' && {
        key: 'lifecycle',
        label: '生命周期',
        value: lifecycle === 'archived' ? '已归档' : '已删除',
        onRemove: () => setSearch({ lifecycle: undefined }),
      },
      lifecycle === 'active' &&
        status !== 'enabled' && {
          key: 'status',
          label: '状态',
          value: status === 'all' ? '全部' : '已停用',
          onRemove: () => setSearch({ status: undefined }),
        },
      role && {
        key: 'role',
        label: '角色',
        value: role,
        onRemove: () => setSearch({ role: undefined }),
      },
      tag && {
        key: 'tag',
        label: '标签',
        value: tag,
        onRemove: () => setSearch({ tag: undefined }),
      },
      favoriteOnly && {
        key: 'favorite',
        label: '收藏',
        value: '仅看收藏',
        onRemove: () => setSearch({ favorite: undefined }),
      },
    ] as Array<EmptyFilterChip | false>
  ).filter((x): x is EmptyFilterChip => Boolean(x));

  const hasFilter = Boolean(
    query.trim() || tag || favoriteOnly || role || (lifecycle === 'active' && status !== 'enabled'),
  );
  const showCreateCards =
    canCreate && lifecycle === 'active' && !(activeFilters.length > 0 && filtered.length === 0);

  const filterControls = [
    {
      value: lifecycle,
      options: LIFECYCLE_OPTS,
      label: '按生命周期筛选',
      onChange: (n: string) =>
        (n === 'active' || n === 'archived' || n === 'deleted') &&
        setSearch({ lifecycle: n === 'active' ? undefined : n }),
    },
    {
      value: status,
      options: STATUS_OPTS,
      label: '按启用状态筛选',
      onChange: (n: string) =>
        (n === 'all' || n === 'enabled' || n === 'disabled') &&
        setSearch({ status: n === 'enabled' ? undefined : n }),
    },
    ...(hasRoleData
      ? [
          {
            value: role,
            options: ROLE_OPTS,
            label: '按角色筛选',
            onChange: (n: string) =>
              (n === '' || AGENT_ROLES.includes(n as (typeof AGENT_ROLES)[number])) &&
              setSearch({ role: n === '' ? undefined : (n as (typeof AGENT_ROLES)[number]) }),
          },
        ]
      : []),
    {
      value: tag,
      options: [
        { value: '', label: '全部标签' },
        ...(agentTags.data?.items ?? []).map((t) => ({ value: t, label: t })),
      ],
      label: '按标签筛选',
      onChange: (n: string) => setSearch({ tag: n === '' ? undefined : n }),
    },
  ];

  const toggleFavorite = (a: AgentSummary) => {
    if (pendingFavs.has(a.id)) return;
    setPendingFavs((p) => new Set(p).add(a.id));
    void favorite
      .mutateAsync({ id: a.id, favorite: !a.isFavorite })
      .catch(toastError)
      .finally(() =>
        setPendingFavs((p) => {
          const n = new Set(p);
          n.delete(a.id);
          return n;
        }),
      );
  };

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
                onValueChange={(files, details) => {
                  details.cancel();
                  const f = files[0];
                  if (!f) return;
                  if (f.name.toLowerCase().endsWith('.md')) void importFile(f);
                  else setPendingImport(f);
                }}
              />
              <Button
                ref={createBtnRef}
                disabled={importing}
                {...(canCreate ? {} : { className: 'hidden' })}
                onClick={(e) => openCreate(e.currentTarget, role || '通用助手')}
              >
                <Plus data-icon="inline-start" /> 新建专家
              </Button>
              {canCreate && canImport && (
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button
                        ref={moreRef}
                        variant="ghost"
                        size="icon"
                        aria-label="更多操作"
                        title="更多操作"
                        disabled={importing}
                        aria-busy={importing}
                      >
                        <EllipsisVertical aria-hidden="true" />
                      </Button>
                    }
                  />
                  <DropdownMenuContent align="end" sideOffset={4}>
                    <DropdownMenuGroup>
                      <DropdownMenuItem
                        title="导入专家 ZIP 或 agent.md"
                        disabled={importing}
                        onSelect={() => {
                          triggerRef.current = moreRef.current;
                          importCtrl.open();
                        }}
                      >
                        <Upload className="size-4" aria-hidden="true" />
                        {importing ? '导入中…' : '导入专家'}
                      </DropdownMenuItem>
                    </DropdownMenuGroup>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </>
          }
        />
        <PageToolbar>
          <SearchInput
            label="搜索专家"
            inputId="agents-search"
            placeholder="搜索专家…"
            value={query}
            onChange={(n) => setSearch({ q: n || undefined }, true)}
            className="w-56 min-w-0"
          />
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <FilterPopover activeCount={activeFilterCount}>
              {filterControls.map((f) => (
                <FilterSelect
                  key={f.label}
                  value={f.value}
                  onValueChange={f.onChange}
                  options={f.options}
                  label={f.label}
                  className="w-full"
                />
              ))}
            </FilterPopover>
            <Button
              variant={favoriteOnly ? 'secondary' : 'outline'}
              aria-pressed={favoriteOnly}
              onClick={() => setSearch({ favorite: favoriteOnly ? undefined : '1' })}
            >
              <Star
                data-icon="inline-start"
                className={favoriteOnly ? 'fill-current' : undefined}
              />{' '}
              收藏
            </Button>
            <FilterSelect
              value={sort}
              onValueChange={(n) => {
                if (n !== 'newest' && n !== 'name' && n !== 'recent') return;
                setSearch(
                  n === 'recent'
                    ? { sort: undefined, order: 'recent' }
                    : { order: undefined, sort: n === 'newest' ? undefined : n },
                );
              }}
              options={SORT_OPTS}
              label="专家排序"
              className="w-32"
            />
          </div>
        </PageToolbar>
      </PageTopbar>
      <PageBody>
        {agents.isPending && <LoadingState rows={4} layout="cards" />}
        {agents.isError && !agents.isFetchNextPageError && (
          <ErrorState error={agents.error} onRetry={() => void agents.refetch()} />
        )}
        {agents.data &&
          !agents.hasNextPage &&
          agents.data.length === 0 &&
          !hasFilter &&
          (me.isPending ? (
            <LoadingState rows={4} layout="cards" />
          ) : me.isError ? (
            <ErrorState error={me.error} onRetry={() => void me.refetch()} />
          ) : canCreate && lifecycle === 'active' ? null : (
            <EmptyState
              variant={lifecycle === 'active' ? 'permission' : 'clear'}
              scale={lifecycle === 'active' ? 'page' : 'section'}
              icon={
                lifecycle === 'archived' ? (
                  <Archive className="size-5" aria-hidden="true" />
                ) : lifecycle === 'deleted' ? (
                  <Trash2 className="size-5" aria-hidden="true" />
                ) : undefined
              }
              title={
                lifecycle === 'active'
                  ? '还没有可用的专家'
                  : lifecycle === 'archived'
                    ? '没有已归档的专家'
                    : '回收站为空'
              }
              description={
                lifecycle === 'active'
                  ? '管理员为你分配专家或开启创建权限后，会显示在这里。'
                  : undefined
              }
              secondaryAction={
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    lifecycle === 'active'
                      ? void queryClient.invalidateQueries({ queryKey: meQuery.queryKey })
                      : setSearch({ lifecycle: undefined })
                  }
                >
                  {lifecycle === 'active' ? '刷新权限' : '返回使用中的专家'}
                </Button>
              }
            />
          ))}
        {agents.data &&
          !agents.hasNextPage &&
          filtered.length === 0 &&
          (agents.data.length > 0 || hasFilter) && (
            <EmptyState
              variant="filter"
              scale="section"
              title="没有匹配的专家"
              activeFilters={activeFilters}
              action={
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    setSearch({
                      q: undefined,
                      role: undefined,
                      tag: undefined,
                      favorite: undefined,
                      lifecycle: undefined,
                      order: undefined,
                      status: undefined,
                    })
                  }
                >
                  清除全部筛选
                </Button>
              }
            />
          )}

        {agents.data && (showCreateCards || filtered.length > 0) && (
          <ul aria-label="专家列表" className={GRID_CLS}>
            {showCreateCards && (
              <>
                <li className="min-w-0">
                  <ButtonPrimitive
                    disabled={importing}
                    onClick={(e) => openCreate(e.currentTarget, '通用助手')}
                    className={FAN_CLS}
                  >
                    <span className="agent-create-fan__art scale-90" aria-hidden="true">
                      {createShowcaseAvatars.map((src) => (
                        <span key={src} className="agent-create-fan__chip">
                          <img src={src} alt="" />
                        </span>
                      ))}
                    </span>
                    <span className="agent-create-fan__label">
                      <Plus aria-hidden="true" />
                      <span>新建专家</span>
                    </span>
                  </ButtonPrimitive>
                </li>
                <li className="min-w-0">
                  <ButtonPrimitive
                    disabled={importing}
                    onClick={(e) => openCreate(e.currentTarget, '数字分身')}
                    className={FAN_CLS}
                  >
                    <span
                      className="agent-create-fan__art flex items-center justify-center"
                      aria-hidden="true"
                    >
                      <img
                        src={digitalTwinPortrait}
                        alt=""
                        className="agent-create-fan__portrait size-16 rounded-full object-cover"
                      />
                    </span>
                    <span className="agent-create-fan__label">
                      <Plus aria-hidden="true" />
                      <span>创建数字分身</span>
                    </span>
                  </ButtonPrimitive>
                </li>
              </>
            )}
            {filtered.map((a) => {
              const roleLabel = a.role?.trim() || '通用助手';
              const archived = a.archivedAt != null;
              const deleted = a.deletedAt != null;
              const tags = a.tags ?? [];
              const lastUsed = formatLastUsed(a.lastUsedAt);
              const badge = deleted ? '已删除' : archived ? '已归档' : !a.enabled ? '已停用' : null;
              const unavailable = deleted
                ? '专家已删除，恢复后才能开始对话'
                : archived
                  ? '专家已归档，恢复后才能开始对话'
                  : a.enabled
                    ? '当前账户没有使用该专家的权限'
                    : '专家已停用，启用后才能开始对话';
              return (
                <li key={a.id} className="min-w-0">
                  <Card gap="sm" className="h-full min-h-44">
                    <CardHeader className="flex flex-row items-start gap-3">
                      <AgentAvatar agent={a} />
                      <div className="flex min-w-0 flex-1 flex-col gap-1">
                        <CardTitle>
                          <h2 className="min-w-0">
                            {archived || deleted ? (
                              <span className="block min-w-0 truncate text-base font-medium text-fg">
                                {a.name}
                              </span>
                            ) : (
                              <Link
                                to="/agents/$agentId"
                                params={{ agentId: a.id }}
                                search={{ backTo: location.href }}
                                title={a.name}
                                disabled={importing}
                                className={LINK_TITLE_CLS}
                              >
                                {a.name}
                              </Link>
                            )}
                          </h2>
                        </CardTitle>
                        <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
                          <span className="min-w-0 truncate" title={roleLabel}>
                            {roleLabel}
                          </span>
                          {badge && <StatusBadge className="shrink-0">{badge}</StatusBadge>}
                        </div>
                        {tags.length > 0 && (
                          <div className="flex flex-wrap gap-1">
                            {tags.slice(0, 3).map((t) => (
                              <span key={t} className={TAG_CLS}>
                                {t}
                              </span>
                            ))}
                            {tags.length > 3 && (
                              <span title={tags.slice(3).join('、')} className={TAG_CLS}>
                                +{tags.length - 3}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                      <CardAction className="flex items-center gap-1 self-start">
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={a.isFavorite ? `取消收藏 ${a.name}` : `收藏 ${a.name}`}
                          aria-pressed={a.isFavorite}
                          disabled={pendingFavs.has(a.id) || archived || deleted}
                          onClick={() => toggleFavorite(a)}
                        >
                          <Star className={a.isFavorite ? 'fill-current' : undefined} />
                        </Button>
                        <DropdownMenuTrigger
                          controller={rowMenu}
                          payload={a}
                          render={
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={`操作 ${a.name}`}
                              onFocus={(e) => {
                                triggerRef.current = e.currentTarget;
                              }}
                              onPointerDown={(e) => {
                                triggerRef.current = e.currentTarget;
                              }}
                              onClick={(e) => {
                                triggerRef.current = e.currentTarget;
                              }}
                            >
                              <EllipsisVertical />
                            </Button>
                          }
                        />
                      </CardAction>
                    </CardHeader>
                    <CardContent className="flex flex-1 flex-col justify-center gap-2">
                      {a.description.trim() && (
                        <CardDescription className="line-clamp-2 break-words">
                          {a.description}
                        </CardDescription>
                      )}
                      {a.enabled && !canUse && lifecycle === 'active' && (
                        <p
                          id={`agent-use-denied-${a.id}`}
                          className="text-xs text-muted-foreground"
                        >
                          当前账户没有使用该专家的权限，无法开始对话。
                        </p>
                      )}
                      {lastUsed && (
                        <p className="text-xs text-muted-foreground">最近使用 {lastUsed}</p>
                      )}
                    </CardContent>
                    <CardContent className="flex items-center justify-between gap-2 [&>:last-child[data-variant=ghost]]:-mr-2.5">
                      {lifecycle === 'active' && a.enabled && canUse ? (
                        <Link
                          to="/chat"
                          search={{ agent: a.id }}
                          disabled={importing}
                          aria-label={`与 ${a.name} 开始对话`}
                          className={buttonVariants({ variant: 'secondary' })}
                        >
                          开始对话
                        </Link>
                      ) : (
                        <Button
                          variant="outline"
                          disabled
                          aria-label={`与 ${a.name} 开始对话`}
                          aria-describedby={
                            lifecycle === 'active' && a.enabled
                              ? `agent-use-denied-${a.id}`
                              : undefined
                          }
                          title={unavailable}
                        >
                          开始对话
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        aria-label={`查看 ${a.name} 工牌`}
                        title="数字员工工牌"
                        onClick={(e) => {
                          badgeTriggerRef.current = e.currentTarget;
                          setBadgeId(a.id);
                        }}
                      >
                        <IdCard data-icon="inline-start" /> 工牌
                      </Button>
                    </CardContent>
                  </Card>
                </li>
              );
            })}
          </ul>
        )}
        <CursorListFooter query={agents} errorTitle="列表没有加载完" />
      </PageBody>

      <Dialog open={badgeAgent !== null} onOpenChange={(open) => !open && setBadgeId(null)}>
        <DialogContent
          variant="bare"
          showCloseButton={false}
          finalFocus={() =>
            badgeTriggerRef.current?.isConnected
              ? badgeTriggerRef.current
              : document.getElementById('agents-search')
          }
          className="pointer-events-none top-0 left-1/2 flex h-[100dvh] max-h-none w-[calc(100vw-32px)] max-w-[520px] origin-top -translate-x-1/2 translate-y-0 flex-col overflow-hidden sm:max-w-[520px]"
        >
          <DialogTitle className="sr-only">
            {badgeAgent ? `${badgeAgent.name} 的工牌` : '数字员工工牌'}
          </DialogTitle>
          <DialogClose
            render={
              <Button
                variant="outline"
                size="sm"
                className="pointer-events-auto absolute right-4 top-4 z-20"
              />
            }
          >
            关闭
          </DialogClose>
          <div className="pointer-events-none flex min-h-0 w-full flex-1 flex-col items-center overscroll-contain">
            {badgeAgent && <AgentEmployeeBadge agent={badgeAgent} />}
          </div>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        title={`删除专家「${deleting?.name ?? ''}」`}
        description="专家会移入「已删除」并停止被发现，会话、消息与绑定关系都会保留，可随时恢复。"
        finalFocus={returnFocus}
        onConfirm={async () => {
          if (!deleting) return;
          await remove.mutateAsync(deleting.id);
          setDeleting(null);
        }}
      />

      {createRole && (
        <CreateAgentDialog
          initialRole={createRole}
          finalFocus={returnFocus}
          onClose={() => setCreateRole(null)}
          onCreated={(a) => {
            setCreateRole(null);
            void navigate({
              to: '/agents/$agentId',
              params: { agentId: a.id },
              search: { backTo: location.href },
            });
          }}
        />
      )}

      {pendingImport && (
        <FormDialog
          title="导入专家包"
          description={pendingImport.name}
          className="max-w-md sm:max-w-md"
          finalFocus={returnFocus}
          schema={importSchema}
          defaultValues={{ environmentId: 'match' }}
          submitLabel="导入"
          onClose={() => setPendingImport(null)}
          onSubmit={async ({ environmentId }) => {
            const f = pendingImport;
            setPendingImport(null);
            await importFile(f, environmentId === 'match' ? undefined : environmentId);
          }}
        >
          {(form) => (
            <SelectField
              control={form.control}
              name="environmentId"
              label="目标运行环境"
              options={[
                { value: 'match', label: '按包中名称匹配' },
                ...(runtimeEnvs.data ?? []).map((e) => ({ value: e.id, label: e.name })),
              ]}
              description={
                runtimeEnvs.isError ? '运行环境列表没有加载出来，只能按包中名称匹配。' : undefined
              }
            />
          )}
        </FormDialog>
      )}

      <DropdownMenu controller={rowMenu}>
        <DropdownMenuContent align="end">
          {(state) => {
            const a = state.payload as AgentSummary | undefined;
            if (!a) return null;
            const canDel =
              canDeleteAny &&
              (a.ownerBusinessId === currentBusinessId || can(me.data, 'agents.transfer'));
            const archived = a.archivedAt != null;
            const deleted = a.deletedAt != null;
            return (
              <DropdownMenuGroup>
                {!archived && !deleted && (
                  <DropdownMenuItem
                    disabled={importing}
                    onSelect={() =>
                      void navigate({
                        to: '/agents/$agentId',
                        params: { agentId: a.id },
                        search: { tab: 'config', backTo: location.href },
                      })
                    }
                  >
                    <SlidersHorizontal className="size-4" /> 配置
                  </DropdownMenuItem>
                )}
                {canDel && (archived || deleted) && (
                  <DropdownMenuItem
                    disabled={restore.isPending}
                    data-agent-confirm={`恢复专家「${a.name}」`}
                    onSelect={() =>
                      restore.mutate(a.id, {
                        onSuccess: () => toastSuccess('已恢复专家'),
                        onError: toastError,
                      })
                    }
                  >
                    <ArchiveRestore className="size-4" /> 恢复
                  </DropdownMenuItem>
                )}
                {canDel && !archived && !deleted && (
                  <DropdownMenuItem
                    disabled={archive.isPending}
                    data-agent-confirm={`归档专家「${a.name}」`}
                    onSelect={() =>
                      archive.mutate(a.id, {
                        onSuccess: () => toastSuccess('已归档专家'),
                        onError: toastError,
                      })
                    }
                  >
                    <Archive className="size-4" /> 归档
                  </DropdownMenuItem>
                )}
                {canDel && !deleted && (
                  <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(a)}>
                    <Trash2 className="size-4" /> 删除
                  </DropdownMenuItem>
                )}
              </DropdownMenuGroup>
            );
          }}
        </DropdownMenuContent>
      </DropdownMenu>
    </Page>
  );
}

function AgentEmployeeBadge({ agent }: { agent: AgentSummary }) {
  const createdAt = badgeCreatedAt(agent.createdAt);
  return (
    <div className="badge-swing pointer-events-none flex h-full w-full flex-col items-center">
      <div aria-hidden="true" className="flex shrink-0 flex-col items-center">
        <div className="flex h-[22vh] min-h-24 w-24 flex-col items-center rounded-b-xl bg-badge-accent pt-4">
          <span className="text-xs font-semibold tracking-badge-lanyard text-primary-foreground/95 [writing-mode:vertical-rl]">
            PACE
          </span>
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
      <section
        // biome-ignore lint/a11y/noNoninteractiveTabindex: 滚动容器必须进入键盘序列才能滚动
        tabIndex={0}
        aria-label="工牌内容"
        className="pointer-events-auto flex min-h-0 w-full flex-1 items-start justify-center overflow-y-auto overscroll-contain px-6 pt-1.5 pb-8"
      >
        <div className="relative z-0 flex min-h-[480px] w-full max-w-[360px] flex-col gap-5 rounded-3xl border border-line bg-surface p-6 shadow-sm">
          <div
            aria-hidden="true"
            className="absolute -top-1.5 left-1/2 h-3 w-24 -translate-x-1/2 rounded-full border border-line bg-sunken"
          />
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
              <span
                className={cn(
                  'inline-flex items-center gap-1.5',
                  agent.enabled ? 'text-badge-accent' : 'text-muted-foreground',
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    'size-1.5 rounded-full',
                    agent.enabled ? 'bg-badge-accent' : 'bg-subtle',
                  )}
                />
                {agent.enabled ? '在职' : '已停用'}
              </span>
            </div>
            <div aria-hidden="true" className="h-0.5 w-8 rounded-full bg-badge-accent" />
          </div>
          <div className="flex items-start justify-between gap-4">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <div className="text-3xl font-semibold tracking-tight break-words text-fg [overflow-wrap:anywhere]">
                {agent.name}
              </div>
              <p className="text-base break-words text-muted-foreground [overflow-wrap:anywhere]">
                <span className="sr-only">角色：</span>
                {agent.role?.trim() || '通用助手'}
              </p>
            </div>
            <AgentAvatar agent={agent} variant="badge" className="size-24" />
          </div>
          <div className="rounded-dialog bg-badge-accent-soft p-4">
            <div className="text-sm font-medium text-badge-accent">职责简介</div>
            <p className="mt-1.5 text-base break-words whitespace-pre-wrap text-fg [overflow-wrap:anywhere]">
              <span className="sr-only">介绍：</span>
              {agent.description.trim() || '未填写介绍'}
            </p>
          </div>
          <dl className="flex flex-col text-base">
            <div className="flex items-center justify-between gap-4 border-t border-line py-3">
              <dt className="inline-flex items-center gap-2 text-muted-foreground">
                <Calendar aria-hidden="true" className="text-badge-accent" /> 入职日期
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
            <p className="text-xs text-muted-foreground">
              本工牌信息同步自智能体定义，随身份信息更新。
            </p>
            <span className="font-mono text-2xs break-all text-muted-foreground">{agent.id}</span>
          </div>
        </div>
      </section>
    </div>
  );
}
