import { isRecord } from '@agentport/core/record';
import { type OpenUiAction, openUiStateEnvelopeSchema, type OpenUiToolResult } from '@agentport/shared';
import { Component, lazy, memo, type ReactNode, Suspense, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { cachedSegmentOpenUi, type ChatItem } from '../../../lib/chat-state.js';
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

function OpenUiSegment(p: {
  program: string;
  previousProgram?: string;
  streaming: boolean;
  blockKey: string;
  onAction?: ((action: OpenUiAction) => void) | undefined;
  initialState?: Record<string, unknown>;
  snapshot: OpenUiSnapshot;
}) {
  const [invalid, setInvalid] = useState<string | null>(null);
  if (invalid === p.program) return fallbackMd(p.program);
  if (p.streaming && !HAS_ROOT.test(p.program) && !p.previousProgram)
    return (
      <div role="status" aria-busy="true" className="text-sm text-muted-foreground">
        正在更新界面…
      </div>
    );
  const { uiProgram: _a, previousUiProgram: _b, uiState: _c, ...hostProps } = p.snapshot;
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
            ...hostProps,
          })}
        />
      </Suspense>
    </OpenUiErrorBoundary>
  );
}

function TextPart(p: {
  item: Extract<ChatItem, { kind: 'text' }>;
  openUi: boolean;
  streaming: boolean;
  onAction?: ((action: OpenUiAction) => void) | undefined;
  openUiSnapshot?: OpenUiSnapshot;
}) {
  const { item, streaming } = p;
  const msgOpenUi =
    item.parentToolUseId === undefined &&
    Boolean(p.openUi || p.onAction || p.openUiSnapshot) &&
    (item.uiFormat ? item.uiFormat === 'openui' : p.openUi);
  const snapshot: OpenUiSnapshot = {
    ...defined({
      messageId: item.messageId ?? item.id?.split(':')[0],
      uiProgram: item.uiProgram ?? undefined,
      uiState: item.uiState ?? undefined,
    }),
    ...p.openUiSnapshot,
  };
  const unavailablePersisted = !streaming && Boolean(snapshot.messageId) && !snapshot.uiProgram;
  const source = msgOpenUi && !streaming && snapshot.uiProgram ? snapshot.uiProgram : item.text;
  const segments = useMemo(
    () =>
      msgOpenUi && !unavailablePersisted ? cachedSegmentOpenUi(source) : [{ kind: 'markdown' as const, text: source }],
    [msgOpenUi, unavailablePersisted, source],
  );
  const stateBlocks = useMemo(() => {
    const parsed = openUiStateEnvelopeSchema.safeParse(snapshot.uiState);
    return parsed.success ? parsed.data.blocks : {};
  }, [snapshot.uiState]);
  const prevPrograms = useMemo(
    () =>
      snapshot.previousUiProgram
        ? new Map(
            cachedSegmentOpenUi(snapshot.previousUiProgram).flatMap((s) =>
              s.kind === 'openui' && s.blockKey !== undefined ? [[s.blockKey, s.text] as const] : [],
            ),
          )
        : null,
    [snapshot.previousUiProgram],
  );
  const largePlain =
    item.text.length > LARGE_CONTENT_CHARS &&
    !(msgOpenUi && !unavailablePersisted && (Boolean(snapshot.uiProgram) || segments.some((s) => s.kind === 'openui')));
  let offset = 0;

  return (
    <div className="min-w-0">
      {largePlain ? (
        <CollapsibleText text={item.text} className="whitespace-pre-wrap break-words text-base text-fg" />
      ) : segments.length === 1 && segments[0]?.kind === 'markdown' ? (
        <Markdown text={segments[0].text} streaming={streaming} />
      ) : (
        <div className="flex min-w-0 flex-col gap-4">
          {segments.map((seg) => {
            const start = offset;
            offset += seg.text.length + 1;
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
                snapshot={snapshot}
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
  const ref = useRef<HTMLParagraphElement>(null);
  const [over, setOver] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setOver(el.scrollHeight > 300);
    measure();
    const obs = new ResizeObserver(measure);
    obs.observe(el);
    return () => obs.disconnect();
  }, []);
  return (
    <>
      <p
        ref={ref}
        className={cn('whitespace-pre-wrap break-words', over && !open && 'max-h-75 overflow-hidden mask-fade-v')}
      >
        {text}
      </p>
      {over && (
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
