import { isRecord } from '@agentport/core/record';
import { type OpenUiAction, openUiStateEnvelopeSchema, type OpenUiToolResult } from '@agentport/shared';
import { Component, lazy, memo, type ReactNode, Suspense, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { cachedSegmentOpenUi, type ChatItem } from '../../../lib/chat-state.js';
import { cn } from '../../../lib/cn.js';
import type { OpenUiApprovalInput, OpenUiStateSaveInput, OpenUiToolCallInput } from '../../../openui/renderer.js';
import { CollapsibleText, LARGE_CONTENT_CHARS } from '../../code-block.js';
import { Markdown } from '../../markdown.js';
import { Bubble, BubbleContent } from '../../ui/bubble.js';
import { Button } from '../../ui/button.js';
import { Marker, MarkerContent, MarkerIcon } from '../../ui/marker.js';
import { defined } from '../../ui/part-class.js';
import { Skeleton } from '../../ui/skeleton.js';
import { AttachmentList } from './parts.js';

const OpenUiBlock = lazy(async () => ({
  default: (await import('../../../openui/renderer.js')).OpenUiBlock,
}));
const HAS_ROOT = /^\s*root\s*=/m;
const NOTICE_TONE = {
  ok: ['success', 'bg-success'],
  error: ['danger', 'bg-danger'],
  warning: ['warning', 'bg-warning'],
  muted: ['muted', 'bg-subtle'],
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

class OpenUiErrorBoundary extends Component<
  { program: string; children: ReactNode },
  { hasError: boolean; program: string }
> {
  state = { hasError: false, program: this.props.program };
  static getDerivedStateFromError = () => ({ hasError: true });
  static getDerivedStateFromProps = (p: { program: string }, s: { hasError: boolean; program: string }) =>
    p.program !== s.program ? { hasError: false, program: p.program } : null;
  render() {
    return this.state.hasError ? (
      <Markdown text={`\`\`\`openui-lang\n${this.props.program}\n\`\`\``} />
    ) : (
      this.props.children
    );
  }
}

function OpenUiSegment(p: {
  program: string;
  previousProgram?: string;
  streaming: boolean;
  blockKey: string;
  onAction?: ((action: OpenUiAction) => void) | undefined;
  initialState?: Record<string, unknown>;
  snapshot?: OpenUiSnapshot;
}) {
  const [invalid, setInvalid] = useState<string | null>(null);
  if (invalid === p.program) return <Markdown text={`\`\`\`openui-lang\n${p.program}\n\`\`\``} />;
  if (p.streaming && !HAS_ROOT.test(p.program) && !p.previousProgram) {
    return (
      <div role="status" aria-busy="true" className="text-sm text-muted-foreground">
        正在更新界面…
      </div>
    );
  }
  const skel = <Skeleton role="status" aria-busy="true" aria-label="加载中" className="h-6.5 w-full" />;
  return (
    <OpenUiErrorBoundary program={p.program}>
      <Suspense fallback={skel}>
        <OpenUiBlock
          program={p.program}
          streaming={p.streaming}
          blockKey={p.blockKey}
          onInvalid={setInvalid}
          {...defined({
            previousProgram: p.previousProgram,
            onAction: p.onAction,
            initialState: p.initialState,
            messageId: p.snapshot?.messageId,
            conversationId: p.snapshot?.conversationId,
            onToolCall: p.snapshot?.onToolCall,
            onSaveState: p.snapshot?.onSaveState,
            onApprove: p.snapshot?.onApprove,
          })}
        />
      </Suspense>
    </OpenUiErrorBoundary>
  );
}

function AssistantText(p: {
  text: string;
  openUi: boolean;
  streaming: boolean;
  onAction?: ((action: OpenUiAction) => void) | undefined;
  snapshot?: OpenUiSnapshot;
}) {
  const source = p.openUi && !p.streaming && p.snapshot?.uiProgram ? p.snapshot.uiProgram : p.text;
  const unavailablePersistedOpenUi = !p.streaming && Boolean(p.snapshot?.messageId) && !p.snapshot?.uiProgram;
  const segments = useMemo(
    () =>
      p.openUi && !unavailablePersistedOpenUi
        ? cachedSegmentOpenUi(source)
        : [{ kind: 'markdown' as const, text: source }],
    [p.openUi, unavailablePersistedOpenUi, source],
  );
  const stateBlocks = useMemo(() => {
    const parsed = openUiStateEnvelopeSchema.safeParse(p.snapshot?.uiState);
    return parsed.success ? parsed.data.blocks : {};
  }, [p.snapshot?.uiState]);
  const prevPrograms = useMemo(() => {
    if (!p.snapshot?.previousUiProgram) return null;
    return new Map(
      cachedSegmentOpenUi(p.snapshot.previousUiProgram).flatMap((s) =>
        s.kind === 'openui' && s.blockKey !== undefined ? [[s.blockKey, s.text] as const] : [],
      ),
    );
  }, [p.snapshot?.previousUiProgram]);

  if (segments.length === 1 && segments[0]?.kind === 'markdown') {
    return <Markdown text={segments[0].text} streaming={p.streaming} />;
  }
  let offset = 0;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {segments.map((seg) => {
        const start = offset;
        offset += seg.text.length + 1;
        if (seg.kind === 'markdown') {
          return <Markdown key={`md-${start}`} text={seg.text} streaming={p.streaming} />;
        }
        if (seg.blockKey === undefined) return null;
        const st = stateBlocks[seg.blockKey];
        return (
          <OpenUiSegment
            key={`openui-${seg.blockKey}`}
            blockKey={seg.blockKey}
            program={seg.text}
            streaming={p.streaming}
            onAction={p.onAction}
            {...defined({
              previousProgram: prevPrograms?.get(seg.blockKey),
              initialState: isRecord(st) ? st : undefined,
              snapshot: p.snapshot,
            })}
          />
        );
      })}
    </div>
  );
}

function FoldingMessageBody({ text }: { text: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setOverflowing(el.scrollHeight > 300);
    measure();
    const obs = new ResizeObserver(measure);
    obs.observe(el);
    return () => obs.disconnect();
  }, []);
  return (
    <>
      <p
        ref={ref}
        className={cn(
          'whitespace-pre-wrap break-words',
          overflowing && !expanded && 'max-h-75 overflow-hidden mask-fade-v',
        )}
      >
        {text}
      </p>
      {overflowing && (
        <Button
          type="button"
          variant="link"
          size="sm"
          aria-expanded={expanded}
          aria-label={expanded ? '收起消息' : '展开完整消息'}
          onClick={() => setExpanded((v) => !v)}
          className="self-start"
        >
          {expanded ? '收起' : '展开'}
        </Button>
      )}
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
        {item.text && (
          <Bubble align={item.self === false ? 'start' : 'end'} variant="secondary" className="max-w-[85%]">
            <BubbleContent size="lg">
              <FoldingMessageBody text={item.text} />
            </BubbleContent>
          </Bubble>
        )}
        {item.attachments && item.attachments.length > 0 && (
          <AttachmentList
            label="附件"
            state="done"
            items={item.attachments.map((att) => ({
              ...defined({ id: att.id, downloadUrl: att.downloadUrl }),
              name: att.filename,
              size: att.size,
              isImage: att.mimeType.startsWith('image/'),
            }))}
          />
        )}
      </div>
    );
  }
  if (item.kind === 'notice') {
    const [tone, dot] = NOTICE_TONE[item.tone ?? 'muted'];
    return (
      <Marker variant="default" tone={tone}>
        <MarkerIcon className="flex items-center justify-center">
          <span className={cn('size-1 rounded-full', dot)} aria-hidden="true" />
        </MarkerIcon>
        <MarkerContent>{item.text}</MarkerContent>
      </Marker>
    );
  }
  const canRenderOpenUi = openUi || Boolean(onAction || openUiSnapshot);
  const msgOpenUi =
    item.parentToolUseId !== undefined || !canRenderOpenUi
      ? false
      : item.uiFormat
        ? item.uiFormat === 'openui'
        : openUi;
  const snapshot: OpenUiSnapshot = {
    ...defined({
      messageId: item.messageId ?? item.id?.split(':')[0],
      uiProgram: item.uiProgram ?? undefined,
      uiState: item.uiState ?? undefined,
    }),
    ...openUiSnapshot,
  };
  const unavailablePersistedOpenUi = !streaming && Boolean(snapshot.messageId) && !snapshot.uiProgram;
  const largePlain =
    item.text.length > LARGE_CONTENT_CHARS &&
    !(
      msgOpenUi &&
      !unavailablePersistedOpenUi &&
      (Boolean(snapshot.uiProgram) || cachedSegmentOpenUi(item.text).some((s) => s.kind === 'openui'))
    );
  return (
    <div className="min-w-0">
      {largePlain ? (
        <CollapsibleText text={item.text} className="whitespace-pre-wrap break-words text-base text-fg" />
      ) : (
        <AssistantText
          text={item.text}
          openUi={msgOpenUi}
          streaming={streaming}
          onAction={onAction}
          snapshot={snapshot}
        />
      )}
      {item.truncated && <p className="text-sm text-muted-foreground">该段内容超过单块上限，只显示了前一部分。</p>}
    </div>
  );
});
