import type { RunFailure } from '@agentport/core';
import {
  type ChatEvent,
  RUN_PERSISTED_MAX_BYTES,
  RUN_PERSISTED_MAX_EVENTS,
  RUN_TRANSIENT_MAX_BYTES,
  RUN_TRANSIENT_MAX_EVENTS,
  redactChatEvent,
  redactSecrets,
  SUPERVISOR_INPUT_MAX_BYTES,
  type TerminalRunStatus,
} from '@agentport/shared';
import type { Logger } from 'pino';

export const PERSIST_OVERFLOW_MESSAGE = '完整输出超过保存上限，已保存部分结果';
export const STDERR_KEEP_CHARS = 16 * 1024;

const PERSISTABLE_TYPES = new Set<ChatEvent['type']>([
  'assistant_text',
  'tool_start',
  'tool_input',
  'tool_result',
  'session_forked',
]);

function createStreamBlockIds(): (event: ChatEvent) => ChatEvent {
  const open = new Map<string, string>();
  const lastOpen = new Map<string, string>();
  let issued = 0;
  const next = (): string => `b${issued++}`;
  const slot = (parent: string | undefined, blockIndex: number) => `${parent ?? ''}:${blockIndex}`;

  const handleText = (
    event: Extract<ChatEvent, { type: 'text_delta' | 'assistant_text' }>,
    parent: string | undefined,
  ): ChatEvent => {
    if (event.blockIndex === undefined) {
      const key = `legacy:${parent ?? ''}`;
      const id = open.get(key) ?? next();
      if (event.type === 'assistant_text') open.delete(key);
      else open.set(key, id);
      return { ...event, streamBlockId: id };
    }
    const key = slot(parent, event.blockIndex);
    const id = open.get(key) ?? lastOpen.get(key) ?? next();
    if (event.type === 'assistant_text') lastOpen.delete(key);
    else lastOpen.set(key, id);
    return { ...event, streamBlockId: id };
  };

  const handlers: {
    [K in ChatEvent['type']]?: (
      event: Extract<ChatEvent, { type: K }>,
      parent: string | undefined,
    ) => ChatEvent;
  } = {
    assistant_block_start: (event, parent) => {
      const id = next();
      const key = slot(parent, event.blockIndex);
      open.set(key, id);
      lastOpen.set(key, id);
      return { ...event, streamBlockId: id };
    },
    assistant_block_stop: (event, parent) => {
      const key = slot(parent, event.blockIndex);
      const id = open.get(key);
      if (id !== undefined) open.delete(key);
      return { ...event, ...(id === undefined ? {} : { streamBlockId: id }) };
    },
    text_delta: handleText,
    assistant_text: handleText,
  };

  return (event) => {
    const parent =
      'parentToolUseId' in event && typeof event.parentToolUseId === 'string'
        ? event.parentToolUseId
        : undefined;
    const handler = handlers[event.type] as
      | ((e: ChatEvent, parent: string | undefined) => ChatEvent)
      | undefined;
    return handler ? handler(event, parent) : event;
  };
}

export interface StderrTap {
  text: string;
  dropped: number;
}

export function appendStderr(tap: StderrTap, chunk: string): void {
  tap.text += chunk;
  const excess = tap.text.length - STDERR_KEEP_CHARS;
  if (excess > 0) {
    tap.dropped += excess;
    tap.text = tap.text.slice(excess);
  }
}

export function stderrExcerpt(tap: StderrTap, max: number): string {
  const body = redactSecrets(tap.text.slice(-max).trim());
  if (!body) return '';
  return tap.dropped > 0 || tap.text.length > max ? `[…stderr truncated]\n${body}` : body;
}

interface ReportedRunFinish {
  status?: TerminalRunStatus | undefined;
  costUsd?: number | undefined;
  turns?: number | undefined;
  error?: string | undefined;
  failureKind?: RunFailure['reason'] | undefined;
  sessionId?: string | undefined;
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
}

function createBudgetTracker(
  maxEvents: number,
  maxBytes: number,
  onOverflow: (count: number, bytes: number) => void,
) {
  let count = 0;
  let bytes = 0;
  let overflowed = false;
  return {
    isOverflowed: () => overflowed,
    tryAccept: (event: ChatEvent): boolean => {
      if (overflowed) return false;
      const eventBytes = Buffer.byteLength(JSON.stringify(event));
      if (count >= maxEvents || bytes + eventBytes > maxBytes) {
        overflowed = true;
        onOverflow(count, bytes);
        return false;
      }
      count += 1;
      bytes += eventBytes;
      return true;
    },
  };
}

export function createRunnerEventRecorder(input: {
  runId: string;
  logger: Logger;
  publish: (event: ChatEvent) => void;
  handleQuestion: (event: ChatEvent) => boolean;
  onFinished: () => void;
}) {
  const events: ChatEvent[] = [];
  const reported: ReportedRunFinish = {};
  const assignStreamBlockId = createStreamBlockIds();

  const persisted = createBudgetTracker(
    RUN_PERSISTED_MAX_EVENTS,
    RUN_PERSISTED_MAX_BYTES,
    (count, bytes) => {
      input.logger.warn(
        { runId: input.runId, events: count, persistedBytes: bytes },
        'sandbox persisted event stream overflowed',
      );
      events.push({ type: 'error', message: PERSIST_OVERFLOW_MESSAGE });
      input.publish({ type: 'replay_truncated', reason: 'budget' });
    },
  );
  const transient = createBudgetTracker(
    RUN_TRANSIENT_MAX_EVENTS,
    RUN_TRANSIENT_MAX_BYTES,
    (count, bytes) => {
      input.logger.warn(
        { runId: input.runId, events: count, eventBytes: bytes },
        'sandbox event stream overflowed',
      );
      input.publish({ type: 'replay_truncated', reason: 'budget' });
    },
  );

  const acceptPersisted = (publicEvent: ChatEvent): void => {
    if (!persisted.tryAccept(publicEvent)) return;
    events.push(publicEvent);
    input.publish(publicEvent);
  };

  const onEvent = (parsed: ChatEvent): void => {
    if (Buffer.byteLength(JSON.stringify(parsed)) > SUPERVISOR_INPUT_MAX_BYTES) {
      input.logger.warn(
        { runId: input.runId },
        'sandbox event line exceeded the 8MiB cap, dropped',
      );
      return;
    }
    const event = assignStreamBlockId(parsed);
    if (input.handleQuestion(event)) return;

    const publicEvent = redactChatEvent(event);
    if (publicEvent.type === 'run_finished') {
      input.onFinished();
      Object.assign(reported, {
        status: publicEvent.status,
        costUsd: publicEvent.costUsd,
        turns: publicEvent.turns,
        error: publicEvent.error,
        failureKind: publicEvent.failureKind,
        sessionId: publicEvent.sessionId,
        inputTokens: publicEvent.inputTokens,
        outputTokens: publicEvent.outputTokens,
      });
      return;
    }
    if (PERSISTABLE_TYPES.has(publicEvent.type)) acceptPersisted(publicEvent);
    else if (transient.tryAccept(publicEvent)) input.publish(publicEvent);
  };

  return {
    events,
    reported,
    acceptPersisted,
    onEvent,
    persistOverflowed: persisted.isOverflowed,
    metadata: () => ({
      ...(reported.costUsd === undefined ? {} : { costUsd: reported.costUsd }),
      ...(reported.turns === undefined ? {} : { turns: reported.turns }),
      ...(reported.sessionId === undefined ? {} : { sessionId: reported.sessionId }),
      ...(reported.inputTokens === undefined ? {} : { inputTokens: reported.inputTokens }),
      ...(reported.outputTokens === undefined ? {} : { outputTokens: reported.outputTokens }),
    }),
  };
}
