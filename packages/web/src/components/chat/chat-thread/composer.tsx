import type { AgentSummary } from '@agentport/shared';
import { attachmentMimeForFilename } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { ArrowUp, CircleStop, CornerDownLeft, LoaderCircle, Paperclip, Pencil, Send, X } from 'lucide-react';
import {
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  memo,
  type RefObject,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useShallow } from 'zustand/react/shallow';

import { can } from '../../../lib/access.js';
import {
  getAttachmentUploadStatus,
  getAttachmentUploadVersion,
  preuploadChatAttachments,
  subscribeAttachmentUploads,
} from '../../../lib/browser-files.js';
import { createChatPrewarmer } from '../../../lib/chat-prewarm.js';
import {
  extractClipboardFiles,
  resolveComposerSubmitMode,
  validateAttachmentFiles,
} from '../../../lib/chat-steering.js';
import { isActivePhase, type QueuedMessage, useChatStore } from '../../../lib/chat-store.js';
import { cn } from '../../../lib/cn.js';
import { isImeComposing } from '../../../lib/ime.js';
import { meQuery } from '../../../lib/queries.js';
import { toast, toastError } from '../../../lib/toast.js';
import type { useChatStream } from '../../../lib/use-chat-stream.js';
import { Badge } from '../../ui/badge.js';
import { Button } from '../../ui/button.js';
import { FileInput, FileInputTrigger } from '../../ui/file-input.js';
import * as IG from '../../ui/input-group.js';
import { ContextMentionPopover, ContextRefChips, VoiceDictationButton } from './composer-context.js';
import { ComposerRuntimeControls } from './composer-runtime-controls.js';
import { AttachmentList, IconBtn } from './parts.js';

const ACCEPT = 'txt,md,csv,tsv,json,jsonl,png,jpg,jpeg,gif,webp,pdf'
  .split(',')
  .filter((ext) => attachmentMimeForFilename(`f.${ext}`) !== null)
  .map((ext) => `.${ext}`)
  .join(',');

type ComposerProps = {
  agent?: AgentSummary | null;
  prewarmAgentId?: string | null;
  enablePreupload?: boolean;
  send: ReturnType<typeof useChatStream>['send'];
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  welcome?: boolean;
  historyReady?: boolean;
  cancelling?: boolean;
  onCancel?: () => void;
  allowQueue?: boolean;
  onSteer?: () => void;
  steering?: boolean;
  value?: string;
  onValueChange?: (value: string, caret: number | null) => void;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLTextAreaElement>) => boolean;
  enabled?: boolean;
  locked?: boolean;
  canAttach?: boolean;
  canSend?: boolean;
  sendDenied?: string;
  placeholder?: string;
  enableContextMentions?: boolean;
  enableVoiceDictation?: boolean;
  enableRuntimeControls?: boolean;
};

const AT_MENTION_RE = /(?:^|\s)@([^\s@]{0,40})$/;

export const Composer = memo(function Composer({ textareaRef, ...p }: ComposerProps) {
  const me = useQuery(meQuery);
  const s = useChatStore(
    useShallow((st) => ({
      conversationId: st.conversationId,
      input: st.input,
      setInput: st.setInput,
      clearDraft: st.clearDraft,
      phase: st.phase,
      outputRef: st.outputRef,
      setOutputRef: st.setOutputRef,
      contextRefs: st.contextRefs,
      setContextRefs: st.setContextRefs,
      addContextRef: st.addContextRef,
      removeContextRef: st.removeContextRef,
      modelOverride: st.modelOverride,
      effortOverride: st.effortOverride,
      files: st.pendingAttachments,
      setFiles: st.setPendingAttachments,
      queued: st.queuedMessages,
      enqueue: st.enqueueMessage,
      removeQueued: st.removeQueuedMessage,
      takeQueued: st.takeQueuedMessage,
    })),
  );
  const [err, setErr] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionTrigger, setMentionTrigger] = useState<{ start: number; end: number; query: string } | null>(null);
  const dragDepth = useRef(0);
  const prewarmerRef = useRef<ReturnType<typeof createChatPrewarmer> | null>(null);
  prewarmerRef.current ??= createChatPrewarmer();
  useSyncExternalStore(subscribeAttachmentUploads, getAttachmentUploadVersion, getAttachmentUploadVersion);
  const canSend = p.canSend ?? can(me.data, 'conversations.create');
  const ready = p.historyReady ?? true;
  const canAttach = p.canAttach ?? true;
  const allowQueue = Boolean(p.allowQueue);
  const input = p.value ?? s.input;
  const enabled = p.enabled ?? (p.agent ?? null) !== null;
  const runId = isActivePhase(s.phase) ? s.phase.runId : null;
  const running = s.phase.kind !== 'idle';
  const locked = p.locked ?? (!allowQueue && running);
  const canSteer = Boolean(allowQueue && runId && p.onSteer && can(me.data, 'conversations.update'));
  const attachments = canAttach ? s.files : [];
  const hasContent = Boolean(input.trim()) || attachments.length > 0;
  const hasText = Boolean(input.trim());
  const prewarmTargetAgentId = p.agent?.id ?? p.prewarmAgentId ?? null;

  useEffect(() => {
    const prewarmer = prewarmerRef.current;
    if (!prewarmer) return;
    prewarmer.schedule({
      text: input,
      agentId: prewarmTargetAgentId,
      conversationId: s.conversationId,
      running,
      enabled: enabled && ready && canSend,
    });
  }, [input, prewarmTargetAgentId, s.conversationId, running, enabled, ready, canSend]);

  useEffect(
    () => () => {
      prewarmerRef.current?.cancel();
    },
    [],
  );

  const enqueueCurrent = () => {
    if (!hasContent) return;
    s.enqueue({
      text: input,
      attachments: [...attachments],
      outputRef: s.outputRef,
      ...(s.contextRefs.length ? { contextRefs: [...s.contextRefs] } : {}),
      ...(s.modelOverride ? { modelOverride: s.modelOverride } : {}),
      ...(s.effortOverride ? { effortOverride: s.effortOverride } : {}),
    });
    if (p.onValueChange) p.onValueChange('', 0);
    else {
      s.setInput('', false);
      s.clearDraft(s.conversationId, input);
    }
    if (attachments.length) s.setFiles([]);
    if (s.outputRef) s.setOutputRef(null);
    if (s.contextRefs.length) s.setContextRefs([]);
    setErr(null);
  };

  const submit = (altKey = false) => {
    if (!ready || !enabled || !canSend || locked || !hasContent) return;
    const mode = resolveComposerSubmitMode({
      running,
      hasRunId: runId !== null,
      altKey,
      allowQueue,
      hasSteer: canSteer,
    });
    if (mode === 'send') void p.send();
    else if (mode === 'steer') p.onSteer?.();
    else if (mode === 'queue') enqueueCurrent();
  };

  const editQueued = (id: string) => {
    const item = s.takeQueued(id);
    if (!item) return;
    if (p.onValueChange) p.onValueChange(item.text, item.text.length);
    else s.setInput(item.text);
    if (item.attachments.length) s.setFiles(item.attachments);
    if (item.outputRef) s.setOutputRef(item.outputRef);
    if (item.contextRefs?.length) s.setContextRefs(item.contextRefs);
    textareaRef.current?.focus();
  };

  const updateInputValue = (nextVal: string, caret: number | null) => {
    if (p.onValueChange) p.onValueChange(nextVal, caret);
    else s.setInput(nextVal);
    if (p.enableContextMentions && caret !== null) {
      const before = nextVal.slice(0, caret);
      const m = AT_MENTION_RE.exec(before);
      if (m) {
        const atIdx = before.lastIndexOf('@');
        setMentionTrigger({ start: atIdx, end: caret, query: m[1] ?? '' });
        setMentionOpen(true);
      } else if (mentionTrigger) {
        setMentionTrigger(null);
        setMentionOpen(false);
      }
    }
  };

  const handlePickContextRef = (ref: (typeof s.contextRefs)[number]) => {
    s.addContextRef(ref);
    if (mentionTrigger) {
      const nextText = `${input.slice(0, mentionTrigger.start)}${input.slice(mentionTrigger.end)}`;
      if (p.onValueChange) p.onValueChange(nextText, mentionTrigger.start);
      else s.setInput(nextText);
      setMentionTrigger(null);
    }
    setMentionOpen(false);
    textareaRef.current?.focus();
  };

  const handleTranscribed = (transcribed: string) => {
    const sep = input.trim() && !input.endsWith(' ') && !input.endsWith('\n') ? ' ' : '';
    const next = `${input}${sep}${transcribed}`;
    if (p.onValueChange) p.onValueChange(next, next.length);
    else s.setInput(next);
    textareaRef.current?.focus();
  };

  const sendQueuedNow = (item: QueuedMessage) => {
    if (running || !ready || !enabled || !canSend) return;
    const taken = s.takeQueued(item.id);
    if (taken) void p.send(undefined, undefined, taken);
  };

  const pickFiles = (selected: File[]) => {
    if (!selected.length || !canAttach || !enabled || !ready || locked) return;
    const res = validateAttachmentFiles(s.files, selected);
    if (!res.ok) return setErr(res.error);
    s.setFiles(res.files);
    if (p.enablePreupload) preuploadChatAttachments(selected, { onError: (e) => toastError(e) });
    setErr(null);
  };

  const handlePaste = (e: ReactClipboardEvent<HTMLTextAreaElement>) => {
    if (!canAttach || !enabled || !ready || locked) return;
    const pasted = extractClipboardFiles(e.clipboardData);
    if (!pasted.length) return;
    e.preventDefault();
    pickFiles(pasted);
  };

  const hasDraggedFiles = (e: ReactDragEvent) => Array.from(e.dataTransfer.types).includes('Files');

  const handleDragEnter = (e: ReactDragEvent) => {
    if (!canAttach || !enabled || !ready || locked || !hasDraggedFiles(e)) return;
    e.preventDefault();
    dragDepth.current += 1;
    setDragging(true);
  };

  const handleDragOver = (e: ReactDragEvent) => {
    if (!canAttach || !enabled || !ready || locked || !hasDraggedFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };

  const handleDragLeave = (e: ReactDragEvent) => {
    if (!dragging) return;
    e.preventDefault();
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(false);
  };

  const handleDrop = (e: ReactDragEvent) => {
    if (!canAttach || !enabled || !ready || locked) return;
    const files = Array.from(e.dataTransfer.files);
    if (!files.length && !dragging) return;
    e.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    if (files.length) pickFiles(files);
    else toast.info('未检测到可添加的文件');
  };

  return (
    <form
      className={cn('mx-auto w-full max-w-220 shrink-0 px-6 pb-6', p.welcome ? 'pt-0' : 'pt-3')}
      onSubmit={(e) => {
        e.preventDefault();
        submit(false);
      }}
    >
      <div className="w-full">
        {allowQueue && s.queued.length > 0 && (
          <div aria-label="待发送消息队列" className="mb-2 flex flex-col gap-1.5">
            {s.queued.map((item, idx) => (
              <div
                key={item.id}
                className="flex min-w-0 items-center gap-2 rounded-item border bg-surface px-3 py-1.5 text-sm"
              >
                <Badge variant="outline" className="shrink-0">
                  待发送 {s.queued.length > 1 ? `${idx + 1}/${s.queued.length}` : ''}
                </Badge>
                <span className="min-w-0 flex-1 truncate text-fg">
                  {item.text.trim() || `（${item.attachments.length} 个资料）`}
                </span>
                {item.attachments.length > 0 && item.text.trim() && (
                  <span className="shrink-0 text-xs text-muted-foreground">+{item.attachments.length} 资料</span>
                )}
                <div className="flex shrink-0 items-center gap-0.5">
                  {!running && (
                    <IconBtn
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      label="立即发送这条排队消息"
                      icon={<Send />}
                      onClick={() => sendQueuedNow(item)}
                    />
                  )}
                  <IconBtn
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    label="编辑排队消息"
                    icon={<Pencil />}
                    onClick={() => editQueued(item.id)}
                  />
                  <IconBtn
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    label="取消排队消息"
                    icon={<X />}
                    onClick={() => s.removeQueued(item.id)}
                  />
                </div>
              </div>
            ))}
          </div>
        )}
        <div
          className={cn('w-full rounded-card transition-shadow', dragging && 'ring-2 ring-ring')}
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          <IG.InputGroup variant="composer">
            {p.enableContextMentions && (
              <ContextRefChips refs={s.contextRefs} disabled={locked} onRemove={s.removeContextRef} />
            )}
            {s.outputRef && (
              <div className="flex min-w-0 items-center gap-2 px-4 pt-3">
                <Badge variant="outline" className="min-w-0 max-w-full">
                  <Paperclip aria-hidden="true" />
                  <span className="truncate">{s.outputRef.path}</span>
                </Badge>
                <IconBtn
                  type="button"
                  variant="muted"
                  size="icon-xs"
                  label="取消引用"
                  icon={<X />}
                  onClick={() => s.setOutputRef(null)}
                />
              </div>
            )}
            {attachments.length > 0 && (
              <div className="w-full px-4 pt-3">
                <AttachmentList
                  label="待发送资料"
                  state="idle"
                  removeDisabled={locked}
                  onRemove={(idx) => s.setFiles(s.files.filter((_, i) => i !== idx))}
                  items={attachments.map((f) => {
                    const status = p.enablePreupload ? getAttachmentUploadStatus(f) : null;
                    return {
                      name: f.name,
                      size: f.size,
                      isImage: f.type.startsWith('image/'),
                      ...(status === 'uploading'
                        ? { state: 'uploading' as const, statusLabel: '上传中…' }
                        : status === 'done'
                          ? { state: 'done' as const, statusLabel: '已就绪' }
                          : status === 'error'
                            ? { state: 'error' as const, statusLabel: '上传失败' }
                            : {}),
                    };
                  })}
                />
              </div>
            )}
            <IG.InputGroupTextarea
              ref={textareaRef}
              variant="composer"
              aria-label="消息"
              aria-describedby={canSend ? undefined : 'composer-send-denied'}
              rows={2}
              placeholder={
                p.placeholder ??
                (running && allowQueue ? '继续输入：Enter 排队等待本轮结束，⌥↵ 立即插话…' : '描述你想完成的事…')
              }
              title={
                locked
                  ? '本轮结束后才能发送；现在可以先把下一条写好'
                  : running && allowQueue
                    ? 'Enter 加入待发队列，⌥↵ 立即向运行中的助手插话'
                    : undefined
              }
              disabled={!enabled || !ready}
              value={input}
              className={p.welcome ? 'min-h-20' : 'min-h-14'}
              onChange={(e) => updateInputValue(e.target.value, e.target.selectionStart)}
              onPaste={handlePaste}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (mentionOpen && e.key === 'Escape') {
                  e.preventDefault();
                  setMentionOpen(false);
                  setMentionTrigger(null);
                  return;
                }
                if (p.onKeyDown?.(e)) return e.preventDefault();
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  submit(e.altKey);
                }
              }}
            />
            <IG.InputGroupAddon align="block-end" variant="composer">
              <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs font-normal text-muted-foreground">
                {canAttach && (
                  <>
                    <FileInput
                      multiple
                      accept={ACCEPT}
                      disabled={!enabled || !ready || locked}
                      className="contents"
                      onValueChange={(files, d) => {
                        d.cancel();
                        pickFiles(files);
                      }}
                      onReject={(r) => r[0] && setErr(`不支持「${r[0].file.name}」的文件类型`)}
                    >
                      <FileInputTrigger
                        variant="ghost"
                        size="icon"
                        aria-label="添加资料"
                        title="添加资料（支持选择、粘贴或拖拽文本、图片、PDF）"
                        className="shrink-0"
                      >
                        <Paperclip />
                      </FileInputTrigger>
                    </FileInput>
                    {err && (
                      <span role="alert" className="min-w-0 text-danger [overflow-wrap:anywhere]">
                        {err}
                      </span>
                    )}
                  </>
                )}
                {p.enableContextMentions && (
                  <ContextMentionPopover
                    open={mentionOpen}
                    onOpenChange={(next) => {
                      setMentionOpen(next);
                      if (!next) setMentionTrigger(null);
                    }}
                    externalQuery={mentionTrigger?.query ?? null}
                    selectedRefs={s.contextRefs}
                    disabled={!enabled || !ready || locked}
                    onPick={handlePickContextRef}
                  />
                )}
                {p.enableVoiceDictation && (
                  <VoiceDictationButton disabled={!enabled || !ready || locked} onTranscribed={handleTranscribed} />
                )}
                {p.enableRuntimeControls && (
                  <ComposerRuntimeControls agent={p.agent} disabled={!enabled || !ready || locked} />
                )}
                <span>
                  {dragging
                    ? '松开即可添加资料'
                    : running && allowQueue
                      ? 'Enter 排队 · ⌥↵ 插话 · Shift+Enter 换行'
                      : p.enableContextMentions
                        ? 'Enter 发送 · Shift+Enter 换行 · @ 引用上下文'
                        : 'Enter 发送 · Shift+Enter 换行'}
                </span>
              </div>
              <div className="ml-auto flex shrink-0 items-center gap-1.5">
                {running && allowQueue && canSteer && hasText && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!enabled || !ready || !canSend || Boolean(p.steering)}
                    aria-busy={Boolean(p.steering)}
                    title="立即向运行中的助手插话（⌥↵）"
                    onClick={() => p.onSteer?.()}
                  >
                    {p.steering ? (
                      <LoaderCircle data-icon="inline-start" className="animate-spin" />
                    ) : (
                      <CornerDownLeft data-icon="inline-start" aria-hidden="true" />
                    )}
                    插话
                  </Button>
                )}
                {running && allowQueue && hasContent && (
                  <IG.InputGroupButton
                    type="submit"
                    variant="default"
                    size="icon-sm"
                    disabled={!enabled || !ready || !canSend}
                    aria-label="加入待发队列"
                    title="本轮结束后自动发送（Enter）"
                  >
                    <ArrowUp />
                  </IG.InputGroupButton>
                )}
                {runId && p.onCancel
                  ? can(me.data, 'runs.cancel') && (
                      <IG.InputGroupButton
                        type="button"
                        variant="outline"
                        size="icon-sm"
                        onClick={p.onCancel}
                        disabled={Boolean(p.cancelling)}
                        aria-busy={Boolean(p.cancelling)}
                        aria-label="停止运行"
                        title="停止本轮运行"
                      >
                        {p.cancelling ? <LoaderCircle className="animate-spin" /> : <CircleStop />}
                      </IG.InputGroupButton>
                    )
                  : !(running && allowQueue && hasContent) && (
                      <IG.InputGroupButton
                        type="submit"
                        variant="default"
                        size="icon-sm"
                        disabled={!enabled || locked || !hasContent || !ready || !canSend}
                        aria-label={running && allowQueue ? '加入待发队列' : '发送消息'}
                        aria-describedby={canSend ? undefined : 'composer-send-denied'}
                        title={!canSend ? '当前账户没有新建会话的权限' : locked ? '本轮结束后可发送' : undefined}
                      >
                        <ArrowUp />
                      </IG.InputGroupButton>
                    )}
              </div>
            </IG.InputGroupAddon>
          </IG.InputGroup>
        </div>
        {!canSend && (
          <p id="composer-send-denied" className="mt-2 px-1 text-sm text-muted-foreground">
            {p.sendDenied ?? '当前账户没有新建会话的权限，不能发送消息。'}
          </p>
        )}
      </div>
    </form>
  );
});
