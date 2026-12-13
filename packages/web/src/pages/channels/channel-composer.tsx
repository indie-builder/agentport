import { attachmentMimeForFilename, CHANNEL_MAX_WAKE_AGENTS, type ChannelMessage } from '@agentport/shared';
import { Megaphone } from 'lucide-react';
import { type KeyboardEvent as ReactKeyboardEvent, useCallback, useEffect, useRef, useState } from 'react';

import { Composer } from '../../components/chat/chat-thread/composer.js';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { Button } from '../../components/ui/button.js';
import { MentionList, useMentionList } from '../../components/ui/mention-list.js';
import { readFileBase64 } from '../../lib/browser-files.js';
import * as CS from '../../lib/channel-state.js';
import { useChatStore } from '../../lib/chat-store.js';
import { cn } from '../../lib/cn.js';
import * as Q from '../../lib/queries.js';
import { toastError } from '../../lib/toast.js';

type MentionTarget = { agentId: string; name: string };
type BoundAgent = { agentId: string; name: string; autoWakeOnAll: boolean };

const makeOptimistic = (
  cid: string,
  bizId: string | null,
  id: string,
  body: string,
  files: File[],
): ChannelMessage => ({
  id: `local-${id}`,
  channelId: cid,
  seq: Number.MAX_SAFE_INTEGER,
  kind: 'human',
  authorBusinessId: bizId,
  agentId: null,
  runId: null,
  body,
  clientMessageId: id,
  sourceMessageId: null,
  createdAt: new Date().toISOString(),
  attachments: files.flatMap((f) => {
    const mimeType = attachmentMimeForFilename(f.name);
    return mimeType ? [{ id: '', sha256: '', filename: f.name, mimeType, size: f.size }] : [];
  }),
});

export function ChannelComposer(p: {
  channelId: string;
  bizId: string | null;
  canPost: boolean;
  archived: boolean;
  historyReady: boolean;
  sendDenied: string;
  bound: readonly BoundAgent[];
  activeAgentIds: ReadonlySet<string>;
}) {
  const { channelId, bizId, canPost, archived, bound } = p;
  const postMsg = Q.usePostChannelMessage(channelId);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const inputRef = useRef('');
  const pendingSend = useRef<{ id: string; key: string } | null>(null);
  const sendingRef = useRef(false);
  const prevHasAllRef = useRef(false);
  const [input, setInput] = useState('');
  const [caret, setCaret] = useState(0);
  const [mentions, setMentions] = useState<MentionTarget[]>([]);
  const [notifyAllPref, setNotifyAllPref] = useState(false);
  const [confirmNotify, setConfirmNotify] = useState(false);
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);

  useEffect(() => {
    const clear = () =>
      useChatStore.getState().pendingAttachments.length > 0 && useChatStore.getState().setPendingAttachments([]);
    clear();
    return () => {
      clear();
    };
  }, [channelId]);

  const autoWake = bound.filter((a) => a.autoWakeOnAll);
  const wakeOver = autoWake.length > CHANNEL_MAX_WAKE_AGENTS;
  const notifyAll = notifyAllPref && autoWake.length > 0 && !wakeOver;
  const notifyTargets = [...new Map([...autoWake, ...mentions].map((a) => [a.agentId, a.name])).values()];
  const notifyOver = notifyAll && notifyTargets.length > CHANNEL_MAX_WAKE_AGENTS;

  const sendMessage = useCallback(
    async (mentionAll: boolean) => {
      if (sendingRef.current) return;
      sendingRef.current = true;
      const body = input.trim();
      const files = useChatStore.getState().pendingAttachments;
      const mentionIds = CS.pruneMentions(input, mentions);
      const key = JSON.stringify([body, mentionAll, mentionIds, files.map((f) => [f.name, f.size])]);
      const cid = pendingSend.current?.key === key ? pendingSend.current.id : crypto.randomUUID();
      const prevMentions = mentions;
      pendingSend.current = { id: cid, key };
      setInput('');
      inputRef.current = '';
      prevHasAllRef.current = false;
      setMentions([]);
      setMention(null);
      setNotifyAllPref(false);
      try {
        await postMsg.mutateAsync({
          optimistic: makeOptimistic(channelId, bizId, cid, body, files),
          createInput: async () => {
            const attachments = await Promise.all(
              files.map(async (f) => ({ filename: f.name, dataBase64: await readFileBase64(f) })),
            );
            return {
              ...(body ? { body } : {}),
              clientMessageId: cid,
              ...(attachments.length ? { attachments } : {}),
              ...(mentionIds.length ? { mentions: mentionIds } : {}),
              ...(mentionAll ? { mentionAll: true } : {}),
            };
          },
        });
        if (pendingSend.current?.id === cid) pendingSend.current = null;
        if (files.length && useChatStore.getState().pendingAttachments === files)
          useChatStore.getState().setPendingAttachments([]);
      } catch (e) {
        if (inputRef.current === '') {
          setInput(body);
          inputRef.current = body;
          prevHasAllRef.current = CS.hasMentionAllToken(body);
          setMentions(prevMentions);
          setNotifyAllPref(mentionAll);
        }
        toastError(e);
      } finally {
        sendingRef.current = false;
      }
    },
    [bizId, channelId, input, mentions, postMsg],
  );

  const sendComposer = useCallback(async () => {
    if (
      !canPost ||
      postMsg.isPending ||
      sendingRef.current ||
      (!input.trim() && !useChatStore.getState().pendingAttachments.length)
    )
      return;
    if (!notifyAll) return sendMessage(false);
    if (notifyOver)
      return toastError(new Error(`一次最多唤醒 ${CHANNEL_MAX_WAKE_AGENTS} 个智能体，请减少 @ 或关闭通知全部。`));
    if (CS.shouldConfirmMentionAll(notifyTargets.length)) {
      setConfirmNotify(true);
      return;
    }
    return sendMessage(true);
  }, [canPost, input, notifyAll, notifyOver, notifyTargets.length, postMsg.isPending, sendMessage]);

  const mentionOpts = mention ? CS.buildMentionOptions(bound, mention.query) : [];
  const mentionMenu = useMentionList(
    {
      open: mention !== null && mentionOpts.length > 0,
      options: mentionOpts,
      onSelect: (id) => {
        if (id === CS.MENTION_ALL_ID) {
          const r = CS.applyMention(input, caret, 'all');
          inputRef.current = r.text;
          prevHasAllRef.current = true;
          setInput(r.text);
          setCaret(r.caret);
          if (!wakeOver) setNotifyAllPref(true);
          setMention(null);
          requestAnimationFrame(() => {
            textareaRef.current?.focus();
            textareaRef.current?.setSelectionRange(r.caret, r.caret);
          });
          return;
        }
        const t = mentionOpts.find((o) => o.agentId === id);
        if (!t) return;
        const r = CS.applyMention(input, caret, t.name);
        inputRef.current = r.text;
        setInput(r.text);
        setCaret(r.caret);
        setMentions((prev) =>
          prev.some((m) => m.agentId === t.agentId) ? prev : [...prev, { agentId: t.agentId, name: t.name }],
        );
        setMention(null);
        requestAnimationFrame(() => {
          textareaRef.current?.focus();
          textareaRef.current?.setSelectionRange(r.caret, r.caret);
        });
      },
      onClose: () => setMention(null),
    },
    textareaRef,
  );

  const changeInput = useCallback(
    (next: string, pos: number | null) => {
      const at = pos ?? next.length;
      inputRef.current = next;
      setInput(next);
      setCaret(at);
      setMention(CS.mentionQueryAt(next, at));
      const hasAll = CS.hasMentionAllToken(next);
      if (hasAll !== prevHasAllRef.current) {
        prevHasAllRef.current = hasAll;
        if (hasAll && autoWake.length > 0 && !wakeOver) setNotifyAllPref(true);
        else if (!hasAll) setNotifyAllPref(false);
      }
      setMentions((prev) => {
        const kept = CS.pruneMentions(next, prev);
        return kept.length === prev.length ? prev : prev.filter((m) => kept.includes(m.agentId));
      });
    },
    [autoWake.length, wakeOver],
  );

  const handleComposerKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLTextAreaElement>) => mentionMenu.api.keydown(e.nativeEvent),
    [mentionMenu.api],
  );

  const wakeText = wakeOver
    ? `超过单次上限 ${CHANNEL_MAX_WAKE_AGENTS} 个，请在频道设置中调整`
    : notifyOver
      ? `将唤醒 ${notifyTargets.length} 个，超过单次上限 ${CHANNEL_MAX_WAKE_AGENTS} 个`
      : `将唤醒 ${notifyTargets.length} 个智能体`;

  return (
    <>
      {mention !== null && mentionOpts.length > 0 && (
        <MentionList handle={mentionMenu} options={mentionOpts} activeAgentIds={p.activeAgentIds} />
      )}
      {archived && (
        <p className="mx-auto w-full max-w-220 px-6 pb-2 text-sm text-muted-foreground">
          频道已关闭，历史消息仍可查看。
        </p>
      )}
      {canPost && autoWake.length > 0 && (
        <div className="mx-auto flex w-full max-w-220 shrink-0 flex-wrap items-center gap-2 px-6">
          <Button
            variant={notifyAll ? 'secondary' : 'outline'}
            size="sm"
            aria-pressed={notifyAll}
            disabled={wakeOver}
            onClick={() => setNotifyAllPref(!notifyAll)}
          >
            <Megaphone aria-hidden="true" /> 通知全部（{autoWake.length}）
          </Button>
          {(wakeOver || notifyAll) && (
            <span className={cn('text-xs', wakeOver || notifyOver ? 'text-warning' : 'text-muted-foreground')}>
              {wakeText}
            </span>
          )}
        </div>
      )}

      <Composer
        locked={postMsg.isPending}
        send={sendComposer}
        textareaRef={textareaRef}
        historyReady={p.historyReady}
        enabled={canPost}
        canAttach={canPost && !archived}
        canSend={canPost}
        sendDenied={p.sendDenied}
        value={input}
        onValueChange={changeInput}
        onKeyDown={handleComposerKeyDown}
        placeholder={canPost ? '输入消息，@ 专家或 @all…' : '频道只读'}
      />
      <ConfirmDialog
        open={confirmNotify}
        onClose={() => setConfirmNotify(false)}
        title="发送通知全部？"
        description={`将唤醒 ${notifyTargets.length} 个智能体：${notifyTargets.join('、')}。`}
        confirmLabel="发送"
        tone="default"
        onConfirm={() => sendMessage(true)}
      />
    </>
  );
}
