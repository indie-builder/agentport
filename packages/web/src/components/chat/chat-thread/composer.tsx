import type { AgentSummary } from '@agentport/shared';
import { ATTACHMENT_LIMITS, attachmentMimeForFilename } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { ArrowUp, CircleStop, LoaderCircle, Paperclip, X } from 'lucide-react';
import { type KeyboardEvent as ReactKeyboardEvent, type RefObject, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { can } from '../../../lib/access.js';
import { isActivePhase, useChatStore } from '../../../lib/chat-store.js';
import { cn } from '../../../lib/cn.js';
import { formatBytes } from '../../../lib/format.js';
import { meQuery } from '../../../lib/queries.js';
import type { useChatStream } from '../../../lib/use-chat-stream.js';
import { Badge } from '../../ui/badge.js';
import { FileInput, FileInputTrigger } from '../../ui/file-input.js';
import * as IG from '../../ui/input-group.js';
import { AttachmentList, IconBtn } from './parts.js';

const ACCEPT = 'txt,md,csv,tsv,json,jsonl,png,jpg,jpeg,gif,webp,pdf'
  .split(',')
  .filter((ext) => attachmentMimeForFilename(`f.${ext}`) !== null)
  .map((ext) => `.${ext}`)
  .join(',');

function limitFor(filename: string) {
  const mime = attachmentMimeForFilename(filename);
  if (!mime) return null;
  if (mime === 'application/pdf') return ATTACHMENT_LIMITS.pdfBytes;
  return mime.startsWith('image/') ? ATTACHMENT_LIMITS.imageBytes : ATTACHMENT_LIMITS.textBytes;
}

type ComposerProps = {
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
};

export function Composer(p: ComposerProps) {
  const me = useQuery(meQuery);
  const s = useChatStore(
    useShallow((st) => ({
      input: st.input,
      setInput: st.setInput,
      phase: st.phase,
      outputRef: st.outputRef,
      setOutputRef: st.setOutputRef,
      files: st.pendingAttachments,
      setFiles: st.setPendingAttachments,
    })),
  );
  const [err, setErr] = useState<string | null>(null);
  const canSend = p.canSend ?? can(me.data, 'conversations.create');
  const ready = p.historyReady ?? true;
  const canAttach = p.canAttach ?? true;
  const input = p.value ?? s.input;
  const enabled = p.enabled ?? p.agent !== null;
  const runId = isActivePhase(s.phase) ? s.phase.runId : null;
  const locked = p.locked ?? s.phase.kind !== 'idle';
  const attachments = canAttach ? s.files : [];
  const hasContent = Boolean(input.trim()) || attachments.length > 0;
  const submit = () => {
    if (ready && !locked && canSend) void p.send();
  };

  const pickFiles = (selected: File[]) => {
    if (selected.length === 0) return;
    if (s.files.length + selected.length > ATTACHMENT_LIMITS.count) {
      return setErr(`最多添加 ${ATTACHMENT_LIMITS.count} 个资料`);
    }
    let total = s.files.reduce((sum, f) => sum + f.size, 0);
    for (const f of selected) {
      const limit = limitFor(f.name);
      if (limit === null) return setErr(`不支持「${f.name}」的文件类型`);
      if (f.size > limit) return setErr(`「${f.name}」超过 ${formatBytes(limit)}`);
      total += f.size;
    }
    if (total > ATTACHMENT_LIMITS.totalBytes) {
      return setErr(`资料合计不能超过 ${formatBytes(ATTACHMENT_LIMITS.totalBytes)}`);
    }
    s.setFiles([...s.files, ...selected]);
    setErr(null);
  };

  return (
    <form
      className={cn('mx-auto w-full max-w-220 shrink-0 px-6 pb-6', p.welcome ? 'pt-0' : 'pt-3')}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="w-full">
        <IG.InputGroup variant="composer">
          {s.outputRef && (
            <div className="flex min-w-0 items-center gap-2 px-4 pt-3">
              <Badge variant="outline" className="min-w-0 max-w-full">
                <Paperclip aria-hidden="true" />
                <span className="truncate">{s.outputRef.path}</span>
              </Badge>
              <IconBtn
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
                items={attachments.map((f) => ({
                  name: f.name,
                  size: f.size,
                  isImage: f.type.startsWith('image/'),
                }))}
              />
            </div>
          )}
          <IG.InputGroupTextarea
            ref={p.textareaRef}
            variant="composer"
            aria-label="消息"
            aria-describedby={canSend ? undefined : 'composer-send-denied'}
            rows={2}
            placeholder={p.placeholder ?? '描述你想完成的事…'}
            title={locked ? '本轮结束后才能发送；现在可以先把下一条写好' : undefined}
            disabled={!enabled || !ready}
            value={input}
            className={p.welcome ? 'min-h-20' : 'min-h-14'}
            onChange={(e) =>
              p.onValueChange
                ? p.onValueChange(e.target.value, e.target.selectionStart)
                : s.setInput(e.target.value)
            }
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
              if (p.onKeyDown?.(e)) return e.preventDefault();
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                submit();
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
                      title="添加资料（文本、图片、PDF）"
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
              <span>Enter 发送 · Shift+Enter 换行</span>
            </div>
            {runId && p.onCancel ? (
              can(me.data, 'runs.cancel') && (
                <IG.InputGroupButton
                  variant="outline"
                  size="icon-sm"
                  onClick={p.onCancel}
                  disabled={Boolean(p.cancelling)}
                  aria-busy={Boolean(p.cancelling)}
                  aria-label="停止运行"
                  title="停止本轮运行"
                  className="ml-auto"
                >
                  {p.cancelling ? <LoaderCircle className="animate-spin" /> : <CircleStop />}
                </IG.InputGroupButton>
              )
            ) : (
              <IG.InputGroupButton
                type="submit"
                variant="solid"
                size="icon-sm"
                disabled={!enabled || locked || !hasContent || !ready || !canSend}
                aria-label="发送消息"
                aria-describedby={canSend ? undefined : 'composer-send-denied'}
                title={
                  !canSend ? '当前账户没有新建会话的权限' : locked ? '本轮结束后可发送' : undefined
                }
                className="ml-auto"
              >
                <ArrowUp />
              </IG.InputGroupButton>
            )}
          </IG.InputGroupAddon>
        </IG.InputGroup>
        {!canSend && (
          <p id="composer-send-denied" className="mt-2 px-1 text-sm text-muted-foreground">
            {p.sendDenied ?? '当前账户没有新建会话的权限，不能发送消息。'}
          </p>
        )}
      </div>
    </form>
  );
}
