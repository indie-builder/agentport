import { isRecord } from '@agentport/core/record';
import { isSafeOpenUrl, type OpenUiAction, type OpenUiToolResult } from '@agentport/shared';
import * as RL from '@openuidev/react-lang';
import { CircleAlert, CircleCheck, RefreshCw } from 'lucide-react';
import * as React from 'react';

import { ErrorState } from '../components/states.js';
import { Button } from '../components/ui/button.js';
import { errorMessage } from '../lib/api.js';
import { DefaultSyncContext, type DefaultSyncEntry } from './components/shared.js';
import { library as openUiLibrary } from './library.js';

type BlockRef = { conversationId: string; messageId: string; blockKey: string };
export interface OpenUiToolCallInput extends BlockRef {
  toolName: string;
  args: Record<string, unknown>;
}
export interface OpenUiStateSaveInput extends BlockRef {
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

type Source = {
  conversationId: string | undefined;
  messageId: string | undefined;
  blockKey: string | undefined;
};
type PendingSave = { state: Record<string, unknown>; source: Source; failed?: true };

const APPROVAL_REQUIRED = '需要批准：';
const HAS_ROOT = /^\s*root\s*=/m;
const hasParsedRoot = (r: RL.ParseResult | null | undefined): r is RL.ParseResult =>
  r?.root != null || r?.rootExpression != null;
const previewParser = RL.createParser(openUiLibrary.toJSONSchema(), openUiLibrary.root);
const isComplete = (s: Source): s is BlockRef => Boolean(s.conversationId && s.messageId && s.blockKey !== undefined);
const srcOf = (p: OpenUiBlockProps): Source => ({
  conversationId: p.conversationId,
  messageId: p.messageId,
  blockKey: p.blockKey,
});
const belongsTo = (a: Source, b: Source) =>
  (a.conversationId === undefined || a.conversationId === b.conversationId) &&
  (a.blockKey === undefined || a.blockKey === b.blockKey) &&
  (a.messageId === undefined || a.messageId === b.messageId);

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  for (const k of Object.keys(ra)) {
    if (ra[k] !== undefined && !deepEqual(ra[k], rb[k])) return false;
  }
  for (const k of Object.keys(rb)) {
    if (rb[k] !== undefined && ra[k] === undefined) return false;
  }
  return true;
}

function mergeHydratedWithDefaults(
  hydrated: Record<string, unknown> | undefined,
  defaults: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!hydrated) return Object.keys(defaults).length ? { ...defaults } : undefined;
  const out: Record<string, unknown> = { ...defaults, ...hydrated };
  for (const [k, hVal] of Object.entries(hydrated)) {
    const dVal = defaults[k];
    if (isRecord(hVal) && isRecord(dVal)) out[k] = { ...dVal, ...hVal };
  }
  return out;
}

export function OpenUiBlock(props: OpenUiBlockProps) {
  const {
    program,
    previousProgram,
    streaming = false,
    initialState,
    messageId,
    conversationId,
    blockKey,
    onToolCall,
  } = props;
  const latest = React.useRef(props);
  latest.current = props;
  const normMsgId = messageId || undefined;

  const [identity, setIdentity] = React.useState<{
    conversationId: string | undefined;
    messageId: string | undefined;
  }>(() => ({ conversationId, messageId: normMsgId }));
  const [rendererKey, setRendererKey] = React.useState(0);
  const [syncEpoch, setSyncEpoch] = React.useState(0);
  const [approvals, setApprovals] = React.useState<Array<{ approvalId: string; toolName: string }>>([]);
  const [approved, setApproved] = React.useState<ReadonlySet<string>>(new Set());
  const [saveError, setSaveError] = React.useState<{
    error: unknown;
    state: Record<string, unknown>;
  } | null>(null);
  const [diagnostics, setDiagnostics] = React.useState<RL.OpenUIError[]>([]);
  const [hydrated, setHydrated] = React.useState(() => initialState);
  const [actionBlocked, setActionBlocked] = React.useState(false);

  const epochRef = React.useRef(0);
  const pendingRef = React.useRef<PendingSave | null>(null);
  const inFlight = React.useRef<Promise<void> | null>(null);
  const interactedRef = React.useRef(false);
  const defaultSyncDepth = React.useRef(0);
  const syncedDefaultsRef = React.useRef<Record<string, unknown>>({});
  const hydratedCommittedRef = React.useRef(false);
  const prevHydratedRef = React.useRef(hydrated);
  const latestState = React.useRef<Record<string, unknown>>(hydrated ?? {});
  const lastSynced = React.useRef(JSON.stringify(hydrated ?? null));
  const declared = React.useRef<Record<string, unknown>>({});
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const mounted = React.useRef(true);
  const flushRef = React.useRef<() => Promise<void>>(() => Promise.resolve());
  const dispatching = React.useRef(false);
  const reported = React.useRef<string | null>(null);
  const clearTimer = React.useCallback(() => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);

  const identityChanged =
    identity.conversationId !== conversationId ||
    (identity.messageId !== undefined && normMsgId !== undefined && identity.messageId !== normMsgId);
  if (identityChanged) {
    setIdentity({ conversationId, messageId: normMsgId });
    setRendererKey((k) => k + 1);
    setHydrated(initialState);
    setApprovals([]);
    setApproved(new Set());
    setDiagnostics([]);
    setSaveError(null);
    setActionBlocked(false);
    epochRef.current += 1;
    clearTimer();
    pendingRef.current = null;
    inFlight.current = null;
    interactedRef.current = false;
    dispatching.current = false;
    reported.current = null;
    declared.current = {};
    syncedDefaultsRef.current = {};
    hydratedCommittedRef.current = false;
    prevHydratedRef.current = initialState;
    latestState.current = initialState ?? {};
    lastSynced.current = JSON.stringify(initialState ?? null);
  } else if (identity.messageId === undefined && normMsgId !== undefined) {
    setIdentity({ conversationId, messageId: normMsgId });
  }

  if (
    !identityChanged &&
    hydrated === undefined &&
    initialState !== undefined &&
    !interactedRef.current &&
    !pendingRef.current &&
    !inFlight.current
  ) {
    setHydrated(initialState);
  }
  if (!identityChanged && prevHydratedRef.current !== hydrated) {
    prevHydratedRef.current = hydrated;
    hydratedCommittedRef.current = false;
    const synced = mergeHydratedWithDefaults(hydrated, syncedDefaultsRef.current);
    latestState.current = synced ?? {};
    lastSynced.current = JSON.stringify(synced ?? null);
  }
  if (actionBlocked && messageId) setActionBlocked(false);
  React.useEffect(() => {
    hydratedCommittedRef.current = true;
    if (hydrated !== undefined) setSyncEpoch((n) => n + 1);
  }, [hydrated, rendererKey]);
  const runDefaultSync = React.useCallback((fn: () => void, entry?: DefaultSyncEntry) => {
    if (entry) {
      const wrapped =
        entry.componentType === undefined
          ? { value: entry.value }
          : { value: entry.value, componentType: entry.componentType };
      if (entry.formName) {
        const prevForm = syncedDefaultsRef.current[entry.formName];
        syncedDefaultsRef.current[entry.formName] = {
          ...(isRecord(prevForm) ? prevForm : {}),
          [entry.name]: wrapped,
        };
      } else {
        syncedDefaultsRef.current[entry.name] = wrapped;
      }
    }
    defaultSyncDepth.current += 1;
    try {
      fn();
    } finally {
      defaultSyncDepth.current -= 1;
    }
  }, []);
  const defaultSyncCtx = React.useMemo(() => ({ runDefaultSync, syncEpoch }), [runDefaultSync, syncEpoch]);
  if (reported.current !== null && reported.current !== program) reported.current = null;

  const flush = React.useCallback((): Promise<void> => {
    clearTimer();
    const p = pendingRef.current;
    if (!p) return inFlight.current ?? Promise.resolve();
    const cur = srcOf(latest.current);
    const same = belongsTo(p.source, cur);
    const target: Source = same
      ? {
          conversationId: p.source.conversationId ?? cur.conversationId,
          messageId: p.source.messageId ?? cur.messageId,
          blockKey: p.source.blockKey ?? cur.blockKey,
        }
      : p.source;
    const save = latest.current.onSaveState;
    if (!isComplete(target) || !save) {
      if (!same || !save) pendingRef.current = null;
      return inFlight.current ?? Promise.resolve();
    }
    if (inFlight.current) {
      pendingRef.current = {
        state: p.state,
        source: target,
        ...(p.failed ? { failed: true } : {}),
      };
      return inFlight.current;
    }
    pendingRef.current = null;
    interactedRef.current = true;
    const epoch = epochRef.current;
    const saving = (async () => {
      try {
        await save({ ...target, state: p.state });
        if (epochRef.current !== epoch) return;
        lastSynced.current = JSON.stringify(p.state);
        if (mounted.current) setSaveError(null);
      } catch (error) {
        if (epochRef.current !== epoch) return;
        if (!pendingRef.current) pendingRef.current = { state: p.state, source: target, failed: true };
        if (mounted.current) setSaveError({ error, state: p.state });
      } finally {
        if (epochRef.current === epoch) {
          inFlight.current = null;
          if (pendingRef.current && !pendingRef.current.failed) void flushRef.current();
        }
      }
    })();
    inFlight.current = saving;
    return saving;
  }, [clearTimer]);
  flushRef.current = flush;

  const drainFlush = React.useCallback(async () => {
    if (pendingRef.current && !pendingRef.current.failed) void flush();
    while (true) {
      if (inFlight.current) {
        await inFlight.current;
        continue;
      }
      if (!pendingRef.current || pendingRef.current.failed) return;
      const next = flush();
      if (!inFlight.current) return;
      await next;
    }
  }, [flush]);

  React.useEffect(() => {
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

  React.useEffect(() => {
    if (conversationId && messageId && blockKey !== undefined) void flush();
  }, [conversationId, messageId, blockKey, flush]);

  const isHydrationSnapshot = (state: Record<string, unknown>): boolean => {
    for (const [k, v] of Object.entries(state)) {
      if (k.startsWith('$')) {
        const hVal = hydrated?.[k];
        if (hydratedCommittedRef.current) {
          const expected = hVal !== undefined ? hVal : declared.current[k];
          if (!deepEqual(v, expected)) return false;
        } else if (!deepEqual(v, hVal) && !deepEqual(v, declared.current[k])) {
          return false;
        }
        continue;
      }
      const hVal = hydrated?.[k];
      const dVal = syncedDefaultsRef.current[k];
      const merged = isRecord(hVal) && isRecord(dVal) ? { ...dVal, ...hVal } : hVal !== undefined ? hVal : dVal;
      if (!deepEqual(v, hVal) && !deepEqual(v, merged)) return false;
    }
    return true;
  };

  const handleState = (state: Record<string, unknown>) => {
    latestState.current = state;
    if (defaultSyncDepth.current > 0 || (!interactedRef.current && isHydrationSnapshot(state))) {
      if (!pendingRef.current && !inFlight.current) {
        lastSynced.current = JSON.stringify(state);
        return;
      }
      if (pendingRef.current && !pendingRef.current.failed) {
        pendingRef.current = { state, source: pendingRef.current.source };
      }
      return;
    }
    interactedRef.current = true;
    if (!inFlight.current && JSON.stringify(state) === lastSynced.current) {
      clearTimer();
      if (pendingRef.current && !pendingRef.current.failed) pendingRef.current = null;
      return;
    }
    pendingRef.current = { state, source: srcOf(latest.current) };
    clearTimer();
    timer.current = setTimeout(() => void flush(), 400);
  };

  const callTool = React.useCallback(async (params: { name: string; arguments?: Record<string, unknown> }) => {
    const src = srcOf(latest.current);
    const handler = latest.current.onToolCall;
    if (!isComplete(src) || !handler) throw new Error('这一轮界面还没保存，暂时无法查询数据；请等本轮结束后重试');
    const epoch = epochRef.current;
    const res = await handler({ ...src, toolName: params.name, args: params.arguments ?? {} });
    if (epochRef.current !== epoch) return { isError: true, content: [{ type: 'text', text: '会话已切换' }] };
    if (res.status === 'ok') return { content: [], structuredContent: res.data };
    if (res.status === 'approval_required') {
      setApproved((p) => (p.has(res.approvalId) ? new Set([...p].filter((id) => id !== res.approvalId)) : p));
      setApprovals((p) =>
        p.some((x) => x.approvalId === res.approvalId)
          ? p
          : [...p, { approvalId: res.approvalId, toolName: params.name }],
      );
      throw new Error(`${APPROVAL_REQUIRED}${params.name}`);
    }
    return { isError: true, content: [{ type: 'text', text: res.error }] };
  }, []);

  const toolProvider = React.useMemo<RL.McpClientLike | null>(
    () => (onToolCall && conversationId && messageId && blockKey !== undefined ? { callTool } : null),
    [onToolCall, conversationId, messageId, blockKey, callTool],
  );

  const effectiveProgram = React.useMemo(() => {
    const trimmed = program.trim();
    if (!streaming || !previousProgram || !trimmed) return program;
    try {
      const parsed = HAS_ROOT.test(program) ? previewParser.parse(trimmed) : null;
      const needsMerge = !hasParsedRoot(parsed) || parsed.meta.unresolved.length > 0;
      return needsMerge ? RL.mergeStatements(previousProgram.trim(), trimmed, 'root') : program;
    } catch {
      return program;
    }
  }, [program, streaming, previousProgram]);

  const handleAction = (e: {
    type: string;
    params: Record<string, unknown>;
    humanFriendlyMessage: string;
    formState?: Record<string, unknown>;
    formName?: string;
  }) => {
    const params = (e.params ?? {}) as Record<string, unknown>;
    if (e.type === 'open_url') {
      if (typeof params.url === 'string' && isSafeOpenUrl(params.url))
        window.open(params.url, '_blank', 'noopener,noreferrer');
      return;
    }
    if (e.type === 'continue_conversation' && e.humanFriendlyMessage && (!messageId || blockKey === undefined)) {
      if (latest.current.onAction) setActionBlocked(true);
      return;
    }
    if (
      e.type !== 'continue_conversation' ||
      !e.humanFriendlyMessage ||
      !messageId ||
      blockKey === undefined ||
      dispatching.current
    )
      return;
    let formState = e.formState;
    if (e.formName) {
      const extra = Object.entries({ ...declared.current, ...latestState.current }).filter(
        ([k]) => k.startsWith('$') && (formState === undefined || !(k in formState)),
      );
      if (extra.length) formState = { ...formState, ...Object.fromEntries(extra) };
    }
    const payload: OpenUiAction = {
      type: 'continue_conversation',
      params,
      message: e.humanFriendlyMessage,
      ...(params.context === undefined ? {} : { context: params.context }),
      ...(formState === undefined ? {} : { formState }),
      ...(e.formName === undefined ? {} : { formName: e.formName }),
      messageId,
      blockKey,
    };
    if ((!pendingRef.current || pendingRef.current.failed) && !inFlight.current) {
      latest.current.onAction?.(payload);
      return;
    }
    const epoch = epochRef.current;
    dispatching.current = true;
    void drainFlush().finally(() => {
      if (epochRef.current !== epoch) return;
      dispatching.current = false;
      if (mounted.current) latest.current.onAction?.(payload);
    });
  };

  const unpersistedInteractive = !streaming && !messageId && Boolean(props.onAction);

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <DefaultSyncContext.Provider value={defaultSyncCtx}>
        <RL.Renderer.Root
          key={rendererKey}
          response={effectiveProgram}
          library={openUiLibrary}
          isStreaming={streaming}
          publishObservability={false}
          queryLoader={false}
          {...(hydrated ? { initialState: hydrated } : {})}
          {...(toolProvider ? { toolProvider } : {})}
          onStateUpdate={handleState}
          onParseResult={(result: RL.ParseResult | null) => {
            declared.current = result?.stateDeclarations ?? {};
            if (streaming || !latest.current.onInvalid || hasParsedRoot(result) || reported.current === program) return;
            reported.current = program;
            latest.current.onInvalid(program);
          }}
          onError={(errs) =>
            setDiagnostics(
              errs.filter(
                (e) =>
                  e.severity !== 'warning' &&
                  e.source !== 'query' &&
                  !(e.source === 'mutation' && e.message.includes(APPROVAL_REQUIRED)),
              ),
            )
          }
          onAction={handleAction}
        >
          <RL.Renderer.DefaultContent />
          <RL.Renderer.QueryLoading>
            <p className="text-xs text-muted-foreground" role="status">
              正在查询数据…
            </p>
          </RL.Renderer.QueryLoading>
          <RL.Renderer.QueryError>
            <QueryFailure />
          </RL.Renderer.QueryError>
          {approvals.length > 0 ? (
            <ApprovalEntry
              approvals={approvals}
              approved={approved}
              {...(conversationId === undefined ? {} : { conversationId })}
              onApprove={async (approvalId) => {
                if (!latest.current.onApprove) return;
                const epoch = epochRef.current;
                await latest.current.onApprove({ conversationId: conversationId ?? '', approvalId });
                if (epochRef.current === epoch && mounted.current) setApproved((p) => new Set(p).add(approvalId));
              }}
            />
          ) : null}
          {diagnostics.length > 0 ? (
            <AlertBanner tone="danger" title="这段界面有内容没有显示出来" errors={diagnostics} />
          ) : null}
        </RL.Renderer.Root>
      </DefaultSyncContext.Provider>
      {unpersistedInteractive ? (
        <p
          role={actionBlocked ? 'alert' : 'status'}
          className={`text-xs ${actionBlocked ? 'text-warning' : 'text-muted-foreground'}`}
        >
          {actionBlocked
            ? '这一轮界面还没保存，刚才的操作没有提交；请等待连接恢复或刷新会话后重试。'
            : '这一轮界面还没保存，暂时无法提交操作；请等待连接恢复或刷新会话后重试。'}
        </p>
      ) : null}
      {saveError ? (
        <ErrorState
          error={saveError.error}
          title="界面状态没有保存"
          onRetry={() => {
            if (!pendingRef.current || pendingRef.current.failed)
              pendingRef.current = { state: saveError.state, source: srcOf(latest.current) };
            void flush();
          }}
        />
      ) : null}
    </div>
  );
}

function AlertBanner({
  tone,
  title,
  errors,
  action,
}: {
  tone: 'warning' | 'danger';
  title?: string;
  errors: RL.OpenUIError[];
  action?: React.ReactNode;
}) {
  return (
    <div
      role="alert"
      className={`flex items-start gap-2 rounded-card border border-line ${tone === 'danger' ? 'bg-danger-soft' : 'bg-chip'} px-3 py-2 text-xs text-fg`}
    >
      <CircleAlert
        className={`mt-0.5 size-3.5 shrink-0 ${tone === 'danger' ? 'text-danger' : 'text-warning'}`}
        aria-hidden="true"
      />
      <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        {title ? <p className="font-medium">{title}</p> : null}
        {errors.map((e) => (
          <p key={`${e.source}-${e.statementId ?? ''}-${e.code}-${e.message}`}>{e.message}</p>
        ))}
      </div>
      {action}
    </div>
  );
}

function QueryFailure() {
  const { errors, isLoading, retry } = RL.useRendererQuery();
  const visible = errors.filter((e) => !e.message.includes(APPROVAL_REQUIRED));
  if (!visible.length) return null;
  return (
    <AlertBanner
      tone="warning"
      errors={visible}
      action={
        <Button variant="outline" size="sm" className="shrink-0" disabled={isLoading} onClick={retry}>
          <RefreshCw className="size-3.5" aria-hidden="true" />
          重试
        </Button>
      }
    />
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
  const [failure, setFailure] = React.useState<string | null>(null);
  const { errors: queryErrors, isLoading: queryLoading, retry: retryQueries } = RL.useRendererQuery();
  return (
    <div className="flex flex-col gap-2">
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {approvals.map(({ approvalId, toolName }) => {
          const done = approved.has(approvalId);
          const hasPendingQuery =
            done &&
            queryErrors.some((e) => e.message.includes(APPROVAL_REQUIRED) && (!e.toolName || e.toolName === toolName));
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
                  ? hasPendingQuery
                    ? '已批准；请点击「重新查询」获取数据，或重新点击原操作。'
                    : '已批准；本次调用不会自动重放，请重试查询或重新点击原操作。'
                  : '需要批准后才能调用。批准后请重试查询或重新点击原操作；本次调用不会自动重放。'}{' '}
                <span className="text-muted-foreground">批准在本会话内有效，8 小时后需重新批准。</span>
              </div>
              {done ? (
                hasPendingQuery ? (
                  <Button
                    variant="outline"
                    size="sm"
                    className="shrink-0"
                    disabled={queryLoading}
                    onClick={retryQueries}
                  >
                    <RefreshCw className="size-3.5" aria-hidden="true" />
                    重新查询
                  </Button>
                ) : null
              ) : (
                <Button
                  size="sm"
                  disabled={!conversationId}
                  pendingAnnouncement={`正在批准 ${toolName}`}
                  data-agent-confirm={`批准工具 ${toolName} 在本会话内调用（8 小时内有效）`}
                  onClick={async () => {
                    setFailure(null);
                    try {
                      await onApprove(approvalId);
                    } catch (err: unknown) {
                      setFailure(errorMessage(err));
                    }
                  }}
                >
                  {(s) => (
                    <>
                      <span data-show="idle" hidden={s.pending}>
                        批准 {toolName}
                      </span>
                      <span data-show="pending" hidden={!s.pending}>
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
