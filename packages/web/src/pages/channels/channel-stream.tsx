import {
  attachmentMimeForFilename,
  CHANNEL_MAX_WAKE_AGENTS,
  type ChannelDetail,
  type ChannelMember,
  type ChannelMessage,
  type ChannelRole,
} from '@agentport/shared';
import { type RefObject, useMemo, useRef, useState } from 'react';
import { AgentAvatar, type AgentDisplay } from '../../components/agent/agent-avatar.js';
import { Composer } from '../../components/chat/chat-thread/composer.js';
import { ActionConfirm, useActionConfirm } from '../../components/list-scaffold.js';
import { MentionList, useMentionList } from '../../components/ui/mention-list.js';
import { api } from '../../lib/api.js';
import { readFileBase64 } from '../../lib/browser-files.js';
import { applyMention, mentionQueryAt, pruneMentions } from '../../lib/channel-state.js';
import type { ChatItem } from '../../lib/chat-state.js';
import { useChatStore } from '../../lib/chat-store.js';
import { shortId } from '../../lib/format.js';
import { usePostChannelMessage } from '../../lib/queries.js';
import { toastError } from '../../lib/toast.js';
import type { ChannelRunStream } from '../../lib/use-channel-stream.js';
import { NotifyAllBar } from './channel-runs.js';

export interface TimelineEntry {
  headerAgentId?: string;
  control?: { runId: string; active: boolean };
  detailRunId?: string;
}

export interface ActiveChannelAgent {
  agentId: string;
  name: string;
  autoWakeOnAll: boolean;
}

export const memberLabel = (m: ChannelMember) => m.name ?? shortId(m.businessId);
export const memberInitial = (m: ChannelMember) =>
  m.name ? m.name.slice(0, 1).toUpperCase() : shortId(m.businessId).slice(0, 2).toUpperCase();

export function buildChannelTimeline(
  channelId: string,
  businessId: string | null,
  messages: readonly ChannelMessage[],
  streams: Readonly<Record<string, ChannelRunStream>>,
): { items: ChatItem[]; meta: Map<ChatItem, TimelineEntry> } {
  const items: ChatItem[] = [];
  const meta = new Map<ChatItem, TimelineEntry>();
  const persistedRuns = new Set<string>();

  for (const m of messages) {
    if (m.kind === 'human') {
      items.push({
        kind: 'user',
        id: m.id,
        text: m.body,
        ...(m.authorBusinessId === null ? {} : { authorBusinessId: m.authorBusinessId }),
        self: m.authorBusinessId === businessId,
        ...(m.attachments.length === 0
          ? {}
          : {
              attachments: m.attachments.map(({ id, filename, mimeType, size }) => ({
                ...(id ? { id } : {}),
                filename,
                mimeType,
                size,
                ...(id
                  ? { downloadUrl: api.channelAttachmentDownloadUrl(channelId, m.id, id) }
                  : {}),
              })),
            }),
      });
    } else if (m.kind === 'agent') {
      if (m.runId !== null) persistedRuns.add(m.runId);
      const item: ChatItem = {
        kind: 'text',
        id: m.id,
        text: m.body,
        ...(m.runId === null ? {} : { runId: m.runId }),
      };
      items.push(item);
      if (m.agentId !== null || m.runId !== null) {
        meta.set(item, {
          ...(m.agentId === null ? {} : { headerAgentId: m.agentId }),
          ...(m.runId === null ? {} : { detailRunId: m.runId }),
        });
      }
    } else {
      const notice: ChatItem = { kind: 'notice', id: m.id, text: m.body, tone: 'muted' };
      items.push(notice);
      if (m.runId !== null) {
        meta.set(notice, {
          detailRunId: m.runId,
          ...(m.agentId === null ? {} : { headerAgentId: m.agentId }),
        });
      }
    }
  }

  for (const s of Object.values(streams)) {
    if (persistedRuns.has(s.runId)) continue;
    const anchor: ChatItem =
      s.items.length === 0
        ? {
            kind: 'notice',
            id: `${s.runId}:anchor`,
            tone: 'muted',
            text: s.status === 'running' ? '等待回复…' : '运行已结束',
          }
        : { kind: 'text', id: `${s.runId}:anchor`, text: '', runId: s.runId };
    items.push(anchor);
    meta.set(anchor, {
      headerAgentId: s.agentId,
      control: { runId: s.runId, active: s.status === 'running' },
      detailRunId: s.runId,
    });
    for (const [index, part] of s.items.entries())
      items.push({ ...part, id: `${s.runId}:${index}` } as ChatItem);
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

export function ChannelComposerSection({
  channel,
  businessId,
  channelRole,
  canPost,
  historyReady,
  activeBindings,
  activeAgentIds,
  textareaRef,
}: {
  channel: ChannelDetail;
  businessId: string | null;
  channelRole: ChannelRole | null;
  canPost: boolean;
  historyReady: boolean;
  activeBindings: readonly ActiveChannelAgent[];
  activeAgentIds: ReadonlySet<string>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const postMessage = usePostChannelMessage(channel.id);
  const inputRef = useRef('');
  const pendingSend = useRef<{
    clientMessageId: string;
    body: string;
    mentionIds: string[];
    notifyAll: boolean;
    attachmentKey: string;
  } | null>(null);
  const [input, setInput] = useState('');
  const [caret, setCaret] = useState(0);
  const [mentions, setMentions] = useState<{ agentId: string; name: string }[]>([]);
  const [notifyAll, setNotifyAll] = useState(false);
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);

  const autoWakeAgents = useMemo(
    () => activeBindings.filter((b) => b.autoWakeOnAll),
    [activeBindings],
  );
  const wakeLimitExceeded = autoWakeAgents.length > CHANNEL_MAX_WAKE_AGENTS;
  const notifyTargets = useMemo(() => {
    const names = new Map<string, string>();
    for (const agent of autoWakeAgents) names.set(agent.agentId, agent.name);
    for (const target of mentions) names.set(target.agentId, target.name);
    return [...names.values()];
  }, [autoWakeAgents, mentions]);
  const notifyLimitExceeded = notifyAll && notifyTargets.length > CHANNEL_MAX_WAKE_AGENTS;
  const effectiveNotifyAll = notifyAll && autoWakeAgents.length > 0 && !wakeLimitExceeded;

  const sendMessage = async (mentionAll: boolean) => {
    const body = input.trim();
    const files = useChatStore.getState().pendingAttachments;
    const mentionIds = pruneMentions(input, mentions);
    const attachmentKey = files.map((f) => `${f.name}:${f.size}`).join('|');
    const pending = pendingSend.current;
    const clientMessageId =
      pending?.body === body &&
      pending.notifyAll === mentionAll &&
      pending.attachmentKey === attachmentKey &&
      pending.mentionIds.length === mentionIds.length &&
      pending.mentionIds.every((id, i) => id === mentionIds[i])
        ? pending.clientMessageId
        : crypto.randomUUID();
    const sentMentions = mentions;
    pendingSend.current = {
      clientMessageId,
      body,
      mentionIds,
      notifyAll: mentionAll,
      attachmentKey,
    };
    const optimistic: ChannelMessage = {
      id: `local-${clientMessageId}`,
      channelId: channel.id,
      seq: Number.MAX_SAFE_INTEGER,
      kind: 'human',
      authorBusinessId: businessId,
      agentId: null,
      runId: null,
      body,
      clientMessageId,
      sourceMessageId: null,
      createdAt: new Date().toISOString(),
      attachments: files.flatMap((file) => {
        const mimeType = attachmentMimeForFilename(file.name);
        return mimeType
          ? [{ id: '', sha256: '', filename: file.name, mimeType, size: file.size }]
          : [];
      }),
    };
    setInput('');
    inputRef.current = '';
    setMentions([]);
    setMention(null);
    setNotifyAll(false);
    try {
      await postMessage.mutateAsync({
        optimistic,
        createInput: async () => {
          const payload = await Promise.all(
            files.map(async (f) => ({ filename: f.name, dataBase64: await readFileBase64(f) })),
          );
          return {
            ...(body === '' ? {} : { body }),
            clientMessageId,
            ...(payload.length === 0 ? {} : { attachments: payload }),
            ...(mentionIds.length === 0 ? {} : { mentions: mentionIds }),
            ...(mentionAll ? { mentionAll: true } : {}),
          };
        },
      });
      if (pendingSend.current?.clientMessageId === clientMessageId) pendingSend.current = null;
      if (files.length > 0 && useChatStore.getState().pendingAttachments === files)
        useChatStore.getState().setPendingAttachments([]);
    } catch (error) {
      if (inputRef.current === '') {
        setInput(body);
        inputRef.current = body;
        setMentions(sentMentions);
        setNotifyAll(mentionAll);
      }
      toastError(error);
    }
  };

  const confirmNotifyAll = useActionConfirm<true>(async () => sendMessage(true));
  const send = async () => {
    if (!canPost || (!input.trim() && useChatStore.getState().pendingAttachments.length === 0))
      return;
    if (!effectiveNotifyAll) return sendMessage(false);
    if (notifyLimitExceeded)
      return void toastError(
        new Error(`一次最多唤醒 ${CHANNEL_MAX_WAKE_AGENTS} 个智能体，请减少 @ 或关闭通知全部。`),
      );
    confirmNotifyAll.ask(true);
  };

  const mentionOptions = useMemo(() => {
    if (mention === null) return [];
    const q = mention.query.toLowerCase();
    return activeBindings.filter((agent) => agent.name.toLowerCase().includes(q));
  }, [activeBindings, mention]);

  const mentionMenu = useMentionList(
    {
      open: mention !== null && mentionOptions.length > 0,
      options: mentionOptions,
      onSelect: (agentId) => {
        const target = mentionOptions.find((o) => o.agentId === agentId);
        if (!target) return;
        const result = applyMention(input, caret, target.name);
        inputRef.current = result.text;
        setInput(result.text);
        setCaret(result.caret);
        setMentions((prev) =>
          prev.some((i) => i.agentId === target.agentId)
            ? prev
            : [...prev, { agentId: target.agentId, name: target.name }],
        );
        setMention(null);
        requestAnimationFrame(() => {
          textareaRef.current?.focus();
          textareaRef.current?.setSelectionRange(result.caret, result.caret);
        });
      },
      onClose: () => setMention(null),
    },
    textareaRef,
  );

  return (
    <>
      {mention !== null && mentionOptions.length > 0 ? (
        <MentionList
          handle={mentionMenu}
          options={mentionOptions}
          activeAgentIds={activeAgentIds}
        />
      ) : null}
      {channel.archivedAt ? (
        <p className="mx-auto w-full max-w-220 px-6 pb-2 text-sm text-muted-foreground">
          频道已关闭，历史消息仍可查看。
        </p>
      ) : null}
      {canPost && autoWakeAgents.length > 0 ? (
        <NotifyAllBar
          autoWakeCount={autoWakeAgents.length}
          notifyAll={effectiveNotifyAll}
          wakeLimitExceeded={wakeLimitExceeded}
          notifyLimitExceeded={notifyLimitExceeded}
          notifyTargetCount={notifyTargets.length}
          onToggle={() => setNotifyAll((value) => !value)}
        />
      ) : null}
      <Composer
        agent={null}
        send={send}
        textareaRef={textareaRef}
        welcome={false}
        historyReady={historyReady}
        enabled={canPost}
        locked={false}
        canAttach={canPost && channel.archivedAt === null}
        canSend={canPost}
        sendDenied={
          channel.archivedAt !== null
            ? '频道已关闭，不能再发送消息。'
            : channelRole === 'viewer'
              ? '你在该频道是只读成员，不能发送消息。'
              : '当前账户没有发送消息的权限。'
        }
        value={input}
        onValueChange={(next, position) => {
          const at = position ?? next.length;
          inputRef.current = next;
          setInput(next);
          setCaret(at);
          setMention(mentionQueryAt(next, at));
          const kept = pruneMentions(next, mentions);
          if (kept.length !== mentions.length)
            setMentions((prev) => prev.filter((item) => kept.includes(item.agentId)));
        }}
        onKeyDown={(event) => mentionMenu.api.keydown(event.nativeEvent)}
        placeholder={canPost ? '输入消息，@ 智能体…' : '频道只读'}
      />
      <ActionConfirm
        state={confirmNotifyAll}
        title="发送通知全部？"
        description={`将唤醒 ${notifyTargets.length} 个智能体：${notifyTargets.join('、')}。`}
        confirmLabel="发送"
        tone="default"
      />
    </>
  );
}
