import { isRecord } from '@agentport/core/record';
import type { OpenUiAction, OpenUiToolResult } from '@agentport/shared';
import { Component, lazy, memo, type ReactNode, Suspense, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { cachedSegmentOpenUi, type ChatItem, parseOpenUiStateBlocks } from '../../../lib/chat-state.js';
import { cn } from '../../../lib/cn.js';
import type { OpenUiApprovalInput, OpenUiStateSaveInput, OpenUiToolCallInput } from '../../../openui/renderer.js';
import { CollapsibleText, LARGE_CONTENT_CHARS } from '../../code-block.js';
import { LazyMarkdown as Markdown } from '../../lazy-markdown.js';
import { Bubble, BubbleContent } from '../../ui/bubble.js';
import { Button } from '../../ui/button.js';
import { Marker, MarkerContent, MarkerIcon } from '../../ui/marker.js';
import { defined } from '../../ui/part-class.js';
import { Skeleton } from '../../ui/skeleton.js';
import { AttachmentList } from './parts.js';

const OpenUiBlock = lazy(async () => ({ default: (await import('../../../openui/renderer.js')).OpenUiBlock }));
const HAS_ROOT = /^\s*root\s*=/m;
const EMPTY_STATE_BLOCKS: Record<string, unknown> = {};
const FOLD_MIN_CHARS = 120;
const FOLD_MIN_NEWLINES = 8;
const foldingCallbacks = new WeakMap<Element, () => void>();
let sharedFoldingObserver: ResizeObserver | null = null;

function observeFolding(el: Element, cb: () => void): () => void {
  if (!sharedFoldingObserver && typeof ResizeObserver === 'function') {
    sharedFoldingObserver = new ResizeObserver((entries) => {
      for (const entry of entries) foldingCallbacks.get(entry.target)?.();
    });
  }
  foldingCallbacks.set(el, cb);
  sharedFoldingObserver?.observe(el);
  return () => {
    foldingCallbacks.delete(el);
    sharedFoldingObserver?.unobserve(el);
  };
}

function mayNeedFolding(text: string): boolean {
  if (text.length > FOLD_MIN_CHARS) return true;
  let newlines = 0;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) {
    if (++newlines >= FOLD_MIN_NEWLINES) return true;
  }
  return false;
}
const NOTICE_TONE = {
  ok: ['success', 'bg-success'],
  error: ['danger', 'bg-danger'],
  warning: ['warning', 'bg-warning'],
  muted: ['muted', 'bg-subtle'],
} as const;
const fallbackMd = (program: string) => <Markdown text={`\`\`\`openui-lang\n${program}\n\`\`\``} />;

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
    return this.state.hasError ? fallbackMd(this.props.program) : this.props.children;
  }
}

type OpenUiHostProps = Omit<OpenUiSnapshot, 'uiProgram' | 'previousUiProgram' | 'uiState'>;

const OpenUiSegment = memo(function OpenUiSegment(p: {
  program: string;
  previousProgram?: string;
  streaming: boolean;
  blockKey: string;
  onAction?: ((action: OpenUiAction) => void) | undefined;
  initialState?: Record<string, unknown>;
  hostProps: OpenUiHostProps;
}) {
  const [invalid, setInvalid] = useState<string | null>(null);
  if (invalid === p.program) return fallbackMd(p.program);
  if (p.streaming && !HAS_ROOT.test(p.program) && !p.previousProgram)
    return (
      <div role="status" aria-busy="true" className="text-sm text-muted-foreground">
        正在更新界面…
      </div>
    );
  return (
    <OpenUiErrorBoundary program={p.program}>
      <Suspense fallback={<Skeleton role="status" aria-busy="true" aria-label="加载中" className="h-6.5 w-full" />}>
        <OpenUiBlock
          program={p.program}
          streaming={p.streaming}
          blockKey={p.blockKey}
          onInvalid={setInvalid}
          {...defined({
            previousProgram: p.previousProgram,
            onAction: p.onAction,
            initialState: p.initialState,
            ...p.hostProps,
          })}
        />
      </Suspense>
    </OpenUiErrorBoundary>
  );
});

function TextPart(p: {
  item: Extract<ChatItem, { kind: 'text' }>;
  openUi: boolean;
  streaming: boolean;
  onAction?: ((action: OpenUiAction) => void) | undefined;
  openUiSnapshot?: OpenUiSnapshot;
}) {
  const { item, streaming, openUiSnapshot: extSnap } = p;
  const msgOpenUi =
    item.parentToolUseId === undefined &&
    Boolean(p.openUi || p.onAction || extSnap) &&
    (item.uiFormat ? item.uiFormat === 'openui' : p.openUi);
  const resolvedMessageId = extSnap?.messageId ?? item.messageId ?? item.id?.split(':')[0];
  const resolvedUiProgram = extSnap?.uiProgram ?? item.uiProgram ?? undefined;
  const resolvedUiState = extSnap?.uiState ?? item.uiState ?? undefined;
  const previousUiProgram = extSnap?.previousUiProgram;
  const conversationId = extSnap?.conversationId;
  const onToolCall = extSnap?.onToolCall;
  const onSaveState = extSnap?.onSaveState;
  const onApprove = extSnap?.onApprove;
  const hostProps = useMemo<OpenUiHostProps>(
    () =>
      defined({
        conversationId,
        messageId: resolvedMessageId,
        onToolCall,
        onSaveState,
        onApprove,
      }),
    [conversationId, resolvedMessageId, onToolCall, onSaveState, onApprove],
  );
  const unavailablePersisted = !streaming && Boolean(resolvedMessageId) && !resolvedUiProgram;
  const source = msgOpenUi && !streaming && resolvedUiProgram ? resolvedUiProgram : item.text;
  const segments = useMemo(
    () =>
      msgOpenUi && !unavailablePersisted
        ? cachedSegmentOpenUi(source, !streaming)
        : [{ kind: 'markdown' as const, text: source }],
    [msgOpenUi, unavailablePersisted, source, streaming],
  );
  const stateBlocks = useMemo(() => parseOpenUiStateBlocks(resolvedUiState) ?? EMPTY_STATE_BLOCKS, [resolvedUiState]);
  const prevPrograms = useMemo(
    () =>
      previousUiProgram
        ? new Map(
            cachedSegmentOpenUi(previousUiProgram).flatMap((s) =>
              s.kind === 'openui' && s.blockKey !== undefined ? [[s.blockKey, s.text] as const] : [],
            ),
          )
        : null,
    [previousUiProgram],
  );
  const largePlain =
    item.text.length > LARGE_CONTENT_CHARS &&
    !(msgOpenUi && !unavailablePersisted && (Boolean(resolvedUiProgram) || segments.some((s) => s.kind === 'openui')));
  const segmentItems = useMemo(() => {
    const out: { seg: (typeof segments)[number]; start: number }[] = [];
    let offset = 0;
    for (const seg of segments) {
      out.push({ seg, start: offset });
      offset += seg.text.length + 1;
    }
    return out;
  }, [segments]);

  return (
    <div className="min-w-0">
      {largePlain ? (
        <CollapsibleText text={item.text} className="whitespace-pre-wrap break-words text-base text-fg" />
      ) : segments.length === 1 && segments[0]?.kind === 'markdown' ? (
        <Markdown text={segments[0].text} streaming={streaming} />
      ) : (
        <div className="flex min-w-0 flex-col gap-4">
          {segmentItems.map(({ seg, start }) => {
            if (seg.kind === 'markdown') return <Markdown key={`md-${start}`} text={seg.text} streaming={streaming} />;
            if (seg.blockKey === undefined) return null;
            const st = stateBlocks[seg.blockKey];
            return (
              <OpenUiSegment
                key={`openui-${seg.blockKey}`}
                blockKey={seg.blockKey}
                program={seg.text}
                streaming={streaming}
                onAction={p.onAction}
                hostProps={hostProps}
                {...defined({
                  previousProgram: prevPrograms?.get(seg.blockKey),
                  initialState: isRecord(st) ? st : undefined,
                })}
              />
            );
          })}
        </div>
      )}
      {item.truncated && <p className="text-sm text-muted-foreground">该段内容超过单块上限，只显示了前一部分。</p>}
    </div>
  );
}

function FoldingBody({ text }: { text: string }) {
  const mayOverflow = mayNeedFolding(text);
  const ref = useRef<HTMLParagraphElement>(null);
  const [over, setOver] = useState(false);
  const [open, setOpen] = useState(false);
  const isOver = mayOverflow && over;
  useLayoutEffect(() => {
    if (!mayOverflow) return;
    const el = ref.current;
    if (!el) return;
    const measure = () => setOver(el.scrollHeight > 300);
    measure();
    return observeFolding(el, measure);
  }, [mayOverflow, text]);
  return (
    <>
      <p
        ref={ref}
        className={cn('whitespace-pre-wrap break-words', isOver && !open && 'max-h-75 overflow-hidden mask-fade-v')}
      >
        {text}
      </p>
      {isOver && (
        <Button
          type="button"
          variant="link"
          size="sm"
          aria-expanded={open}
          aria-label={open ? '收起消息' : '展开完整消息'}
          onClick={() => setOpen((v) => !v)}
          className="self-start"
        >
          {open ? '收起' : '展开'}
        </Button>
      )}
    </>
  );
}

export const MessagePart = memo(function MessagePart(p: {
  item: Exclude<ChatItem, { kind: 'tool' }>;
  openUi: boolean;
  streaming: boolean;
  openUiSnapshot?: OpenUiSnapshot;
  onAction?: ((action: OpenUiAction) => void) | undefined;
}) {
  const { item } = p;
  if (item.kind === 'user') {
    return (
      <div className="flex min-w-0 flex-col gap-2">
        {item.text && (
          <Bubble align={item.self === false ? 'start' : 'end'} variant="secondary" className="max-w-[85%]">
            <BubbleContent size="lg">
              <FoldingBody text={item.text} />
            </BubbleContent>
          </Bubble>
        )}
        {item.attachments && item.attachments.length > 0 && (
          <AttachmentList
            label="附件"
            state="done"
            items={item.attachments.map((a) => ({
              ...defined({ id: a.id, downloadUrl: a.downloadUrl }),
              name: a.filename,
              size: a.size,
              isImage: a.mimeType.startsWith('image/'),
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
  return <TextPart {...p} item={item} />;
});
