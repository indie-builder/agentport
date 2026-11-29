import type { AgentSummary } from '@agentport/shared';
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
} from 'lucide-react';
import digitalTwinPortrait from '../../assets/agents/digital-twin.png';
import { AgentAvatar, createShowcaseAvatars } from '../../components/agent/agent-avatar.js';
import { MappedStatusBadge, type StatusMapEntry } from '../../components/list-scaffold.js';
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
import { formatLastUsed } from '../../lib/format.js';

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
          onClick={(event) => onCreate('通用助手', event.currentTarget)}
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
          onClick={(event) => onCreate('数字分身', event.currentTarget)}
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
  const visibleTags = tags.slice(0, 3);
  const overflowTags = tags.slice(3);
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
            {visibleTags.length > 0 ? (
              <div className="flex flex-wrap gap-1">
                {visibleTags.map((item) => (
                  <span
                    key={item}
                    className="rounded-tag bg-chip px-1.5 py-0.5 text-2xs text-muted-foreground"
                  >
                    {item}
                  </span>
                ))}
                {overflowTags.length > 0 ? (
                  <span
                    title={overflowTags.join('、')}
                    className="rounded-tag bg-chip px-1.5 py-0.5 text-2xs text-muted-foreground"
                  >
                    +{overflowTags.length}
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
                  onFocus={(event) => onTriggerMenu(event.currentTarget)}
                  onPointerDown={(event) => onTriggerMenu(event.currentTarget)}
                  onClick={(event) => onTriggerMenu(event.currentTarget)}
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
            onClick={(event) => onOpenBadge(agent.id, event.currentTarget)}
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
          const isArchived = agent.archivedAt != null;
          const isDeleted = agent.deletedAt != null;
          return (
            <DropdownMenuGroup>
              {!isArchived && !isDeleted ? (
                <DropdownMenuItem disabled={importing} onSelect={() => onConfigure(agent.id)}>
                  <SlidersHorizontal /> 配置
                </DropdownMenuItem>
              ) : null}
              {canDelete && (isArchived || isDeleted) ? (
                <DropdownMenuItem
                  disabled={restorePending}
                  data-agent-confirm={`恢复专家「${agent.name}」`}
                  onSelect={() => onRestore(agent.id)}
                >
                  <ArchiveRestore /> 恢复
                </DropdownMenuItem>
              ) : null}
              {canDelete && !isArchived && !isDeleted ? (
                <DropdownMenuItem
                  disabled={archivePending}
                  data-agent-confirm={`归档专家「${agent.name}」`}
                  onSelect={() => onArchive(agent.id)}
                >
                  <Archive /> 归档
                </DropdownMenuItem>
              ) : null}
              {canDelete && !isDeleted ? (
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
