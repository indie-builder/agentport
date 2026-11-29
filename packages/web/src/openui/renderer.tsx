import { isSafeOpenUrl, type OpenUiAction, type OpenUiToolResult } from '@agentport/shared';
import {
  createParser,
  type McpClientLike,
  mergeStatements,
  type OpenUIError,
  type ParseResult,
  Renderer,
  ToolNotFoundError,
  useRendererQuery,
} from '@openuidev/react-lang';
import { CircleAlert, CircleCheck, RefreshCw } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ErrorState } from '../components/states.js';
import { Button } from '../components/ui/button.js';
import { ApiError, errorMessage } from '../lib/api.js';
import { cn } from '../lib/cn.js';
import { library as openUiLibrary } from './library.js';

export interface OpenUiToolCallInput {
  conversationId: string;
  messageId: string;
  blockKey: string;
  toolName: string;
  args: Record<string, unknown>;
}
export interface OpenUiStateSaveInput {
  conversationId: string;
  messageId: string;
  blockKey: string;
  state: Record<string, unknown>;
}
export interface OpenUiApprovalInput {
  conversationId: string;
  approvalId: string;
}

const APPROVAL_REQUIRED = '需要批准：';
const HAS_ROOT = /^\s*root\s*=/m;
const previewParser = createParser(openUiLibrary.toJSONSchema(), openUiLibrary.root);

type Source = {
  conversationId?: string | undefined;
  messageId?: string | undefined;
  blockKey?: string | undefined;
};
type PendingSave = { state: Record<string, unknown>; source: Source; failed?: true };

const belongsTo = (a: Source, b: Source) =>
  (a.conversationId === undefined || a.conversationId === b.conversationId) &&
  (a.blockKey === undefined || a.blockKey === b.blockKey) &&
  (a.messageId === undefined || a.messageId === b.messageId);

function useOpenUiBlockSync({
  conversationId,
  messageId,
  blockKey,
  initialState,
  onToolCall,
  onSaveState,
  onApprovalRequired,
}: {
  conversationId?: string | undefined;
  messageId?: string | undefined;
  blockKey?: string | undefined;
  initialState?: Record<string, unknown> | undefined;
  onToolCall?: ((input: OpenUiToolCallInput) => Promise<OpenUiToolResult>) | undefined;
  onSaveState?: ((input: OpenUiStateSaveInput) => Promise<unknown>) | undefined;
  onApprovalRequired: (approvalId: string, toolName: string) => void;
}) {
  const refs = useRef({ onToolCall, onSaveState, onApprovalRequired });
  refs.current = { onToolCall, onSaveState, onApprovalRequired };
  const source = useRef<Source>({ conversationId, messageId, blockKey });
  source.current = { conversationId, messageId, blockKey };

  const [saveError, setSaveError] = useState<{
    error: unknown;
    state: Record<string, unknown>;
  } | null>(null);
  const pendingState = useRef<PendingSave | null>(null);
  const initialKey = JSON.stringify(initialState ?? null);
  const latestState = useRef<Record<string, unknown>>(initialState ?? {});
  const prevInitialKey = useRef(initialKey);
  if (prevInitialKey.current !== initialKey) {
    prevInitialKey.current = initialKey;
    latestState.current = initialState ?? {};
  }

  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlight = useRef<Promise<void> | null>(null);
  const mounted = useRef(true);
  const flushRef = useRef<() => Promise<void>>(() => Promise.resolve());

  const flush = useCallback((): Promise<void> => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    const pending = pendingState.current;
    if (pending === null) return inFlight.current ?? Promise.resolve();
    const current = source.current;
    if (!belongsTo(pending.source, current) || !refs.current.onSaveState) {
      pendingState.current = null;
      return inFlight.current ?? Promise.resolve();
    }
    const target: Source = {
      conversationId: pending.source.conversationId ?? current.conversationId,
      messageId: pending.source.messageId ?? current.messageId,
      blockKey: pending.source.blockKey ?? current.blockKey,
    };
    if (!target.conversationId || !target.messageId || target.blockKey === undefined) {
      return inFlight.current ?? Promise.resolve();
    }
    if (inFlight.current !== null) {
      pendingState.current = {
        state: pending.state,
        source: target,
        ...(pending.failed ? { failed: true } : {}),
      };
      return inFlight.current;
    }
    pendingState.current = null;
    const saving = (async () => {
      try {
        await refs.current.onSaveState?.({
          conversationId: target.conversationId as string,
          messageId: target.messageId as string,
          blockKey: target.blockKey as string,
          state: pending.state,
        });
        if (mounted.current) setSaveError(null);
      } catch (error) {
        if (pendingState.current === null)
          pendingState.current = { state: pending.state, source: target, failed: true };
        if (mounted.current) setSaveError({ error, state: pending.state });
      } finally {
        inFlight.current = null;
        if (pendingState.current !== null && !pendingState.current.failed) void flushRef.current();
      }
    })();
    inFlight.current = saving;
    return saving;
  }, []);
  flushRef.current = flush;

  const drainFlush = useCallback(async () => {
    if (pendingState.current !== null && !pendingState.current.failed) void flush();
    while (
      inFlight.current !== null ||
      (pendingState.current !== null && !pendingState.current.failed)
    ) {
      if (inFlight.current !== null) await inFlight.current;
      else {
        const next = flush();
        if (inFlight.current === null) break;
        await next;
      }
    }
  }, [flush]);

  useEffect(() => {
    mounted.current = true;
    const onHidden = () => {
      if (document.visibilityState === 'hidden') void flush();
    };
    document.addEventListener('visibilitychange', onHidden);
    return () => {
      mounted.current = false;
      document.removeEventListener('visibilitychange', onHidden);
      void flush();
    };
  }, [flush]);

  useEffect(() => {
    if (conversationId && messageId && blockKey !== undefined) void flush();
  }, [conversationId, messageId, blockKey, flush]);

  const handleState = (state: Record<string, unknown>) => {
    latestState.current = state;
    pendingState.current = { state, source: { ...source.current } };
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => void flush(), 400);
  };

  const retrySave = () => {
    if (!saveError) return;
    if (pendingState.current === null || pendingState.current.failed) {
      pendingState.current = { state: saveError.state, source: { ...source.current } };
    }
    void flush();
  };

  const callTool = useCallback(
    async (params: { name: string; arguments?: Record<string, unknown> }) => {
      const { conversationId: cid, messageId: mid, blockKey: key } = source.current;
      const handler = refs.current.onToolCall;
      if (!cid || !mid || key === undefined || !handler) {
        throw new Error('这一轮界面还没保存，暂时无法查询数据；请等本轮结束后重试');
      }
      let result: OpenUiToolResult;
      try {
        result = await handler({
          conversationId: cid,
          messageId: mid,
          blockKey: key,
          toolName: params.name,
          args: params.arguments ?? {},
        });
      } catch (error) {
        if (error instanceof ApiError && error.code === 'NOT_FOUND')
          throw new ToolNotFoundError(params.name);
        throw error;
      }
      if (result.status === 'ok') return { content: [], structuredContent: result.data };
      if (result.status === 'approval_required') {
        refs.current.onApprovalRequired(result.approvalId, params.name);
        throw new Error(`${APPROVAL_REQUIRED}${params.name}`);
      }
      return { isError: true, content: [{ type: 'text', text: result.error }] };
    },
    [],
  );

  const toolProvider = useMemo<McpClientLike | null>(
    () =>
      onToolCall && conversationId && messageId && blockKey !== undefined ? { callTool } : null,
    [onToolCall, conversationId, messageId, blockKey, callTool],
  );

  return {
    latestState,
    saveError,
    handleState,
    retrySave,
    drainFlush,
    isIdle: () =>
      (pendingState.current === null || pendingState.current.failed) && inFlight.current === null,
    toolProvider,
  };
}

function RendererAlert({
  tone,
  children,
  action,
}: {
  tone: 'warning' | 'danger';
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div
      role="alert"
      className={cn(
        'flex items-start gap-2 rounded-card border border-line px-3 py-2 text-xs text-fg',
        tone === 'danger' ? 'bg-danger-soft' : 'bg-chip',
      )}
    >
      <CircleAlert
        className={cn(
          'mt-0.5 size-3.5 shrink-0',
          tone === 'danger' ? 'text-danger' : 'text-warning',
        )}
        aria-hidden="true"
      />
      <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">{children}</div>
      {action}
    </div>
  );
}

function QueryFailure() {
  const { errors, isLoading, retry } = useRendererQuery();
  return (
    <RendererAlert
      tone="warning"
      action={
        <Button
          variant="outline"
          size="sm"
          className="shrink-0"
          disabled={isLoading || errors.length === 0}
          onClick={retry}
        >
          <RefreshCw className="size-3.5" aria-hidden="true" />
          重试
        </Button>
      }
    >
      {errors.map((error) => (
        <p key={`${error.statementId ?? ''}-${error.code}-${error.message}`}>{error.message}</p>
      ))}
    </RendererAlert>
  );
}

function ApprovalEntry({
  approvals,
  approved,
  conversationId,
  onApprove,
}: {
  approvals: Array<{ approvalId: string; toolName: string }>;
  approved: ReadonlySet<string>;
  conversationId?: string;
  onApprove: (approvalId: string) => Promise<void>;
}) {
  const [failure, setFailure] = useState<string | null>(null);
  return (
    <div className="flex flex-col gap-2">
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {approvals.map(({ approvalId, toolName }) => {
          const done = approved.has(approvalId);
          const Icon = done ? CircleCheck : CircleAlert;
          return (
            <li
              key={approvalId}
              className="flex flex-wrap items-center gap-2 rounded-card border border-line bg-chip px-3 py-2 text-xs text-fg"
            >
              <Icon
                className={cn('size-3.5 shrink-0', done ? 'text-success' : 'text-warning')}
                aria-hidden="true"
              />
              <div className="min-w-0 flex-1 basis-48 [overflow-wrap:anywhere]">
                工具 <code className="font-mono">{toolName}</code>{' '}
                {done
                  ? '已批准；本次调用不会自动重放，请重试查询或重新点击原操作。'
                  : '需要批准后才能调用。批准后请重试查询或重新点击原操作；本次调用不会自动重放。'}{' '}
                <span className="text-muted-foreground">
                  批准在本会话内有效，8 小时后需重新批准。
                </span>
              </div>
              {!done ? (
                <Button
                  size="sm"
                  disabled={!conversationId}
                  pendingAnnouncement={`正在批准 ${toolName}`}
                  data-agent-confirm={`批准工具 ${toolName} 在本会话内调用（8 小时内有效）`}
                  onClick={async () => {
                    setFailure(null);
                    try {
                      await onApprove(approvalId);
                    } catch (error: unknown) {
                      setFailure(errorMessage(error));
                    }
                  }}
                >
                  {(state) => (
                    <>
                      <span data-show="idle" hidden={state.pending}>
                        批准 {toolName}
                      </span>
                      <span data-show="pending" hidden={!state.pending}>
                        批准中…
                      </span>
                    </>
                  )}
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
      {failure ? (
        <p role="alert" className="text-xs text-danger">
          {failure}
        </p>
      ) : null}
    </div>
  );
}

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
}: {
  program: string;
  previousProgram?: string | undefined;
  streaming?: boolean | undefined;
  initialState?: Record<string, unknown> | undefined;
  onAction?: ((action: OpenUiAction) => void) | undefined;
  onInvalid?: ((program: string) => void) | undefined;
  messageId?: string | undefined;
  conversationId?: string | undefined;
  blockKey?: string | undefined;
  onToolCall?: ((input: OpenUiToolCallInput) => Promise<OpenUiToolResult>) | undefined;
  onSaveState?: ((input: OpenUiStateSaveInput) => Promise<unknown>) | undefined;
  onApprove?: ((input: OpenUiApprovalInput) => Promise<unknown>) | undefined;
}) {
  const callbacks = useRef({ onInvalid, onAction, onApprove });
  callbacks.current = { onInvalid, onAction, onApprove };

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
      setApproved((prev) => {
        if (!prev.has(approvalId)) return prev;
        const next = new Set(prev);
        next.delete(approvalId);
        return next;
      });
      setApprovals((prev) =>
        prev.some((item) => item.approvalId === approvalId)
          ? prev
          : [...prev, { approvalId, toolName }],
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
    if (
      streaming ||
      !callbacks.current.onInvalid ||
      result?.root != null ||
      reported.current === program
    )
      return;
    reported.current = program;
    callbacks.current.onInvalid(program);
  };

  const handleError = (errors: OpenUIError[]) => {
    setDiagnostics(
      errors.filter(
        (e) =>
          e.severity !== 'warning' &&
          e.source !== 'query' &&
          !(e.source === 'mutation' && e.message.includes(APPROVAL_REQUIRED)),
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
      const merged: Record<string, unknown> = {
        ...declaredBindings.current,
        ...sync.latestState.current,
      };
      const extra = Object.entries(merged).filter(
        ([key]) => key.startsWith('$') && (formState === undefined || !(key in formState)),
      );
      if (extra.length > 0) formState = { ...(formState ?? {}), ...Object.fromEntries(extra) };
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

    if (sync.isIdle()) callbacks.current.onAction?.(payload);
    else void sync.drainFlush().finally(() => callbacks.current.onAction?.(payload));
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
              if (!callbacks.current.onApprove) return;
              await callbacks.current.onApprove({
                conversationId: conversationId ?? '',
                approvalId,
              });
              setApproved((prev) => new Set(prev).add(approvalId));
            }}
          />
        ) : null}
        {diagnostics.length > 0 ? (
          <RendererAlert tone="danger">
            <p className="font-medium">这段界面有内容没有显示出来</p>
            {diagnostics.map((error) => (
              <p key={`${error.source}-${error.statementId ?? ''}-${error.code}-${error.message}`}>
                {error.message}
              </p>
            ))}
          </RendererAlert>
        ) : null}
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
