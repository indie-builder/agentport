import { type OpenUiAction, type OpenUiToolResult, segmentOpenUi } from '@agentport/shared';
import { FileText, Image } from 'lucide-react';
import { memo, useLayoutEffect, useRef, useState } from 'react';
import type { ChatItem } from '../../../lib/chat-state.js';
import { cn } from '../../../lib/cn.js';
import { formatBytes } from '../../../lib/format.js';
import type {
  OpenUiApprovalInput,
  OpenUiStateSaveInput,
  OpenUiToolCallInput,
} from '../../../openui/renderer.js';
import { CollapsibleText, LARGE_CONTENT_CHARS } from '../../code-block.js';
import {
  Attachment,
  AttachmentContent,
  AttachmentDescription,
  AttachmentGroup,
  AttachmentMedia,
  AttachmentTitle,
  AttachmentTrigger,
} from '../../ui/attachment.js';
import { Bubble, BubbleContent } from '../../ui/bubble.js';
import { Button } from '../../ui/button.js';
import { Marker, MarkerContent, MarkerIcon } from '../../ui/marker.js';
import { AssistantText } from '../openui-message.js';
import { middleTruncate } from './shared.js';

const NOTICE_STYLE = {
  ok: { tone: 'success', dot: 'bg-success' },
  error: { tone: 'danger', dot: 'bg-danger' },
  warning: { tone: 'warning', dot: 'bg-warning' },
  muted: { tone: 'muted', dot: 'bg-subtle' },
} as const;

export interface OpenUiSnapshot {
  conversationId?: string;
  messageId?: string;
  uiProgram?: string;
  previousUiProgram?: string;
  uiState?: unknown;
  onToolCall?: (input: OpenUiToolCallInput) => Promise<OpenUiToolResult>;
  onSaveState?: (input: OpenUiStateSaveInput) => Promise<unknown>;
  onApprove?: (input: OpenUiApprovalInput) => Promise<unknown>;
}

function FoldingMessageBody({ text }: { text: string }) {
  const bodyRef = useRef<HTMLParagraphElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    const measure = () => setOverflowing(body.scrollHeight > 300);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    return () => observer.disconnect();
  }, []);

  return (
    <>
      <p
        ref={bodyRef}
        className={cn(
          'whitespace-pre-wrap break-words',
          overflowing && !expanded && 'max-h-75 overflow-hidden mask-fade-v',
        )}
      >
        {text}
      </p>
      {overflowing ? (
        <Button
          type="button"
          variant="link"
          size="sm"
          aria-expanded={expanded}
          aria-label={expanded ? '收起消息' : '展开完整消息'}
          onClick={() => setExpanded((value) => !value)}
          className="self-start"
        >
          {expanded ? '收起' : '展开'}
        </Button>
      ) : null}
    </>
  );
}

export const MessagePart = memo(function MessagePart({
  item,
  openUi,
  streaming,
  onAction,
  openUiSnapshot,
}: {
  item: Exclude<ChatItem, { kind: 'tool' }>;
  openUi: boolean;
  streaming: boolean;
  openUiSnapshot?: OpenUiSnapshot;
  onAction?: ((action: OpenUiAction) => void) | undefined;
}) {
  if (item.kind === 'user') {
    return (
      <div className="flex min-w-0 flex-col gap-2">
        {item.text ? (
          <Bubble
            align={item.self === false ? 'start' : 'end'}
            variant="secondary"
            className="max-w-[85%]"
          >
            <BubbleContent size="lg">
              <FoldingMessageBody text={item.text} />
            </BubbleContent>
          </Bubble>
        ) : null}
        {item.attachments && item.attachments.length > 0 ? (
          <AttachmentGroup role="list" aria-label="附件">
            {item.attachments.map((attachment, index) => (
              <Attachment
                key={attachment.id ?? `${attachment.filename}-${index}`}
                role="listitem"
                size="sm"
                state="done"
              >
                <AttachmentMedia
                  variant={attachment.mimeType.startsWith('image/') ? 'image' : 'icon'}
                >
                  {attachment.mimeType.startsWith('image/') ? (
                    <Image aria-hidden="true" />
                  ) : (
                    <FileText aria-hidden="true" />
                  )}
                </AttachmentMedia>
                <AttachmentContent>
                  <AttachmentTitle title={attachment.filename}>
                    {middleTruncate(attachment.filename)}
                  </AttachmentTitle>
                  <AttachmentDescription>{formatBytes(attachment.size)}</AttachmentDescription>
                </AttachmentContent>
                {attachment.downloadUrl ? (
                  <AttachmentTrigger
                    render={
                      <a
                        href={attachment.downloadUrl}
                        aria-label={`下载 ${attachment.filename}（${formatBytes(attachment.size)}）`}
                      />
                    }
                  />
                ) : null}
              </Attachment>
            ))}
          </AttachmentGroup>
        ) : null}
      </div>
    );
  }

  if (item.kind === 'notice') {
    const style = NOTICE_STYLE[item.tone ?? 'muted'];
    return (
      <Marker variant="default" tone={style.tone}>
        <MarkerIcon className="flex items-center justify-center">
          <span className={cn('size-1 rounded-full', style.dot)} aria-hidden="true" />
        </MarkerIcon>
        <MarkerContent>{item.text}</MarkerContent>
      </Marker>
    );
  }

  const subAgentText = item.parentToolUseId !== undefined;
  const messageOpenUi = subAgentText ? false : item.uiFormat ? item.uiFormat === 'openui' : openUi;
  const isLargePlain =
    item.text.length > LARGE_CONTENT_CHARS &&
    !(
      messageOpenUi &&
      (Boolean(item.uiProgram ?? openUiSnapshot?.uiProgram) ||
        segmentOpenUi(item.text, streaming).some((segment) => segment.kind === 'openui'))
    );
  const messageId = item.messageId ?? item.id?.split(':')[0];

  return (
    <div className="min-w-0">
      {isLargePlain ? (
        <CollapsibleText
          text={item.text}
          className="whitespace-pre-wrap break-words text-base text-fg"
        />
      ) : (
        <AssistantText
          text={item.text}
          openUi={messageOpenUi}
          streaming={streaming}
          onAction={onAction}
          {...(openUiSnapshot?.conversationId
            ? { conversationId: openUiSnapshot.conversationId }
            : {})}
          {...(messageId !== undefined ? { messageId } : {})}
          {...(item.uiProgram != null
            ? { uiProgram: item.uiProgram }
            : openUiSnapshot?.uiProgram !== undefined
              ? { uiProgram: openUiSnapshot.uiProgram }
              : {})}
          {...(openUiSnapshot?.previousUiProgram !== undefined
            ? { previousUiProgram: openUiSnapshot.previousUiProgram }
            : {})}
          {...(item.uiState != null
            ? { uiState: item.uiState }
            : openUiSnapshot?.uiState !== undefined
              ? { uiState: openUiSnapshot.uiState }
              : {})}
          {...(openUiSnapshot?.onToolCall ? { onToolCall: openUiSnapshot.onToolCall } : {})}
          {...(openUiSnapshot?.onSaveState ? { onSaveState: openUiSnapshot.onSaveState } : {})}
          {...(openUiSnapshot?.onApprove ? { onApprove: openUiSnapshot.onApprove } : {})}
        />
      )}
      {item.truncated ? (
        <p className="text-sm text-muted-foreground">该段内容超过单块上限，只显示了前一部分。</p>
      ) : null}
    </div>
  );
});
