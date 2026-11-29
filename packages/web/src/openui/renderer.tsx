import { isSafeOpenUrl, type OpenUiAction, type OpenUiToolResult } from '@agentport/shared';
import {
  createParser,
  type McpClientLike,
  mergeStatements,
  type OpenUIError,
  type ParseResult,
  Renderer,
  useRendererQuery,
} from '@openuidev/react-lang';
import { CircleAlert, CircleCheck, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ErrorState } from '../components/states.js';
import { Button } from '../components/ui/button.js';
import { errorMessage } from '../lib/api.js';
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

interface Source {
  conversationId: string | undefined;
  messageId: string | undefined;
  blockKey: string | undefined;
}

interface PendingSave {
  state: Record<string, unknown>;
  source: Source;
  failed?: true;
}

/** 审批未完成时库会把同一次调用记成 Mutation 失败；这类文案不当作真实失败。 */
const APPROVAL_REQUIRED = '需要批准：';
const HAS_ROOT = /^\s*root\s*=/m;
const previewParser = createParser(openUiLibrary.toJSONSchema(), openUiLibrary.root);

function belongsTo(pending: Source, current: Source): boolean {
  return (
    (pending.conversationId === undefined || pending.conversationId === current.conversationId) &&
    (pending.blockKey === undefined || pending.blockKey === current.blockKey) &&
    (pending.messageId === undefined || pending.messageId === current.messageId)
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
}: OpenUiBlockProps) {
  const invalidRef = useRef(onInvalid);
  invalidRef.current = onInvalid;
  const actionRef = useRef(onAction);
  actionRef.current = onAction;
  const toolCallRef = useRef(onToolCall);
  toolCallRef.current = onToolCall;
  const saveRef = useRef(onSaveState);
  saveRef.current = onSaveState;
  const approveRef = useRef(onApprove);
  approveRef.current = onApprove;

  const source = useRef<Source>({ conversationId, messageId, blockKey });
  source.current = { conversationId, messageId, blockKey };
  const [approvals, setApprovals] = useState<Array<{ approvalId: string; toolName: string }>>([]);
  const [approved, setApproved] = useState<ReadonlySet<string>>(new Set());
  const [saveError, setSaveError] = useState<{
    error: unknown;
    state: Record<string, unknown>;
  } | null>(null);

  const [hydratedInitialState] = useState(() => initialState);
  const pendingState = useRef<PendingSave | null>(null);
  const inFlight = useRef<Promise<void> | null>(null);
  const initialStateKey = useMemo(() => JSON.stringify(initialState ?? null), [initialState]);
  const latestState = useRef<Record<string, unknown>>(hydratedInitialState ?? {});
  const lastSyncedJson = useRef(JSON.stringify(hydratedInitialState ?? null));
  const prevInitialStateKey = useRef(initialStateKey);
  if (prevInitialStateKey.current !== initialStateKey) {
    prevInitialStateKey.current = initialStateKey;
    if (pendingState.current === null && inFlight.current === null) {
      lastSyncedJson.current = initialStateKey;
      latestState.current = initialState ?? {};
    }
  }
  const declaredBindings = useRef<Record<string, unknown>>({});
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mounted = useRef(true);
  const flushRef = useRef<() => Promise<void>>(() => Promise.resolve());
  const dispatchingAction = useRef(false);

  const sendState = useCallback((state: Record<string, unknown>, target: Source): Promise<void> => {
    if (
      !target.conversationId ||
      !target.messageId ||
      target.blockKey === undefined ||
      !saveRef.current
    )
      return Promise.resolve();
    const save = saveRef.current;
    const saving = (async () => {
      try {
        await save({
          conversationId: target.conversationId as string,
          messageId: target.messageId as string,
          blockKey: target.blockKey as string,
          state,
        });
        lastSyncedJson.current = JSON.stringify(state);
        if (mounted.current) setSaveError(null);
      } catch (error) {
        if (pendingState.current === null)
          pendingState.current = { state, source: target, failed: true };
        if (mounted.current) setSaveError({ error, state });
      } finally {
        inFlight.current = null;
        if (pendingState.current !== null && !pendingState.current.failed) void flushRef.current();
      }
    })();
    inFlight.current = saving;
    return saving;
  }, []);

  const flush = useCallback((): Promise<void> => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    const pending = pendingState.current;
    if (pending === null) return inFlight.current ?? Promise.resolve();
    const current = source.current;
    const sameSource = belongsTo(pending.source, current);
    const target: Source = sameSource
      ? {
          conversationId: pending.source.conversationId ?? current.conversationId,
          messageId: pending.source.messageId ?? current.messageId,
          blockKey: pending.source.blockKey ?? current.blockKey,
        }
      : pending.source;
    if (!target.conversationId || !target.messageId || target.blockKey === undefined) {
      if (!sameSource) pendingState.current = null;
      return inFlight.current ?? Promise.resolve();
    }
    if (!saveRef.current) {
      pendingState.current = null;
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
    return sendState(pending.state, target);
  }, [sendState]);
  flushRef.current = flush;

  const drainFlush = useCallback(async (): Promise<void> => {
    if (pendingState.current !== null && !pendingState.current.failed) {
      void flush();
    }
    while (true) {
      if (inFlight.current !== null) {
        await inFlight.current;
        continue;
      }
      if (pendingState.current === null || pendingState.current.failed) return;
      const next = flush();
      if (inFlight.current === null) return;
      await next;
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
    if (inFlight.current === null && JSON.stringify(state) === lastSyncedJson.current) {
      if (timer.current !== null) {
        clearTimeout(timer.current);
        timer.current = null;
      }
      if (pendingState.current !== null && !pendingState.current.failed) {
        pendingState.current = null;
      }
      return;
    }
    pendingState.current = { state, source: { ...source.current } };
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => void flush(), 400);
  };

  const callTool = useCallback(
    async (params: { name: string; arguments?: Record<string, unknown> }) => {
      const { conversationId: conversation, messageId: message, blockKey: key } = source.current;
      const handler = toolCallRef.current;
      if (!conversation || !message || key === undefined || !handler) {
        throw new Error('这一轮界面还没保存，暂时无法查询数据；请等本轮结束后重试');
      }
      const result = await handler({
        conversationId: conversation,
        messageId: message,
        blockKey: key,
        toolName: params.name,
        args: params.arguments ?? {},
      });
      if (result.status === 'ok') {
        return { content: [], structuredContent: result.data };
      }
      if (result.status === 'approval_required') {
        setApproved((previous) => {
          if (!previous.has(result.approvalId)) return previous;
          const next = new Set(previous);
          next.delete(result.approvalId);
          return next;
        });
        setApprovals((previous) =>
          previous.some((item) => item.approvalId === result.approvalId)
            ? previous
            : [...previous, { approvalId: result.approvalId, toolName: params.name }],
        );
        throw new Error(`${APPROVAL_REQUIRED}${params.name}`);
      }
      return {
        isError: true,
        content: [{ type: 'text', text: result.error }],
      };
    },
    [],
  );

  const toolProvider = useMemo<McpClientLike | null>(() => {
    if (!onToolCall || !conversationId || !messageId || blockKey === undefined) return null;
    return { callTool };
  }, [onToolCall, conversationId, messageId, blockKey, callTool]);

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
      if (!needsMerge) return program;
      return mergeStatements(previousProgram.trim(), trimmed, 'root');
    } catch {
      return program;
    }
  }, [program, streaming, previousProgram]);

  const settled = !streaming;
  const [diagnostics, setDiagnostics] = useState<OpenUIError[]>([]);

  const reported = useRef<string | null>(null);
  if (reported.current !== null && reported.current !== program) reported.current = null;

  const handleParseResult = (result: ParseResult | null) => {
    declaredBindings.current = result?.stateDeclarations ?? {};
    if (!settled || !invalidRef.current) return;
    if (result != null && result.root != null) return;
    if (reported.current === program) return;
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
      const url = params.url;
      if (typeof url === 'string' && isSafeOpenUrl(url)) {
        window.open(url, '_blank', 'noopener,noreferrer');
      }
      return;
    }
    if (event.type !== 'continue_conversation') return;
    if (!event.humanFriendlyMessage) return;
    if (!messageId || blockKey === undefined) return;
    let formState = event.formState;
    if (event.formName) {
      const mergedBindings: Record<string, unknown> = {
        ...declaredBindings.current,
        ...latestState.current,
      };
      const extraBindings = Object.entries(mergedBindings).filter(
        ([key]) => key.startsWith('$') && (formState === undefined || !(key in formState)),
      );
      if (extraBindings.length > 0) {
        formState = {
          ...(formState ?? {}),
          ...Object.fromEntries(extraBindings),
        };
      }
    }
    const payload: OpenUiAction = {
      type: 'continue_conversation',
      params,
      message: event.humanFriendlyMessage,
      ...(params.context === undefined ? {} : { context: params.context }),
      ...(formState === undefined ? {} : { formState }),
      ...(event.formName === undefined ? {} : { formName: event.formName }),
      messageId,
      blockKey,
    };
    if (
      (pendingState.current === null || pendingState.current.failed) &&
      inFlight.current === null
    ) {
      if (dispatchingAction.current) return;
      actionRef.current?.(payload);
      return;
    }
    if (dispatchingAction.current) return;
    dispatchingAction.current = true;
    void drainFlush().finally(() => {
      dispatchingAction.current = false;
      if (!mounted.current) return;
      actionRef.current?.(payload);
    });
  };

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Renderer.Root
        response={effectiveProgram}
        library={openUiLibrary}
        isStreaming={streaming}
        publishObservability={false}
        queryLoader={false}
        {...(hydratedInitialState ? { initialState: hydratedInitialState } : {})}
        {...(toolProvider ? { toolProvider } : {})}
        onStateUpdate={handleState}
        onParseResult={handleParseResult}
        onError={handleError}
        onAction={handleAction}
      >
        <Renderer.DefaultContent />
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
      {saveError ? (
        <ErrorState
          error={saveError.error}
          title="界面状态没有保存"
          onRetry={() => {
            if (pendingState.current === null || pendingState.current.failed) {
              pendingState.current = { state: saveError.state, source: { ...source.current } };
            }
            void flush();
          }}
        />
      ) : null}
    </div>
  );
}

function QueryFailure() {
  const { errors, isLoading, retry } = useRendererQuery();
  return (
    <div
      role="alert"
      className="flex items-start gap-2 rounded-card border border-line bg-chip px-3 py-2 text-xs text-fg"
    >
      <CircleAlert className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />
      <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        {errors.map((error) => (
          <p key={`${error.statementId ?? ''}-${error.code}-${error.message}`}>{error.message}</p>
        ))}
      </div>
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
    </div>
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
          return (
            <li
              key={approvalId}
              className="flex flex-wrap items-center gap-2 rounded-card border border-line bg-chip px-3 py-2 text-xs text-fg"
            >
              {done ? (
                <CircleCheck className="size-3.5 shrink-0 text-success" aria-hidden="true" />
              ) : (
                <CircleAlert className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
              )}
              <div className="min-w-0 flex-1 basis-48 [overflow-wrap:anywhere]">
                工具 <code className="font-mono">{toolName}</code>{' '}
                {done
                  ? '已批准；本次调用不会自动重放，请重试查询或重新点击原操作。'
                  : '需要批准后才能调用。批准后请重试查询或重新点击原操作；本次调用不会自动重放。'}{' '}
                <span className="text-muted-foreground">
                  批准在本会话内有效，8 小时后需重新批准。
                </span>
              </div>
              {done ? null : (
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
              )}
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

function Diagnostics({ errors }: { errors: OpenUIError[] }) {
  return (
    <div
      role="alert"
      className="flex items-start gap-2 rounded-card border border-line bg-danger-soft px-3 py-2 text-xs text-fg"
    >
      <CircleAlert className="mt-0.5 size-3.5 shrink-0 text-danger" aria-hidden="true" />
      <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <p className="font-medium">这段界面有内容没有显示出来</p>
        {errors.map((error) => (
          <p key={`${error.source}-${error.statementId ?? ''}-${error.code}-${error.message}`}>
            {error.message}
          </p>
        ))}
      </div>
    </div>
  );
}
