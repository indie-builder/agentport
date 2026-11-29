import type { ChannelMember, ChannelMessage } from '@agentport/shared';
import { AgentAvatar, type AgentDisplay } from '../../components/agent/agent-avatar.js';
import { api } from '../../lib/api.js';
import type { ChatItem } from '../../lib/chat-state.js';
import { shortId } from '../../lib/format.js';
import type { ChannelRunStream } from '../../lib/use-channel-stream.js';

export interface TimelineEntry {
  headerAgentId?: string;
  control?: { runId: string; active: boolean };
  detailRunId?: string;
}

export function memberLabel(member: ChannelMember): string {
  return member.name ?? shortId(member.businessId);
}

export function memberInitial(member: ChannelMember): string {
  return member.name
    ? member.name.slice(0, 1).toUpperCase()
    : shortId(member.businessId).slice(0, 2).toUpperCase();
}

export function buildChannelTimeline(
  channelId: string,
  businessId: string | null,
  messages: readonly ChannelMessage[],
  streams: Readonly<Record<string, ChannelRunStream>>,
): { items: ChatItem[]; meta: Map<ChatItem, TimelineEntry> } {
  const items: ChatItem[] = [];
  const meta = new Map<ChatItem, TimelineEntry>();
  const persistedRuns = new Set<string>();

  for (const message of messages) {
    if (message.kind === 'human') {
      items.push({
        kind: 'user',
        id: message.id,
        text: message.body,
        ...(message.authorBusinessId === null
          ? {}
          : { authorBusinessId: message.authorBusinessId }),
        self: message.authorBusinessId === businessId,
        ...(message.attachments.length === 0
          ? {}
          : {
              attachments: message.attachments.map(({ id, filename, mimeType, size }) => ({
                ...(id ? { id } : {}),
                filename,
                mimeType,
                size,
                ...(id
                  ? { downloadUrl: api.channelAttachmentDownloadUrl(channelId, message.id, id) }
                  : {}),
              })),
            }),
      });
      continue;
    }
    if (message.kind === 'agent') {
      if (message.runId !== null) persistedRuns.add(message.runId);
      const item: ChatItem = {
        kind: 'text',
        id: message.id,
        text: message.body,
        ...(message.runId === null ? {} : { runId: message.runId }),
      };
      items.push(item);
      const entry: TimelineEntry = {};
      if (message.agentId !== null) entry.headerAgentId = message.agentId;
      if (message.runId !== null) entry.detailRunId = message.runId;
      if (entry.headerAgentId !== undefined || entry.detailRunId !== undefined) {
        meta.set(item, entry);
      }
      continue;
    }
    const notice: ChatItem = {
      kind: 'notice',
      id: message.id,
      text: message.body,
      tone: 'muted',
    };
    items.push(notice);
    if (message.runId !== null) {
      meta.set(notice, {
        detailRunId: message.runId,
        ...(message.agentId === null ? {} : { headerAgentId: message.agentId }),
      });
    }
  }

  for (const item of Object.values(streams)) {
    if (persistedRuns.has(item.runId)) continue;
    const anchor: ChatItem =
      item.items.length === 0
        ? {
            kind: 'notice',
            id: `${item.runId}:anchor`,
            tone: 'muted',
            text: item.status === 'running' ? '等待回复…' : '运行已结束',
          }
        : { kind: 'text', id: `${item.runId}:anchor`, text: '', runId: item.runId };
    items.push(anchor);
    meta.set(anchor, {
      headerAgentId: item.agentId,
      control: { runId: item.runId, active: item.status === 'running' },
      detailRunId: item.runId,
    });
    item.items.forEach((part, index) => {
      items.push({ ...part, id: `${item.runId}:${index}` } as ChatItem);
    });
  }

  return { items, meta };
}

export function ChannelAgentHeader({
  agent,
  agentId,
}: {
  agent: AgentDisplay | undefined;
  agentId: string;
}) {
  return (
    <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
      <AgentAvatar
        agent={agent ?? { name: shortId(agentId), description: '' }}
        className="size-5"
      />
      <span className="min-w-0 truncate font-medium text-fg">
        {agent?.name ?? shortId(agentId)}
      </span>
    </div>
  );
}

export function ChannelMemberHeader({
  member,
  authorBusinessId,
}: {
  member: ChannelMember | undefined;
  authorBusinessId: string | undefined;
}) {
  const removed = member === undefined && authorBusinessId !== undefined;
  const label = member !== undefined ? memberLabel(member) : removed ? '已移除的成员' : '成员';
  const initial = member !== undefined ? memberInitial(member) : removed ? '—' : '成员';
  return (
    <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
      {member?.image ? (
        <img src={member.image} alt="" className="size-5 shrink-0 rounded-full object-cover" />
      ) : (
        <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-sunken text-2xs font-medium text-muted-foreground">
          {initial}
        </span>
      )}
      <span className="min-w-0 truncate font-medium text-fg">{label}</span>
    </div>
  );
}
