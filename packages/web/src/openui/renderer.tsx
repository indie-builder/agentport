import { isSafeOpenUrl, type OpenUiAction, type OpenUiToolResult } from '@agentport/shared';
import {
  createParser,
  mergeStatements,
  type OpenUIError,
  type ParseResult,
  Renderer,
} from '@openuidev/react-lang';
import { useMemo, useRef, useState } from 'react';
import { ErrorState } from '../components/states.js';
import { library as openUiLibrary } from './library.js';
import { ApprovalEntry, Diagnostics, QueryFailure } from './renderer-status.js';
import {
  APPROVAL_REQUIRED,
  type OpenUiApprovalInput,
  type OpenUiStateSaveInput,
  type OpenUiToolCallInput,
  useOpenUiBlockSync,
} from './renderer-sync.js';

export type { OpenUiApprovalInput, OpenUiStateSaveInput, OpenUiToolCallInput };

interface OpenUiBlockProps {
  program: string;
  previousProgram?: string;
  streaming?: boolean;
  initialState?: Record<string, unknown>;
  onAction?: (action: OpenUiAction) => void;
  onInvalid?: (program: string) => void;
  messageId?: string;
  conversationId?: string;
  blockKey?: string;
  onToolCall?: (input: OpenUiToolCallInput) => Promise<OpenUiToolResult>;
  onSaveState?: (input: OpenUiStateSaveInput) => Promise<unknown>;
  onApprove?: (input: OpenUiApprovalInput) => Promise<unknown>;
}

const HAS_ROOT = /^\s*root\s*=/m;
const previewParser = createParser(openUiLibrary.toJSONSchema(), openUiLibrary.root);

export function OpenUiBlock({
  program,
  previousProgram,
  streaming = false,
  initialState,
  onAction,
  onInvalid,
  messageId,
  conversationId,
  blockKey,
  onToolCall,
  onSaveState,
  onApprove,
}: OpenUiBlockProps) {
  const invalidRef = useRef(onInvalid);
  invalidRef.current = onInvalid;
  const actionRef = useRef(onAction);
  actionRef.current = onAction;
  const approveRef = useRef(onApprove);
  approveRef.current = onApprove;

  const [approvals, setApprovals] = useState<Array<{ approvalId: string; toolName: string }>>([]);
  const [approved, setApproved] = useState<ReadonlySet<string>>(new Set());
  const [diagnostics, setDiagnostics] = useState<OpenUIError[]>([]);
  const declaredBindings = useRef<Record<string, unknown>>({});
  const reported = useRef<string | null>(null);
  if (reported.current !== null && reported.current !== program) reported.current = null;

  const sync = useOpenUiBlockSync({
    conversationId,
    messageId,
    blockKey,
    initialState,
    onToolCall,
    onSaveState,
    onApprovalRequired: (approvalId, toolName) => {
      setApproved((previous) => {
        if (!previous.has(approvalId)) return previous;
        const next = new Set(previous);
        next.delete(approvalId);
        return next;
      });
      setApprovals((previous) =>
        previous.some((item) => item.approvalId === approvalId)
          ? previous
          : [...previous, { approvalId, toolName }],
      );
    },
  });

  const effectiveProgram = useMemo(() => {
    const trimmed = program.trim();
    if (!streaming || !previousProgram || trimmed === '') return program;
    try {
      const needsMerge =
        !HAS_ROOT.test(program) ||
        (() => {
          const parsed = previewParser.parse(trimmed);
          return parsed.root === null || parsed.meta.unresolved.length > 0;
        })();
      return needsMerge ? mergeStatements(previousProgram.trim(), trimmed, 'root') : program;
    } catch {
      return program;
    }
  }, [program, streaming, previousProgram]);

  const handleParseResult = (result: ParseResult | null) => {
    declaredBindings.current = result?.stateDeclarations ?? {};
    if (streaming || !invalidRef.current || result?.root != null || reported.current === program) {
      return;
    }
    reported.current = program;
    invalidRef.current(program);
  };

  const handleError = (errors: OpenUIError[]) => {
    setDiagnostics(
      errors.filter(
        (error) =>
          error.severity !== 'warning' &&
          error.source !== 'query' &&
          !(error.source === 'mutation' && error.message.includes(APPROVAL_REQUIRED)),
      ),
    );
  };

  const handleAction = (event: {
    type: string;
    params: Record<string, unknown>;
    humanFriendlyMessage: string;
    formState?: Record<string, unknown>;
    formName?: string;
  }) => {
    const params = (event.params ?? {}) as Record<string, unknown>;
    if (event.type === 'open_url') {
      if (typeof params.url === 'string' && isSafeOpenUrl(params.url)) {
        window.open(params.url, '_blank', 'noopener,noreferrer');
      }
      return;
    }
    if (event.type !== 'continue_conversation' || !event.humanFriendlyMessage) return;

    let formState = event.formState;
    if (event.formName) {
      const mergedBindings: Record<string, unknown> = {
        ...declaredBindings.current,
        ...sync.latestState.current,
      };
      const extraBindings = Object.entries(mergedBindings).filter(
        ([key]) => key.startsWith('$') && (formState === undefined || !(key in formState)),
      );
      if (extraBindings.length > 0) {
        formState = { ...(formState ?? {}), ...Object.fromEntries(extraBindings) };
      }
    }

    const payload: OpenUiAction = {
      type: 'continue_conversation',
      params,
      message: event.humanFriendlyMessage,
      ...(params.context === undefined ? {} : { context: params.context }),
      ...(formState === undefined ? {} : { formState }),
      ...(event.formName === undefined ? {} : { formName: event.formName }),
      ...(messageId === undefined ? {} : { messageId }),
      ...(blockKey === undefined ? {} : { blockKey }),
    };

    if (sync.isIdle()) {
      actionRef.current?.(payload);
      return;
    }
    void sync.drainFlush().finally(() => actionRef.current?.(payload));
  };

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Renderer.Root
        response={effectiveProgram}
        library={openUiLibrary}
        isStreaming={streaming}
        publishObservability={false}
        {...(initialState ? { initialState } : {})}
        {...(sync.toolProvider ? { toolProvider: sync.toolProvider } : {})}
        onStateUpdate={sync.handleState}
        onParseResult={handleParseResult}
        onError={handleError}
        onAction={handleAction}
      >
        <Renderer.Content />
        <Renderer.QueryLoading>
          <p className="text-xs text-muted-foreground" role="status">
            正在查询数据…
          </p>
        </Renderer.QueryLoading>
        <Renderer.QueryError>
          <QueryFailure />
        </Renderer.QueryError>
        {/* QueryError 只覆盖 source=query；Mutation 审批必须放在槽外，否则看不到入口。 */}
        {approvals.length > 0 ? (
          <ApprovalEntry
            approvals={approvals}
            approved={approved}
            {...(conversationId === undefined ? {} : { conversationId })}
            onApprove={async (approvalId) => {
              if (!approveRef.current) return;
              await approveRef.current({ conversationId: conversationId ?? '', approvalId });
              setApproved((previous) => new Set(previous).add(approvalId));
            }}
          />
        ) : null}
        {diagnostics.length > 0 ? <Diagnostics errors={diagnostics} /> : null}
      </Renderer.Root>
      {sync.saveError ? (
        <ErrorState
          error={sync.saveError.error}
          title="界面状态没有保存"
          onRetry={sync.retrySave}
        />
      ) : null}
    </div>
  );
}
