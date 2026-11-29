import type { AgentSummary } from '@agentport/shared';
import { ATTACHMENT_LIMITS, attachmentMimeForFilename } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { ArrowUp, CircleStop, FileText, Image, LoaderCircle, Paperclip, X } from 'lucide-react';
import { type KeyboardEvent as ReactKeyboardEvent, type RefObject, useState } from 'react';
import { can } from '../../../lib/access.js';
import { isActivePhase, useChatStore } from '../../../lib/chat-store.js';
import { cn } from '../../../lib/cn.js';
import { formatBytes } from '../../../lib/format.js';
import { meQuery } from '../../../lib/queries.js';
import type { useChatStream } from '../../../lib/use-chat-stream.js';
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentGroup,
  AttachmentMedia,
  AttachmentTitle,
} from '../../ui/attachment.js';
import { Badge } from '../../ui/badge.js';
import { Button } from '../../ui/button.js';
import { FileInput, FileInputTrigger } from '../../ui/file-input.js';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from '../../ui/input-group.js';

const ATTACHMENT_ACCEPT = '.txt,.md,.csv,.tsv,.json,.jsonl,.png,.jpg,.jpeg,.gif,.webp,.pdf';

export function middleTruncate(name: string, max = 24): string {
  if (name.length <= max) return name;
  const dot = name.lastIndexOf('.');
  const suffix = dot > 0 && dot < name.length - 1 ? name.slice(dot) : '';
  const stem = suffix ? name.slice(0, -suffix.length) : name;
  const available = Math.max(1, max - suffix.length - 1);
  const head = Math.ceil(available / 2);
  const tail = Math.floor(available / 2);
  return `${stem.slice(0, head)}…${tail ? stem.slice(-tail) : ''}${suffix}`;
}

function attachmentLimitFor(filename: string): number | null {
  const mime = attachmentMimeForFilename(filename);
  if (mime === null) return null;
  if (mime === 'application/pdf') return ATTACHMENT_LIMITS.pdfBytes;
  return mime.startsWith('image/') ? ATTACHMENT_LIMITS.imageBytes : ATTACHMENT_LIMITS.textBytes;
}

export function Composer({
  agent,
  send,
  textareaRef,
  welcome,
  historyReady = true,
  cancelling = false,
  onCancel,
  value,
  onValueChange,
  onKeyDown,
  enabled,
  locked: lockedProp,
  canAttach = true,
  canSend: canSendProp,
  sendDenied = '当前账户没有新建会话的权限，不能发送消息。',
  placeholder = '描述你想完成的事…',
}: {
  agent: AgentSummary | null;
  send: ReturnType<typeof useChatStream>['send'];
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  welcome: boolean;
  historyReady?: boolean;
  cancelling?: boolean;
  onCancel?: () => void;
  value?: string;
  onValueChange?: (value: string, caret: number | null) => void;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLTextAreaElement>) => boolean;
  enabled?: boolean;
  locked?: boolean;
  canAttach?: boolean;
  canSend?: boolean;
  sendDenied?: string;
  placeholder?: string;
}) {
  const me = useQuery(meQuery);
  const canSend = canSendProp ?? can(me.data, 'conversations.create');
  const canCancelRun = can(me.data, 'runs.cancel');
  const storeInput = useChatStore((s) => s.input);
  const setInput = useChatStore((s) => s.setInput);
  const phase = useChatStore((s) => s.phase);
  const outputRef = useChatStore((s) => s.outputRef);
  const setOutputRef = useChatStore((s) => s.setOutputRef);
  const pendingAttachments = useChatStore((s) => s.pendingAttachments);
  const setPendingAttachments = useChatStore((s) => s.setPendingAttachments);
  const input = value ?? storeInput;
  const enabledValue = enabled ?? agent !== null;
  const runId = isActivePhase(phase) ? phase.runId : null;
  const locked = lockedProp ?? phase.kind !== 'idle';
  const attachments = canAttach ? pendingAttachments : [];
  const hasContent = Boolean(input.trim()) || attachments.length > 0;
  const attachmentsLocked = !enabledValue || !historyReady || locked;

  const submit = (): void => {
    if (!historyReady || locked || !canSend) return;
    void send();
  };

  return (
    <form
      className={cn('mx-auto w-full max-w-220 shrink-0 px-6 pb-6', welcome ? 'pt-0' : 'pt-3')}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="w-full">
        <InputGroup variant="composer">
          {outputRef ? (
            <div className="flex min-w-0 items-center gap-2 px-4 pt-3">
              <Badge variant="outline" className="min-w-0 max-w-full">
                <Paperclip aria-hidden="true" />
                <span className="truncate">{outputRef.path}</span>
              </Badge>
              <Button
                variant="muted"
                size="icon-xs"
                aria-label="取消引用"
                title="取消引用"
                onClick={() => setOutputRef(null)}
              >
                <X />
              </Button>
            </div>
          ) : null}
          {attachments.length > 0 ? (
            <div className="w-full px-4 pt-3">
              <AttachmentGroup role="list" aria-label="待发送资料">
                {attachments.map((file, index) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: 同名文件可重复选择，位置即身份
                  <Attachment key={`${file.name}-${index}`} role="listitem" size="sm" state="idle">
                    <AttachmentMedia variant={file.type.startsWith('image/') ? 'image' : 'icon'}>
                      {file.type.startsWith('image/') ? (
                        <Image aria-hidden="true" />
                      ) : (
                        <FileText aria-hidden="true" />
                      )}
                    </AttachmentMedia>
                    <AttachmentContent>
                      <AttachmentTitle title={file.name}>
                        {middleTruncate(file.name)}
                      </AttachmentTitle>
                      <AttachmentDescription>{formatBytes(file.size)}</AttachmentDescription>
                    </AttachmentContent>
                    <AttachmentActions>
                      <AttachmentAction
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`移除 ${file.name}`}
                        title="移除资料"
                        disabled={locked}
                        onClick={() =>
                          setPendingAttachments(pendingAttachments.filter((_, i) => i !== index))
                        }
                      >
                        <X />
                      </AttachmentAction>
                    </AttachmentActions>
                  </Attachment>
                ))}
              </AttachmentGroup>
            </div>
          ) : null}
          <InputGroupTextarea
            ref={textareaRef}
            variant="composer"
            aria-label="消息"
            aria-describedby={canSend ? undefined : 'composer-send-denied'}
            rows={2}
            placeholder={placeholder}
            title={locked ? '本轮结束后才能发送；现在可以先把下一条写好' : undefined}
            disabled={!enabledValue || !historyReady}
            value={input}
            className={welcome ? 'min-h-20' : 'min-h-14'}
            onChange={(e) => {
              const next = e.target.value;
              if (onValueChange) onValueChange(next, e.target.selectionStart);
              else setInput(next);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
              if (onKeyDown?.(e)) {
                e.preventDefault();
                return;
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
          />
          <InputGroupAddon align="block-end" variant="composer">
            <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs font-normal text-muted-foreground">
              {canAttach ? <AttachmentPicker disabled={attachmentsLocked} /> : null}
              <span>Enter 发送 · Shift+Enter 换行</span>
            </div>
            {runId && onCancel ? (
              canCancelRun ? (
                <InputGroupButton
                  variant="outline"
                  size="icon-sm"
                  onClick={onCancel}
                  disabled={cancelling}
                  aria-busy={cancelling}
                  aria-label="停止运行"
                  title="停止本轮运行"
                  className="ml-auto"
                >
                  {cancelling ? <LoaderCircle className="animate-spin" /> : <CircleStop />}
                </InputGroupButton>
              ) : null
            ) : (
              <InputGroupButton
                type="submit"
                variant="solid"
                size="icon-sm"
                disabled={!enabledValue || locked || !hasContent || !historyReady || !canSend}
                aria-label="发送消息"
                aria-describedby={canSend ? undefined : 'composer-send-denied'}
                title={
                  !canSend ? '当前账户没有新建会话的权限' : locked ? '本轮结束后可发送' : undefined
                }
                className="ml-auto"
              >
                <ArrowUp />
              </InputGroupButton>
            )}
          </InputGroupAddon>
        </InputGroup>
        {!canSend ? (
          <p id="composer-send-denied" className="mt-2 px-1 text-sm text-muted-foreground">
            {sendDenied}
          </p>
        ) : null}
      </div>
    </form>
  );
}

function AttachmentPicker({ disabled }: { disabled: boolean }) {
  const pendingAttachments = useChatStore((s) => s.pendingAttachments);
  const setPendingAttachments = useChatStore((s) => s.setPendingAttachments);
  const [error, setError] = useState<string | null>(null);

  const pick = (selected: File[]) => {
    if (selected.length === 0) return;
    if (pendingAttachments.length + selected.length > ATTACHMENT_LIMITS.count)
      return setError(`最多添加 ${ATTACHMENT_LIMITS.count} 个资料`);
    let total = pendingAttachments.reduce((sum, file) => sum + file.size, 0);
    for (const file of selected) {
      const limit = attachmentLimitFor(file.name);
      if (limit === null) return setError(`不支持「${file.name}」的文件类型`);
      if (file.size > limit) return setError(`「${file.name}」超过 ${formatBytes(limit)}`);
      total += file.size;
    }
    if (total > ATTACHMENT_LIMITS.totalBytes)
      return setError(`资料合计不能超过 ${formatBytes(ATTACHMENT_LIMITS.totalBytes)}`);
    setPendingAttachments([...pendingAttachments, ...selected]);
    setError(null);
  };

  return (
    <>
      <FileInput
        multiple
        accept={ATTACHMENT_ACCEPT}
        disabled={disabled}
        className="contents"
        onValueChange={(files, details) => {
          details.cancel();
          pick(files);
        }}
        onReject={(rejected) =>
          rejected[0] && setError(`不支持「${rejected[0].file.name}」的文件类型`)
        }
      >
        <FileInputTrigger
          variant="ghost"
          size="icon"
          aria-label="添加资料"
          title="添加资料（文本、图片、PDF）"
          className="shrink-0"
        >
          <Paperclip />
        </FileInputTrigger>
      </FileInput>
      {error ? (
        <span role="alert" className="min-w-0 text-danger [overflow-wrap:anywhere]">
          {error}
        </span>
      ) : null}
    </>
  );
}
