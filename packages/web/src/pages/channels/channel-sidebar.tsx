import type { ChannelDetail, ChannelMember, ChannelRole } from '@agentport/shared';
import { Link } from '@tanstack/react-router';
import { ArrowLeft, Hash } from 'lucide-react';
import { AgentAvatar, type AgentDisplay } from '../../components/agent/agent-avatar.js';
import {
  ListStateBoundary,
  MappedStatusBadge,
  type StatusMapEntry,
} from '../../components/list-scaffold.js';
import { Badge } from '../../components/ui/badge.js';
import { cn } from '../../lib/cn.js';
import { shortId } from '../../lib/format.js';
import { useChannels, useDrainPages } from '../../lib/queries.js';
import { ChannelSettingsButton, ROLE_LABEL } from './channel-settings.js';
import { memberInitial, memberLabel } from './channel-timeline.js';

export type BindingRuntimeStatus = 'disconnected' | 'waiting' | 'running' | 'idle';

const CHANNEL_BINDING_STATUS_MAP: Record<BindingRuntimeStatus, StatusMapEntry> = {
  disconnected: { label: '已断开', tone: 'outline' },
  waiting: { label: '等待审批', tone: 'warn' },
  running: { label: '运行中', tone: 'brand' },
  idle: { label: '空闲', tone: 'default' },
};

function resolveBindingStatus(
  status: 'active' | 'disconnected',
  active: boolean,
  waiting: boolean,
): BindingRuntimeStatus {
  if (status === 'disconnected') return 'disconnected';
  if (waiting) return 'waiting';
  if (active) return 'running';
  return 'idle';
}

export function ChannelHeader({
  channel,
  channelRole,
  businessId,
  agents,
  agentById,
  activeAgentIds,
  waitingAgentIds,
}: {
  channel: ChannelDetail;
  channelRole: ChannelRole | null;
  businessId: string | null;
  agents: (AgentDisplay & { id: string; isDefault: boolean; enabled: boolean })[];
  agentById: ReadonlyMap<string, AgentDisplay>;
  activeAgentIds: ReadonlySet<string>;
  waitingAgentIds: ReadonlySet<string>;
}) {
  const visibleMembers = channel.members.slice(0, 5);
  const hiddenMembers = channel.members.length - visibleMembers.length;
  return (
    <header className="flex min-h-14 shrink-0 flex-wrap items-center gap-x-3 gap-y-2 px-6 py-2">
      <Link
        to="/channels"
        aria-label="返回频道列表"
        title="返回频道列表"
        className="inline-flex size-7 shrink-0 items-center justify-center rounded-icon text-muted-foreground transition-colors duration-150 ease-out-soft hover:bg-hover hover:text-fg lg:hidden"
      >
        <ArrowLeft aria-hidden="true" />
      </Link>
      <h1
        title={channel.name}
        className="min-w-0 max-w-[14em] truncate text-lg font-medium tracking-heading text-fg"
      >
        {channel.name}
      </h1>
      {channelRole ? <Badge variant="outline">{ROLE_LABEL[channelRole]}</Badge> : null}
      {channel.archivedAt ? <Badge>已关闭</Badge> : null}
      <span className="text-xs text-muted-foreground xl:hidden">
        {channel.members.length} 成员 · {channel.agentBindings.length} 智能体
      </span>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 xl:hidden">
        <div className="flex items-center">
          <span className="sr-only">{channel.members.length} 位成员</span>
          <div className="flex -space-x-1">
            {visibleMembers.map((item) => (
              <span
                key={item.businessId}
                title={`${memberLabel(item)} · ${ROLE_LABEL[item.role]}`}
                className="flex size-6 items-center justify-center rounded-full border border-line bg-sunken text-2xs font-medium text-muted-foreground"
              >
                {memberInitial(item)}
              </span>
            ))}
          </div>
          {hiddenMembers > 0 ? (
            <span className="ml-1 text-xs text-muted-foreground">+{hiddenMembers}</span>
          ) : null}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {channel.agentBindings.map((binding) => {
            const agent = agentById.get(binding.agentId);
            return (
              <span
                key={binding.agentId}
                className="flex min-w-0 items-center gap-1.5 rounded-pill bg-sunken px-2 py-1 text-xs text-muted-foreground"
              >
                <AgentAvatar
                  agent={agent ?? { name: shortId(binding.agentId), description: '' }}
                  className="size-4"
                />
                <span className="max-w-28 truncate text-fg">
                  {agent?.name ?? shortId(binding.agentId)}
                </span>
                <MappedStatusBadge
                  value={resolveBindingStatus(
                    binding.status,
                    activeAgentIds.has(binding.agentId),
                    waitingAgentIds.has(binding.agentId),
                  )}
                  map={CHANNEL_BINDING_STATUS_MAP}
                />
              </span>
            );
          })}
          {channel.agentBindings.length === 0 ? (
            <span className="text-xs text-muted-foreground">尚未绑定智能体</span>
          ) : null}
        </div>
        <span className="text-xs text-muted-foreground">频道内不会写入专家记忆。</span>
      </div>
      <div className="ml-auto flex shrink-0 items-center">
        <ChannelSettingsButton
          channel={channel}
          businessId={businessId}
          role={channelRole}
          agents={agents.filter((agent) => !agent.isDefault)}
        />
      </div>
      {channel.description ? (
        <p
          title={channel.description}
          className="w-full min-w-0 truncate text-sm text-muted-foreground"
        >
          {channel.description}
        </p>
      ) : null}
    </header>
  );
}

export function ChannelSidebar({ channelId }: { channelId: string }) {
  const channels = useChannels();
  useDrainPages(channels);
  const list = channels.data ?? [];
  return (
    <aside className="hidden w-56 shrink-0 flex-col border-r border-line lg:flex">
      <div className="flex h-14 shrink-0 items-center justify-between px-4.5">
        <span className="text-sm font-medium text-fg">频道</span>
        <Link
          to="/channels"
          className="text-xs text-muted-foreground underline-offset-2 hover:text-fg hover:underline"
        >
          全部
        </Link>
      </div>
      <nav aria-label="频道列表" className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        <ListStateBoundary
          isLoading={channels.isPending}
          error={channels.isError && list.length === 0 ? channels.error : undefined}
          onRetry={() => void channels.refetch()}
          loadingRows={4}
          isEmpty={list.length === 0}
          empty={{ scale: 'panel', title: '暂无频道' }}
        >
          <ul className="flex flex-col gap-0.5">
            {list.map((channel) => (
              <li key={channel.id}>
                <Link
                  to="/channels/$channelId"
                  params={{ channelId: channel.id }}
                  aria-current={channel.id === channelId ? 'page' : undefined}
                  className={cn(
                    'flex h-8 min-w-0 items-center gap-2 rounded-item px-2.5 text-sm transition-colors duration-150 ease-out-soft',
                    channel.id === channelId
                      ? 'bg-selected text-selected-foreground'
                      : 'text-muted-foreground hover:bg-hover hover:text-fg',
                  )}
                >
                  <Hash aria-hidden="true" className="size-3.5 shrink-0" />
                  <span className="min-w-0 truncate">{channel.name}</span>
                  {channel.unreadCount > 0 && channel.id !== channelId ? (
                    <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                      {channel.unreadCount}
                    </span>
                  ) : null}
                </Link>
              </li>
            ))}
          </ul>
        </ListStateBoundary>
      </nav>
    </aside>
  );
}

export function ChannelSidebarDetail({
  channel,
  agents,
  activeAgentIds,
  waitingAgentIds,
}: {
  channel: ChannelDetail;
  agents: { id: string; name: string }[];
  activeAgentIds: ReadonlySet<string>;
  waitingAgentIds: ReadonlySet<string>;
}) {
  const agentName = new Map(agents.map((agent) => [agent.id, agent.name]));
  return (
    <aside className="hidden w-72 shrink-0 flex-col gap-5 overflow-y-auto border-l border-line px-4 py-4 xl:flex">
      <section className="flex flex-col gap-2">
        <h2 className="text-base font-medium text-fg">
          成员 <span className="font-normal text-muted-foreground">{channel.members.length}</span>
        </h2>
        <ul className="flex flex-col gap-1.5">
          {channel.members.map((item: ChannelMember) => (
            <li key={item.businessId} className="flex min-w-0 items-center gap-2 text-sm">
              <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-sunken text-2xs font-medium text-muted-foreground">
                {memberInitial(item)}
              </span>
              <span className="min-w-0 truncate text-fg">{memberLabel(item)}</span>
              <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                {ROLE_LABEL[item.role]}
              </span>
            </li>
          ))}
        </ul>
      </section>

      <section className="flex flex-col gap-2 border-t border-line pt-4">
        <h2 className="text-base font-medium text-fg">
          智能体{' '}
          <span className="font-normal text-muted-foreground">{channel.agentBindings.length}</span>
        </h2>
        <ul className="flex flex-col gap-1.5">
          {channel.agentBindings.map((binding) => (
            <li key={binding.agentId} className="flex min-w-0 items-center gap-2 text-sm">
              <span className="min-w-0 flex-1 truncate text-fg">
                {agentName.get(binding.agentId) ?? shortId(binding.agentId)}
              </span>
              <MappedStatusBadge
                value={resolveBindingStatus(
                  binding.status,
                  activeAgentIds.has(binding.agentId),
                  waitingAgentIds.has(binding.agentId),
                )}
                map={CHANNEL_BINDING_STATUS_MAP}
              />
            </li>
          ))}
        </ul>
        <p className="text-xs text-muted-foreground">频道内不会写入专家记忆。</p>
      </section>
    </aside>
  );
}
