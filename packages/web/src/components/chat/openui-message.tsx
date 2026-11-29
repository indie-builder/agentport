import { isRecord } from '@agentport/core/record';
import type { OpenUiAction, OpenUiToolResult } from '@agentport/shared';
import { openUiStateEnvelopeSchema, segmentOpenUi } from '@agentport/shared';
import { Component, lazy, type ReactNode, Suspense, useMemo, useState } from 'react';
import type {
  OpenUiApprovalInput,
  OpenUiStateSaveInput,
  OpenUiToolCallInput,
} from '../../openui/renderer.js';
import { Markdown } from '../markdown.js';
import { Skeleton } from '../ui/skeleton.js';

const OpenUiBlock = lazy(async () => {
  const module = await import('../../openui/renderer.js');
  return { default: module.OpenUiBlock };
});

interface AssistantTextProps {
  text: string;
  openUi: boolean;
  streaming: boolean;
  uiProgram?: string | null;
  previousUiProgram?: string;
  uiState?: unknown;
  onAction?: ((action: OpenUiAction) => void) | undefined;
  messageId?: string;
  conversationId?: string;
  onToolCall?: (input: OpenUiToolCallInput) => Promise<OpenUiToolResult>;
  onSaveState?: (input: OpenUiStateSaveInput) => Promise<unknown>;
  onApprove?: (input: OpenUiApprovalInput) => Promise<unknown>;
}

/**
 * 助手消息渲染。按围栏把文本切成 Markdown 与 OpenUI 两段：
 * 安装版解析器会把任意语言的围栏都当程序，所以不能整段丢给 Renderer。
 */
export function AssistantText({
  text,
  openUi,
  streaming,
  uiProgram,
  previousUiProgram,
  uiState,
  onAction,
  messageId,
  conversationId,
  onToolCall,
  onSaveState,
  onApprove,
}: AssistantTextProps) {
  const source = !streaming && uiProgram ? uiProgram : text;
  const segments = useMemo(
    () =>
      openUi ? segmentOpenUi(source, streaming) : [{ kind: 'markdown' as const, text: source }],
    [openUi, source, streaming],
  );
  const stateBlocks = useMemo(() => {
    const parsed = openUiStateEnvelopeSchema.safeParse(uiState);
    return parsed.success ? parsed.data.blocks : {};
  }, [uiState]);
  const previousPrograms = useMemo(() => {
    if (!previousUiProgram) return null;
    const map = new Map<string, string>();
    for (const segment of segmentOpenUi(previousUiProgram)) {
      if (segment.kind === 'openui' && segment.blockKey !== undefined) {
        map.set(segment.blockKey, segment.text);
      }
    }
    return map;
  }, [previousUiProgram]);

  if (segments.length === 1 && segments[0]?.kind === 'markdown') {
    return <Markdown text={segments[0].text} streaming={streaming} />;
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {segments.map((segment, index) => {
        if (segment.kind === 'markdown') {
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: 分段按出现顺序生成
            <Markdown key={`md-${index}`} text={segment.text} streaming={streaming} />
          );
        }
        const blockKey = segment.blockKey;
        if (blockKey === undefined) return null;
        const segmentState = stateBlocks[blockKey];
        const previousProgram = previousPrograms?.get(blockKey);
        return (
          <OpenUiSegment
            key={`${messageId ?? 'draft'}-${blockKey}`}
            blockKey={blockKey}
            program={segment.text}
            streaming={streaming}
            {...(previousProgram === undefined ? {} : { previousProgram })}
            {...(onAction ? { onAction } : {})}
            {...(isRecord(segmentState) ? { initialState: segmentState } : {})}
            {...(messageId === undefined ? {} : { messageId })}
            {...(conversationId === undefined ? {} : { conversationId })}
            {...(onToolCall ? { onToolCall } : {})}
            {...(onSaveState ? { onSaveState } : {})}
            {...(onApprove ? { onApprove } : {})}
          />
        );
      })}
    </div>
  );
}

const HAS_ROOT = /^\s*root\s*=/m;

interface ErrorBoundaryProps {
  program: string;
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  program: string;
}

class OpenUiErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, program: this.props.program };

  static getDerivedStateFromError(): Partial<ErrorBoundaryState> {
    return { hasError: true };
  }

  static getDerivedStateFromProps(
    props: ErrorBoundaryProps,
    state: ErrorBoundaryState,
  ): Partial<ErrorBoundaryState> | null {
    if (props.program !== state.program) {
      return { hasError: false, program: props.program };
    }
    return null;
  }

  render() {
    if (this.state.hasError) {
      return <Markdown text={`\`\`\`openui-lang\n${this.props.program}\n\`\`\``} />;
    }
    return this.props.children;
  }
}

function OpenUiSegment({
  program,
  previousProgram,
  streaming,
  onAction,
  initialState,
  messageId,
  conversationId,
  blockKey,
  onToolCall,
  onSaveState,
  onApprove,
}: {
  program: string;
  previousProgram?: string;
  streaming: boolean;
  onAction?: ((action: OpenUiAction) => void) | undefined;
  initialState?: Record<string, unknown>;
  messageId?: string;
  conversationId?: string;
  blockKey: string;
  onToolCall?: (input: OpenUiToolCallInput) => Promise<OpenUiToolResult>;
  onSaveState?: (input: OpenUiStateSaveInput) => Promise<unknown>;
  onApprove?: (input: OpenUiApprovalInput) => Promise<unknown>;
}) {
  const [invalid, setInvalid] = useState<string | null>(null);

  if (invalid === program) {
    return <Markdown text={`\`\`\`openui-lang\n${program}\n\`\`\``} />;
  }

  if (streaming && !HAS_ROOT.test(program) && !previousProgram) {
    return (
      <div role="status" aria-busy="true" className="text-sm text-muted-foreground">
        正在更新界面…
      </div>
    );
  }

  return (
    <OpenUiErrorBoundary program={program}>
      <Suspense
        fallback={
          <Skeleton role="status" aria-busy="true" aria-label="加载中" className="h-6.5 w-full" />
        }
      >
        <OpenUiBlock
          program={program}
          streaming={streaming}
          blockKey={blockKey}
          onInvalid={(failed) => setInvalid(failed)}
          {...(previousProgram === undefined ? {} : { previousProgram })}
          {...(onAction ? { onAction } : {})}
          {...(messageId === undefined ? {} : { messageId })}
          {...(conversationId === undefined ? {} : { conversationId })}
          {...(onToolCall ? { onToolCall } : {})}
          {...(onSaveState ? { onSaveState } : {})}
          {...(onApprove ? { onApprove } : {})}
          {...(initialState ? { initialState } : {})}
        />
      </Suspense>
    </OpenUiErrorBoundary>
  );
}
