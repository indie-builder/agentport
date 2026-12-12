import type { AgentSummary, ChannelDetail, ChannelMember } from '@agentport/shared';
import { Link } from '@tanstack/react-router';
import { Hash } from 'lucide-react';

import { AgentAvatar } from '../../components/agent/agent-avatar.js';
import { cn } from '../../lib/cn.js';
import { shortId } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { ROLE_LABEL } from './channel-settings.js';

const NAV_ITEM =
  'flex h-8 min-w-0 items-center gap-2 rounded-item px-2.5 text-sm transition-colors duration-150 ease-out-soft';

export const memberLabel = (m: ChannelMember) => m.name ?? shortId(m.businessId);
export const memberInitials = (m: ChannelMember) =>
  (m.name ? m.name.slice(0, 1) : shortId(m.businessId).slice(0, 2)).toUpperCase();

export const bindingStatus = (status: 'active' | 'disconnected', active: boolean, waiting: boolean) =>
  status === 'disconnected'
    ? { label: '已断开', dot: 'bg-subtle' }
    : waiting
      ? { label: '等待审批', dot: 'bg-warning' }
      : active
        ? { label: '运行中', dot: 'bg-fg' }
        : { label: '空闲', dot: 'bg-subtle' };

export type BoundAgentRow = {
  b: ChannelDetail['agentBindings'][number];
  a: AgentSummary | undefined;
  name: string;
  st: { label: string; dot: string };
};

export const AvatarDot = (p: { text: string; title?: string; cls?: string }) => (
  <span
    title={p.title}
    className={cn(
      'flex shrink-0 items-center justify-center rounded-full bg-sunken text-2xs font-medium text-muted-foreground',
      p.cls ?? 'size-6',
    )}
  >
    {p.text}
  </span>
);

export function ChannelHeaderMeta(p: { channel: ChannelDetail; boundRows: readonly BoundAgentRow[] }) {
  const { channel: ch, boundRows } = p;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 xl:hidden">
      <span className="text-xs text-muted-foreground">
        {ch.members.length} 成员 · {ch.agentBindings.length} 智能体
      </span>
      <div className="flex -space-x-1">
        {ch.members.slice(0, 5).map((m) => (
          <AvatarDot
            key={m.businessId}
            text={memberInitials(m)}
            title={`${memberLabel(m)} · ${ROLE_LABEL[m.role]}`}
            cls="size-6 border border-line"
          />
        ))}
        {ch.members.length > 5 && <span className="ml-2 text-xs text-muted-foreground">+{ch.members.length - 5}</span>}
      </div>
      {boundRows.length === 0 ? (
        <span className="text-xs text-muted-foreground">尚未绑定智能体</span>
      ) : (
        boundRows.map(({ b, a, name, st }) => (
          <span
            key={b.agentId}
            className="flex min-w-0 items-center gap-1.5 rounded-pill bg-sunken px-2 py-1 text-xs text-muted-foreground"
          >
            <AgentAvatar agent={a ?? { name, description: '' }} className="size-4" />
            <span className="max-w-28 truncate text-fg">{name}</span>
            <span className={cn('size-1.5 rounded-full', st.dot)} aria-hidden="true" /> {st.label}
          </span>
        ))
      )}
      <span className="text-xs text-muted-foreground">频道内不会写入专家记忆。</span>
    </div>
  );
}

export function ChannelMetaSidebar(p: { channel: ChannelDetail; boundRows: readonly BoundAgentRow[] }) {
  const { channel: ch, boundRows } = p;
  return (
    <aside className="hidden w-72 shrink-0 flex-col gap-5 overflow-y-auto border-l border-line px-4 py-4 xl:flex">
      <section className="flex flex-col gap-2">
        <h2 className="text-base font-medium text-fg">
          成员 <span className="font-normal text-muted-foreground">{ch.members.length}</span>
        </h2>
        <ul className="flex flex-col gap-1.5">
          {ch.members.map((m) => (
            <li key={m.businessId} className="flex min-w-0 items-center gap-2 text-sm">
              <AvatarDot text={memberInitials(m)} />
              <span className="min-w-0 truncate text-fg">{memberLabel(m)}</span>
              <span className="ml-auto shrink-0 text-xs text-muted-foreground">{ROLE_LABEL[m.role]}</span>
            </li>
          ))}
        </ul>
      </section>
      <section className="flex flex-col gap-2 border-t border-line pt-4">
        <h2 className="text-base font-medium text-fg">
          智能体 <span className="font-normal text-muted-foreground">{ch.agentBindings.length}</span>
        </h2>
        <ul className="flex flex-col gap-1.5">
          {boundRows.map(({ b, name, st }) => (
            <li key={b.agentId} className="flex min-w-0 items-center gap-2 text-sm">
              <span className="min-w-0 truncate text-fg">{name}</span>
              <span className="ml-auto flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                <span className={cn('size-1.5 rounded-full', st.dot)} aria-hidden="true" /> {st.label}
              </span>
            </li>
          ))}
        </ul>
        <p className="text-xs text-muted-foreground">频道内不会写入专家记忆。</p>
      </section>
    </aside>
  );
}

export function ChannelSidebar({ channelId }: { channelId: string }) {
  const chs = Q.useChannels();
  Q.useDrainPages(chs);
  return (
    <aside className="hidden w-56 shrink-0 flex-col border-r border-line lg:flex">
      <div className="flex h-14 shrink-0 items-center justify-between px-4.5">
        <span className="text-sm font-medium text-fg">频道</span>
        <Link to="/channels" className="text-xs text-muted-foreground underline-offset-2 hover:text-fg hover:underline">
          全部
        </Link>
      </div>
      <nav aria-label="频道列表" className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        <ul className="flex flex-col gap-0.5">
          {(chs.data ?? []).map((c) => (
            <li key={c.id}>
              <Link
                to="/channels/$channelId"
                params={{ channelId: c.id }}
                aria-current={c.id === channelId ? 'page' : undefined}
                className={cn(
                  NAV_ITEM,
                  c.id === channelId
                    ? 'bg-selected text-selected-foreground'
                    : 'text-muted-foreground hover:bg-hover hover:text-fg',
                )}
              >
                <Hash aria-hidden="true" className="size-3.5 shrink-0" />
                <span className="min-w-0 truncate">{c.name}</span>
                {c.unreadCount > 0 && c.id !== channelId && (
                  <span className="ml-auto shrink-0 text-xs text-muted-foreground">{c.unreadCount}</span>
                )}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
    </aside>
  );
}
