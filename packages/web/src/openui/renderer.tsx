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
export type OpenUiToolCallInput = BlockRef & { toolName: string; args: Record<string, unknown> };
export type OpenUiStateSaveInput = BlockRef & { state: Record<string, unknown> };
export type OpenUiApprovalInput = { conversationId: string; approvalId: string };
type OpenUiBlockProps = {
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
};
type Source = { conversationId: string | undefined; messageId: string | undefined; blockKey: string | undefined };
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
  if (Array.isArray(a) || Array.isArray(b))
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  const [ra, rb] = [a as Record<string, unknown>, b as Record<string, unknown>];
  return (
    Object.keys(ra).every((k) => ra[k] === undefined || deepEqual(ra[k], rb[k])) &&
    Object.keys(rb).every((k) => rb[k] === undefined || ra[k] !== undefined)
  );
}

function mergeHydratedWithDefaults(hydrated: Record<string, unknown> | undefined, defaults: Record<string, unknown>) {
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
  const normMsgId = messageId || undefined;

  const [identity, setIdentity] = React.useState(() => ({ conversationId, messageId: normMsgId }));
  const [rendererKey, setRendererKey] = React.useState(0);
  const [syncEpoch, setSyncEpoch] = React.useState(0);
  const [approvals, setApprovals] = React.useState<Array<{ approvalId: string; toolName: string }>>([]);
  const [approved, setApproved] = React.useState<ReadonlySet<string>>(new Set());
  const [saveError, setSaveError] = React.useState<{ error: unknown; state: Record<string, unknown> } | null>(null);
  const [diagnostics, setDiagnostics] = React.useState<RL.OpenUIError[]>([]);
  const [hydrated, setHydrated] = React.useState(() => initialState);
  const [actionBlocked, setActionBlocked] = React.useState(false);

  const refs = React.useRef({
    props,
    epoch: 0,
    pending: null as PendingSave | null,
    inFlight: null as Promise<void> | null,
    interacted: false,
    syncDepth: 0,
    defaults: {} as Record<string, unknown>,
    committed: false,
    prevHydrated: hydrated,
    latestState: (hydrated ?? {}) as Record<string, unknown>,
    lastSynced: (hydrated ?? null) as Record<string, unknown> | null,
    declared: {} as Record<string, unknown>,
    timer: null as ReturnType<typeof setTimeout> | null,
    mounted: true,
    flush: () => Promise.resolve(),
    dispatching: false,
    reported: null as string | null,
  });
  const appliedRendererKey = React.useRef(0);
  const clearTimer = React.useCallback(() => {
    if (refs.current.timer !== null) {
      clearTimeout(refs.current.timer);
      refs.current.timer = null;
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
  } else if (identity.messageId === undefined && normMsgId !== undefined) {
    setIdentity({ conversationId, messageId: normMsgId });
  }
  if (actionBlocked && messageId) setActionBlocked(false);

  React.useLayoutEffect(() => {
    if (appliedRendererKey.current === rendererKey) return;
    appliedRendererKey.current = rendererKey;
    clearTimer();
    Object.assign(refs.current, {
      epoch: refs.current.epoch + 1,
      pending: null,
      inFlight: null,
      interacted: false,
      dispatching: false,
      reported: null,
      declared: {},
      defaults: {},
      committed: false,
      prevHydrated: hydrated,
      latestState: hydrated ?? {},
      lastSynced: hydrated ?? null,
    });
  }, [rendererKey, hydrated, clearTimer]);

  React.useLayoutEffect(() => {
    const s = refs.current;
    if (hydrated === undefined && initialState !== undefined && !s.interacted && !s.pending && !s.inFlight)
      setHydrated(initialState);
  }, [hydrated, initialState, rendererKey]);

  React.useLayoutEffect(() => {
    const s = refs.current;
    if (s.prevHydrated === hydrated) return;
    s.prevHydrated = hydrated;
    s.committed = false;
    const synced = mergeHydratedWithDefaults(hydrated, s.defaults);
    s.latestState = synced ?? {};
    s.lastSynced = synced ?? null;
  }, [hydrated, rendererKey]);

  React.useLayoutEffect(() => {
    if (refs.current.reported !== null && refs.current.reported !== program) refs.current.reported = null;
  }, [program]);

  React.useEffect(() => {
    refs.current.committed = true;
    if (hydrated !== undefined) setSyncEpoch((n) => n + 1);
  }, [hydrated, rendererKey]);

  const runDefaultSync = React.useCallback((fn: () => void, entry?: DefaultSyncEntry) => {
    if (entry) {
      const wrapped =
        entry.componentType === undefined
          ? { value: entry.value }
          : { value: entry.value, componentType: entry.componentType };
      const prev = entry.formName ? refs.current.defaults[entry.formName] : undefined;
      if (entry.formName)
        refs.current.defaults[entry.formName] = { ...(isRecord(prev) ? prev : {}), [entry.name]: wrapped };
      else refs.current.defaults[entry.name] = wrapped;
    }
    refs.current.syncDepth += 1;
    try {
      fn();
    } finally {
      refs.current.syncDepth -= 1;
    }
  }, []);
  const defaultSyncCtx = React.useMemo(() => ({ runDefaultSync, syncEpoch }), [runDefaultSync, syncEpoch]);

  const flush = React.useCallback((): Promise<void> => {
    clearTimer();
    const s = refs.current;
    const p = s.pending;
    if (!p) return s.inFlight ?? Promise.resolve();
    const cur = srcOf(s.props);
    const same = belongsTo(p.source, cur);
    const target: Source = same
      ? {
          conversationId: p.source.conversationId ?? cur.conversationId,
          messageId: p.source.messageId ?? cur.messageId,
          blockKey: p.source.blockKey ?? cur.blockKey,
        }
      : p.source;
    const save = s.props.onSaveState;
    if (!isComplete(target) || !save) {
      if (!same || !save) s.pending = null;
      return s.inFlight ?? Promise.resolve();
    }
    if (s.inFlight) {
      s.pending = { state: p.state, source: target, ...(p.failed ? { failed: true } : {}) };
      return s.inFlight;
    }
    s.pending = null;
    s.interacted = true;
    const epoch = s.epoch;
    const saving = (async () => {
      try {
        await save({ ...target, state: p.state });
        if (s.epoch !== epoch) return;
        s.lastSynced = p.state;
        if (s.mounted) setSaveError(null);
      } catch (error) {
        if (s.epoch !== epoch) return;
        if (!s.pending) s.pending = { state: p.state, source: target, failed: true };
        if (s.mounted) setSaveError({ error, state: p.state });
      } finally {
        if (s.epoch === epoch) {
          s.inFlight = null;
          if (s.pending && !s.pending.failed) void s.flush();
        }
      }
    })();
    s.inFlight = saving;
    return saving;
  }, [clearTimer]);

  React.useLayoutEffect(() => {
    refs.current.props = props;
    refs.current.flush = flush;
  });

  const drainFlush = React.useCallback(async () => {
    const s = refs.current;
    while (true) {
      const p = s.inFlight ?? (s.pending && !s.pending.failed ? flush() : null);
      if (!s.inFlight) return;
      await p;
    }
  }, [flush]);

  React.useEffect(() => {
    const s = refs.current;
    s.mounted = true;
    const onHidden = () => document.visibilityState === 'hidden' && void flush();
    document.addEventListener('visibilitychange', onHidden);
    return () => {
      s.mounted = false;
      document.removeEventListener('visibilitychange', onHidden);
      void flush();
    };
  }, [flush]);

  React.useEffect(() => {
    if (conversationId && messageId && blockKey !== undefined) void flush();
  }, [conversationId, messageId, blockKey, flush]);

  const isHydrationSnapshot = (state: Record<string, unknown>) => {
    const s = refs.current;
    return Object.entries(state).every(([k, v]) => {
      const hVal = hydrated?.[k];
      if (k.startsWith('$'))
        return s.committed
          ? deepEqual(v, hVal !== undefined ? hVal : s.declared[k])
          : deepEqual(v, hVal) || deepEqual(v, s.declared[k]);
      const dVal = s.defaults[k];
      const merged = isRecord(hVal) && isRecord(dVal) ? { ...dVal, ...hVal } : hVal !== undefined ? hVal : dVal;
      return deepEqual(v, hVal) || deepEqual(v, merged);
    });
  };

  const handleState = (state: Record<string, unknown>) => {
    const s = refs.current;
    s.latestState = state;
    if (s.syncDepth > 0 || (!s.interacted && isHydrationSnapshot(state))) {
      if (!s.pending && !s.inFlight) s.lastSynced = state;
      else if (s.pending && !s.pending.failed) s.pending = { state, source: s.pending.source };
      return;
    }
    s.interacted = true;
    if (!s.inFlight && deepEqual(state, s.lastSynced)) {
      clearTimer();
      if (s.pending && !s.pending.failed) s.pending = null;
      return;
    }
    s.pending = { state, source: srcOf(s.props) };
    clearTimer();
    s.timer = setTimeout(() => void flush(), 400);
  };

  const callTool = React.useCallback(async (params: { name: string; arguments?: Record<string, unknown> }) => {
    const s = refs.current;
    const src = srcOf(s.props);
    const handler = s.props.onToolCall;
    if (!isComplete(src) || !handler) throw new Error('这一轮界面还没保存，暂时无法查询数据；请等本轮结束后重试');
    const epoch = s.epoch;
    const res = await handler({ ...src, toolName: params.name, args: params.arguments ?? {} });
    if (s.epoch !== epoch) return { isError: true, content: [{ type: 'text', text: '会话已切换' }] };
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

  const deferredProgram = React.useDeferredValue(program);
  const activeProgram = streaming ? deferredProgram : program;

  const effectiveProgram = React.useMemo(() => {
    const trimmed = activeProgram.trim();
    if (!streaming || !previousProgram || !trimmed) return activeProgram;
    try {
      const parsed = HAS_ROOT.test(activeProgram) ? previewParser.parse(trimmed) : null;
      return !hasParsedRoot(parsed) || parsed.meta.unresolved.length > 0
        ? RL.mergeStatements(previousProgram.trim(), trimmed, 'root')
        : activeProgram;
    } catch {
      return activeProgram;
    }
  }, [activeProgram, streaming, previousProgram]);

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
    if (e.type !== 'continue_conversation' || !e.humanFriendlyMessage) return;
    const s = refs.current;
    if (!messageId || blockKey === undefined) {
      if (s.props.onAction) setActionBlocked(true);
      return;
    }
    if (s.dispatching) return;
    let formState = e.formState;
    if (e.formName) {
      const extra = Object.entries({ ...s.declared, ...s.latestState }).filter(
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
    if ((!s.pending || s.pending.failed) && !s.inFlight) {
      s.props.onAction?.(payload);
      return;
    }
    const epoch = s.epoch;
    s.dispatching = true;
    void drainFlush().finally(() => {
      if (refs.current.epoch !== epoch) return;
      refs.current.dispatching = false;
      if (refs.current.mounted) refs.current.props.onAction?.(payload);
    });
  };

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
            const s = refs.current;
            s.declared = result?.stateDeclarations ?? {};
            if (streaming || !s.props.onInvalid || hasParsedRoot(result) || s.reported === program) return;
            s.reported = program;
            s.props.onInvalid(program);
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
                const s = refs.current;
                if (!s.props.onApprove) return;
                const epoch = s.epoch;
                await s.props.onApprove({ conversationId: conversationId ?? '', approvalId });
                if (refs.current.epoch === epoch && refs.current.mounted)
                  setApproved((p) => new Set(p).add(approvalId));
              }}
            />
          ) : null}
          {diagnostics.length > 0 ? (
            <AlertBanner tone="danger" title="这段界面有内容没有显示出来" errors={diagnostics} />
          ) : null}
        </RL.Renderer.Root>
      </DefaultSyncContext.Provider>
      {!streaming && !messageId && Boolean(props.onAction) ? (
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
            const s = refs.current;
            if (!s.pending || s.pending.failed) s.pending = { state: saveError.state, source: srcOf(s.props) };
            void flush();
          }}
        />
      ) : null}
    </div>
  );
}

const RetryButton = (p: { disabled: boolean; onClick: () => void; label: string }) => (
  <Button variant="outline" size="sm" className="shrink-0" disabled={p.disabled} onClick={p.onClick}>
    <RefreshCw className="size-3.5" aria-hidden="true" />
    {p.label}
  </Button>
);

function AlertBanner(p: {
  tone: 'warning' | 'danger';
  title?: string;
  errors: RL.OpenUIError[];
  action?: React.ReactNode;
}) {
  return (
    <div
      role="alert"
      className={`flex items-start gap-2 rounded-card border border-line ${p.tone === 'danger' ? 'bg-danger-soft' : 'bg-chip'} px-3 py-2 text-xs text-fg`}
    >
      <CircleAlert
        className={`mt-0.5 size-3.5 shrink-0 ${p.tone === 'danger' ? 'text-danger' : 'text-warning'}`}
        aria-hidden="true"
      />
      <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        {p.title ? <p className="font-medium">{p.title}</p> : null}
        {p.errors.map((e) => (
          <p key={`${e.source}-${e.statementId ?? ''}-${e.code}-${e.message}`}>{e.message}</p>
        ))}
      </div>
      {p.action}
    </div>
  );
}

function QueryFailure() {
  const { errors, isLoading, retry } = RL.useRendererQuery();
  const visible = errors.filter((e) => !e.message.includes(APPROVAL_REQUIRED));
  return visible.length ? (
    <AlertBanner
      tone="warning"
      errors={visible}
      action={<RetryButton disabled={isLoading} onClick={retry} label="重试" />}
    />
  ) : null;
}

function ApprovalEntry(p: {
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
        {p.approvals.map(({ approvalId, toolName }) => {
          const done = p.approved.has(approvalId);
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
                  <RetryButton disabled={queryLoading} onClick={retryQueries} label="重新查询" />
                ) : null
              ) : (
                <Button
                  size="sm"
                  disabled={!p.conversationId}
                  pendingAnnouncement={`正在批准 ${toolName}`}
                  data-agent-confirm={`批准工具 ${toolName} 在本会话内调用（8 小时内有效）`}
                  onClick={async () => {
                    setFailure(null);
                    try {
                      await p.onApprove(approvalId);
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
