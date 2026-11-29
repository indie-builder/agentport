import { AGENT_ROLES, type AgentSummary } from '@agentport/shared';
import { Link } from '@tanstack/react-router';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import type { MenuController } from '@ui-sdk/react/menu';
import {
  Archive,
  ArchiveRestore,
  EllipsisVertical,
  IdCard,
  Plus,
  SlidersHorizontal,
  Star,
  Trash2,
  Upload,
} from 'lucide-react';
import type { RefObject } from 'react';
import digitalTwinPortrait from '../../assets/agents/digital-twin.png';
import { AgentAvatar, createShowcaseAvatars } from '../../components/agent/agent-avatar.js';
import { FilterPopover } from '../../components/filter-popover.js';
import { FilterSelect } from '../../components/filter-select.js';
import { MappedStatusBadge, type StatusMapEntry } from '../../components/list-scaffold.js';
import { PageHeader, PageToolbar } from '../../components/page.js';
import { SearchInput } from '../../components/search-input.js';
import type { EmptyFilterChip } from '../../components/states.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '../../components/ui/card.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { FileInput, type FileInputController } from '../../components/ui/file-input.js';
import { formatLastUsed } from '../../lib/format.js';
import { buildFilterChips } from '../../lib/search.js';

export type AgentsSearchPatch = {
  q?: string | undefined;
  lifecycle?: 'active' | 'archived' | 'deleted' | undefined;
  status?: 'all' | 'enabled' | 'disabled' | undefined;
  role?: (typeof AGENT_ROLES)[number] | undefined;
  tag?: string | undefined;
  favorite?: '1' | undefined;
  sort?: 'newest' | 'name' | undefined;
  order?: 'recent' | undefined;
};

export function buildActiveFilters(
  params: {
    query: string;
    lifecycle: 'active' | 'archived' | 'deleted';
    status: 'all' | 'enabled' | 'disabled';
    role: string;
    tag: string;
    favoriteOnly: boolean;
  },
  onUpdateSearch: (patch: AgentsSearchPatch, replace?: boolean) => void,
): EmptyFilterChip[] {
  const { query, lifecycle, status, role, tag, favoriteOnly } = params;
  return buildFilterChips([
    query.trim() && {
      key: 'q',
      label: '关键词',
      value: query.trim(),
      onRemove: () => onUpdateSearch({ q: undefined }, true),
    },
    lifecycle !== 'active' && {
      key: 'lifecycle',
      label: '生命周期',
      value: lifecycle === 'archived' ? '已归档' : '已删除',
      onRemove: () => onUpdateSearch({ lifecycle: undefined }),
    },
    lifecycle === 'active' &&
      status !== 'enabled' && {
        key: 'status',
        label: '状态',
        value: status === 'all' ? '全部' : '已停用',
        onRemove: () => onUpdateSearch({ status: undefined }),
      },
    role && {
      key: 'role',
      label: '角色',
      value: role,
      onRemove: () => onUpdateSearch({ role: undefined }),
    },
    tag && {
      key: 'tag',
      label: '标签',
      value: tag,
      onRemove: () => onUpdateSearch({ tag: undefined }),
    },
    favoriteOnly && {
      key: 'favorite',
      label: '收藏',
      value: '仅看收藏',
      onRemove: () => onUpdateSearch({ favorite: undefined }),
    },
  ]);
}

export function AgentsHeader({
  canCreate,
  canImport,
  importing,
  importController,
  createButtonRef,
  moreTriggerRef,
  onCreateClick,
  onImportOpen,
  onImportFile,
  onPendingImport,
}: {
  canCreate: boolean;
  canImport: boolean;
  importing: boolean;
  importController: FileInputController;
  createButtonRef: RefObject<HTMLButtonElement | null>;
  moreTriggerRef: RefObject<HTMLButtonElement | null>;
  onCreateClick: (trigger: HTMLElement) => void;
  onImportOpen: () => void;
  onImportFile: (file: File) => void;
  onPendingImport: (file: File) => void;
}) {
  return (
    <PageHeader
      title="找专家"
      actions={
        <>
          <FileInput
            controller={importController}
            aria-label="导入专家文件"
            accept="application/zip,.zip,text/markdown,.md"
            disabled={importing}
            className="contents"
            onValueChange={(files, details) => {
              details.cancel();
              const file = files[0];
              if (!file) return;
              if (file.name.toLowerCase().endsWith('.md')) onImportFile(file);
              else onPendingImport(file);
            }}
          />
          <Button
            ref={createButtonRef}
            disabled={importing}
            {...(canCreate ? {} : { className: 'hidden' })}
            onClick={(e) => onCreateClick(e.currentTarget)}
          >
            <Plus data-icon="inline-start" /> 新建专家
          </Button>
          {canCreate && canImport ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    ref={moreTriggerRef}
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
                    onSelect={onImportOpen}
                  >
                    <Upload aria-hidden="true" />
                    {importing ? '导入中…' : '导入专家'}
                  </DropdownMenuItem>
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </>
      }
    />
  );
}

export function AgentsToolbar({
  query,
  lifecycle,
  status,
  role,
  tag,
  favoriteOnly,
  sort,
  hasRoleData,
  tagOptions,
  onUpdateSearch,
}: {
  query: string;
  lifecycle: 'active' | 'archived' | 'deleted';
  status: 'all' | 'enabled' | 'disabled';
  role: string;
  tag: string;
  favoriteOnly: boolean;
  sort: 'newest' | 'name' | 'recent';
  hasRoleData: boolean;
  tagOptions: readonly string[];
  onUpdateSearch: (patch: AgentsSearchPatch, replace?: boolean) => void;
}) {
  const activeFilterCount =
    (lifecycle !== 'active' ? 1 : 0) +
    (status !== 'enabled' ? 1 : 0) +
    (role !== '' ? 1 : 0) +
    (tag !== '' ? 1 : 0);
  const popoverFilters = [
    {
      label: '按生命周期筛选',
      value: lifecycle,
      options: [
        { value: 'active', label: '进行中' },
        { value: 'archived', label: '已归档' },
        { value: 'deleted', label: '已删除' },
      ],
      onChange: (v: string) =>
        (v === 'active' || v === 'archived' || v === 'deleted') &&
        onUpdateSearch({ lifecycle: v === 'active' ? undefined : v }),
    },
    {
      label: '按启用状态筛选',
      value: status,
      options: [
        { value: 'enabled', label: '已启用' },
        { value: 'all', label: '全部' },
        { value: 'disabled', label: '已停用' },
      ],
      onChange: (v: string) =>
        (v === 'all' || v === 'enabled' || v === 'disabled') &&
        onUpdateSearch({ status: v === 'enabled' ? undefined : v }),
    },
    ...(hasRoleData
      ? [
          {
            label: '按角色筛选',
            value: role,
            options: [
              { value: '', label: '全部角色' },
              ...AGENT_ROLES.map((item) => ({ value: item, label: item })),
            ],
            onChange: (v: string) =>
              (v === '' || AGENT_ROLES.includes(v as (typeof AGENT_ROLES)[number])) &&
              onUpdateSearch({ role: v === '' ? undefined : (v as (typeof AGENT_ROLES)[number]) }),
          },
        ]
      : []),
    {
      label: '按标签筛选',
      value: tag,
      options: [
        { value: '', label: '全部标签' },
        ...tagOptions.map((item) => ({ value: item, label: item })),
      ],
      onChange: (v: string) => onUpdateSearch({ tag: v === '' ? undefined : v }),
    },
  ];

  return (
    <PageToolbar>
      <SearchInput
        label="搜索专家"
        inputId="agents-search"
        placeholder="搜索专家…"
        value={query}
        onChange={(next) => onUpdateSearch({ q: next || undefined }, true)}
        className="w-56 min-w-0"
      />
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <FilterPopover activeCount={activeFilterCount}>
          {popoverFilters.map((f) => (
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
          onClick={() => onUpdateSearch({ favorite: favoriteOnly ? undefined : '1' })}
        >
          <Star data-icon="inline-start" className={favoriteOnly ? 'fill-current' : undefined} />
          收藏
        </Button>
        <FilterSelect
          value={sort}
          onValueChange={(next) => {
            if (next !== 'newest' && next !== 'name' && next !== 'recent') return;
            onUpdateSearch(
              next === 'recent'
                ? { sort: undefined, order: 'recent' }
                : { order: undefined, sort: next === 'newest' ? undefined : next },
            );
          }}
          options={[
            { value: 'newest', label: '最新创建' },
            { value: 'recent', label: '最近使用' },
            { value: 'name', label: '名称排序' },
          ]}
          label="专家排序"
          className="w-32"
        />
      </div>
    </PageToolbar>
  );
}

const AGENT_STATUS_MAP = {
  disabled: { label: '已停用' },
  archived: { label: '已归档' },
  deleted: { label: '已删除' },
} as const satisfies Record<string, StatusMapEntry>;

export function CreateAgentFanCards({
  disabled,
  onCreate,
}: {
  disabled: boolean;
  onCreate: (role: '通用助手' | '数字分身', trigger: HTMLElement) => void;
}) {
  return (
    <>
      <li className="min-w-0">
        <ButtonPrimitive
          disabled={disabled}
          onClick={(e) => onCreate('通用助手', e.currentTarget)}
          className="agent-create-fan h-full min-h-44 w-full disabled:pointer-events-none disabled:opacity-60"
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
          disabled={disabled}
          onClick={(e) => onCreate('数字分身', e.currentTarget)}
          className="agent-create-fan h-full min-h-44 w-full disabled:pointer-events-none disabled:opacity-60"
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
  );
}

export function AgentCardItem({
  agent,
  backTo,
  lifecycle,
  canUse,
  importing,
  favoritePending,
  rowMenu,
  onToggleFavorite,
  onTriggerMenu,
  onOpenBadge,
}: {
  agent: AgentSummary;
  backTo: string;
  lifecycle: 'active' | 'archived' | 'deleted';
  canUse: boolean;
  importing: boolean;
  favoritePending: boolean;
  rowMenu: MenuController<AgentSummary>;
  onToggleFavorite: (agent: AgentSummary) => void;
  onTriggerMenu: (el: HTMLElement) => void;
  onOpenBadge: (agentId: string, el: HTMLElement) => void;
}) {
  const agentRole = agent.role?.trim() || '通用助手';
  const isArchived = agent.archivedAt != null;
  const isDeleted = agent.deletedAt != null;
  const badgeStatus = isDeleted
    ? 'deleted'
    : isArchived
      ? 'archived'
      : !agent.enabled
        ? 'disabled'
        : null;
  const tags = agent.tags ?? [];
  const lastUsedAt = formatLastUsed(agent.lastUsedAt);
  const unavailableTitle = isDeleted
    ? '专家已删除，恢复后才能开始对话'
    : isArchived
      ? '专家已归档，恢复后才能开始对话'
      : agent.enabled
        ? '当前账户没有使用该专家的权限'
        : '专家已停用，启用后才能开始对话';

  return (
    <li className="min-w-0">
      <Card gap="sm" className="h-full min-h-44">
        <CardHeader className="flex flex-row items-start gap-3">
          <AgentAvatar agent={agent} />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <CardTitle>
              <h2 className="min-w-0">
                {isArchived || isDeleted ? (
                  <span className="block min-w-0 truncate text-base font-medium text-fg">
                    {agent.name}
                  </span>
                ) : (
                  <Link
                    to="/agents/$agentId"
                    params={{ agentId: agent.id }}
                    search={{ backTo }}
                    title={agent.name}
                    disabled={importing}
                    className="block min-w-0 truncate rounded-item text-base font-medium text-fg transition-colors hover:text-primary hover:underline hover:underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {agent.name}
                  </Link>
                )}
              </h2>
            </CardTitle>
            <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
              <span className="min-w-0 truncate" title={agentRole}>
                {agentRole}
              </span>
              {badgeStatus ? (
                <MappedStatusBadge
                  value={badgeStatus}
                  map={AGENT_STATUS_MAP}
                  className="shrink-0"
                />
              ) : null}
            </div>
            {tags.length > 0 ? (
              <div className="flex flex-wrap gap-1">
                {tags.slice(0, 3).map((item) => (
                  <span
                    key={item}
                    className="rounded-tag bg-chip px-1.5 py-0.5 text-2xs text-muted-foreground"
                  >
                    {item}
                  </span>
                ))}
                {tags.length > 3 ? (
                  <span
                    title={tags.slice(3).join('、')}
                    className="rounded-tag bg-chip px-1.5 py-0.5 text-2xs text-muted-foreground"
                  >
                    +{tags.length - 3}
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
          <CardAction className="flex items-center gap-1 self-start">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={agent.isFavorite ? `取消收藏 ${agent.name}` : `收藏 ${agent.name}`}
              aria-pressed={agent.isFavorite}
              disabled={favoritePending || isArchived || isDeleted}
              onClick={() => onToggleFavorite(agent)}
            >
              <Star className={agent.isFavorite ? 'fill-current' : undefined} />
            </Button>
            <DropdownMenuTrigger
              controller={rowMenu}
              payload={agent}
              render={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`操作 ${agent.name}`}
                  onFocus={(e) => onTriggerMenu(e.currentTarget)}
                  onPointerDown={(e) => onTriggerMenu(e.currentTarget)}
                  onClick={(e) => onTriggerMenu(e.currentTarget)}
                >
                  <EllipsisVertical />
                </Button>
              }
            />
          </CardAction>
        </CardHeader>
        <CardContent className="flex flex-1 flex-col justify-center gap-2">
          {agent.description.trim() ? (
            <CardDescription className="line-clamp-2 break-words">
              {agent.description}
            </CardDescription>
          ) : null}
          {agent.enabled && !canUse && lifecycle === 'active' ? (
            <p id={`agent-use-denied-${agent.id}`} className="text-xs text-muted-foreground">
              当前账户没有使用该专家的权限，无法开始对话。
            </p>
          ) : null}
          {lastUsedAt ? (
            <p className="text-xs text-muted-foreground">最近使用 {lastUsedAt}</p>
          ) : null}
        </CardContent>
        <CardContent className="flex items-center justify-between gap-2 [&>:last-child[data-variant=ghost]]:-mr-2.5">
          {lifecycle === 'active' && agent.enabled && canUse ? (
            <Link
              to="/chat"
              search={{ agent: agent.id }}
              disabled={importing}
              aria-label={`与 ${agent.name} 开始对话`}
              className={buttonVariants({ variant: 'secondary' })}
            >
              开始对话
            </Link>
          ) : (
            <Button
              variant="outline"
              disabled
              aria-label={`与 ${agent.name} 开始对话`}
              aria-describedby={
                lifecycle === 'active' && agent.enabled ? `agent-use-denied-${agent.id}` : undefined
              }
              title={unavailableTitle}
            >
              开始对话
            </Button>
          )}
          <Button
            variant="ghost"
            aria-label={`查看 ${agent.name} 工牌`}
            title="数字员工工牌"
            onClick={(e) => onOpenBadge(agent.id, e.currentTarget)}
          >
            <IdCard data-icon="inline-start" />
            工牌
          </Button>
        </CardContent>
      </Card>
    </li>
  );
}

export function AgentRowMenu({
  rowMenu,
  importing,
  canDeleteFor,
  restorePending,
  archivePending,
  onConfigure,
  onRestore,
  onArchive,
  onDelete,
}: {
  rowMenu: MenuController<AgentSummary>;
  importing: boolean;
  canDeleteFor: (agent: AgentSummary) => boolean;
  restorePending: boolean;
  archivePending: boolean;
  onConfigure: (agentId: string) => void;
  onRestore: (agentId: string) => void;
  onArchive: (agentId: string) => void;
  onDelete: (agent: AgentSummary) => void;
}) {
  return (
    <DropdownMenu controller={rowMenu}>
      <DropdownMenuContent align="end">
        {(state) => {
          const agent = state.payload as AgentSummary | undefined;
          if (!agent) return null;
          const canDelete = canDeleteFor(agent);
          const inactive = agent.archivedAt != null || agent.deletedAt != null;
          return (
            <DropdownMenuGroup>
              {!inactive ? (
                <DropdownMenuItem disabled={importing} onSelect={() => onConfigure(agent.id)}>
                  <SlidersHorizontal /> 配置
                </DropdownMenuItem>
              ) : null}
              {canDelete && inactive ? (
                <DropdownMenuItem
                  disabled={restorePending}
                  data-agent-confirm={`恢复专家「${agent.name}」`}
                  onSelect={() => onRestore(agent.id)}
                >
                  <ArchiveRestore /> 恢复
                </DropdownMenuItem>
              ) : null}
              {canDelete && !inactive ? (
                <DropdownMenuItem
                  disabled={archivePending}
                  data-agent-confirm={`归档专家「${agent.name}」`}
                  onSelect={() => onArchive(agent.id)}
                >
                  <Archive /> 归档
                </DropdownMenuItem>
              ) : null}
              {canDelete && agent.deletedAt == null ? (
                <DropdownMenuItem variant="destructive" onSelect={() => onDelete(agent)}>
                  <Trash2 /> 删除
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuGroup>
          );
        }}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
