import type { OpenUiToolResult } from '@agentport/shared';
import { type McpClientLike, ToolNotFoundError } from '@openuidev/react-lang';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError } from '../lib/api.js';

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

export const APPROVAL_REQUIRED = '需要批准：';

type Source = {
  conversationId: string | undefined;
  messageId: string | undefined;
  blockKey: string | undefined;
};
type PendingSave = { state: Record<string, unknown>; source: Source; failed?: true };

const belongsTo = (a: Source, b: Source) =>
  (a.conversationId === undefined || a.conversationId === b.conversationId) &&
  (a.blockKey === undefined || a.blockKey === b.blockKey) &&
  (a.messageId === undefined || a.messageId === b.messageId);

export function useOpenUiBlockSync({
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
  const toolCallRef = useRef(onToolCall);
  toolCallRef.current = onToolCall;
  const saveRef = useRef(onSaveState);
  saveRef.current = onSaveState;
  const approvalRef = useRef(onApprovalRequired);
  approvalRef.current = onApprovalRequired;
  const source = useRef<Source>({ conversationId, messageId, blockKey });
  source.current = { conversationId, messageId, blockKey };

  const [saveError, setSaveError] = useState<{
    error: unknown;
    state: Record<string, unknown>;
  } | null>(null);
  const pendingState = useRef<PendingSave | null>(null);
  const initialStateKey = JSON.stringify(initialState ?? null);
  const latestState = useRef<Record<string, unknown>>(initialState ?? {});
  const prevInitialStateKey = useRef(initialStateKey);
  if (prevInitialStateKey.current !== initialStateKey) {
    prevInitialStateKey.current = initialStateKey;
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
    if (!belongsTo(pending.source, current) || !saveRef.current) {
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
        await saveRef.current?.({
          conversationId: target.conversationId as string,
          messageId: target.messageId as string,
          blockKey: target.blockKey as string,
          state: pending.state,
        });
        if (mounted.current) setSaveError(null);
      } catch (error) {
        if (pendingState.current === null) {
          pendingState.current = { state: pending.state, source: target, failed: true };
        }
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
      const handler = toolCallRef.current;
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
        if (error instanceof ApiError && error.code === 'NOT_FOUND') {
          throw new ToolNotFoundError(params.name);
        }
        throw error;
      }
      if (result.status === 'ok') return { content: [], structuredContent: result.data };
      if (result.status === 'approval_required') {
        approvalRef.current(result.approvalId, params.name);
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
