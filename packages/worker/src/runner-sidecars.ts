import {
  type ChatEvent,
  errorText,
  type NativeQuestion,
  publicRunQuestion,
  type QuestionResponse,
  type RunQuestion,
  type SandboxInputCommand,
} from '@agentport/shared';
import type { Logger } from 'pino';

export interface SandboxQuestionCallbacks {
  request(
    event: {
      requestId: string;
      toolUseId: string;
      questions: NativeQuestion[];
    },
    expiresAt: Date,
  ): Promise<RunQuestion>;
  list(): Promise<RunQuestion[]>;
  close(reason: string, requestId?: string): Promise<RunQuestion[]>;
  expireStale?(): Promise<void>;
}

export interface SandboxInstructionCallbacks {
  list(): Promise<Array<{ id: string; body: string }>>;
  markDelivered(id: string): Promise<void>;
}

export interface QuestionHandle {
  settle?: (reason: string) => Promise<void>;
  error?: () => string | undefined;
  persistOverflowed?: () => boolean;
}

const POLL_MS = 500;

export function createQuestionRuntime(input: {
  runId: string;
  callbacks: SandboxQuestionCallbacks | undefined;
  logger: Logger;
  record: (event: ChatEvent) => void;
  abort: (message: string) => void;
}): {
  handle(event: ChatEvent): boolean;
  attach(write: (command: SandboxInputCommand) => void, expiresAt: Date): void;
  settle(reason: string): Promise<void>;
  error(): string | undefined;
} {
  const pending = new Map<string, RunQuestion>();
  const sent = new Set<string>();
  let chain: Promise<void> = Promise.resolve();
  let polling: Promise<void> | undefined;
  let stopped = false;
  let sawQuestions = false;
  let failure: string | undefined;
  let write: ((command: SandboxInputCommand) => void) | undefined;
  let expiresAt: Date | undefined;

  const record = (question: RunQuestion): void => {
    input.record({ type: 'question_updated', question: publicRunQuestion(question) });
  };
  const fail = (err: unknown, message: string): string => {
    const detail = errorText(err);
    failure ??= detail;
    input.logger.error({ err, runId: input.runId }, message);
    return detail;
  };
  const respond = (question: RunQuestion): void => {
    if (sent.has(question.requestId)) return;
    sent.add(question.requestId);
    pending.delete(question.requestId);
    const response: QuestionResponse =
      question.status === 'answered' && question.answers !== null
        ? { answers: question.answers }
        : { decline: true };
    write?.({ type: 'question_response', requestId: question.requestId, response });
  };
  const denyAll = (): void => {
    for (const requestId of [...pending.keys()]) {
      if (sent.has(requestId)) continue;
      sent.add(requestId);
      write?.({ type: 'question_response', requestId, response: { decline: true } });
    }
    pending.clear();
  };
  const startPolling = (): void => {
    if (polling !== undefined || stopped) return;
    polling = (async () => {
      try {
        while (!stopped && pending.size > 0) {
          await new Promise((resolve) => setTimeout(resolve, POLL_MS));
          if (stopped || pending.size === 0 || input.callbacks === undefined) break;
          await input.callbacks.expireStale?.().catch((err) => {
            input.logger.warn({ err }, 'question expire sweep failed');
          });
          let items: RunQuestion[];
          try {
            items = await input.callbacks.list();
          } catch (err) {
            const detail = fail(err, 'failed to poll questions');
            stopped = true;
            denyAll();
            input.abort(detail);
            break;
          }
          for (const item of items) {
            if (pending.has(item.requestId) && item.status !== 'pending') respond(item);
          }
        }
      } finally {
        polling = undefined;
      }
    })();
  };
  const enqueue = (operation: () => Promise<void>): void => {
    chain = chain.then(operation).catch((err: unknown) => {
      fail(err, 'question operation failed');
    });
  };

  return {
    handle(event) {
      if (event.type === 'question_requested') {
        if (stopped) return true;
        sawQuestions = true;
        const { requestId, toolUseId, questions } = event;
        enqueue(async () => {
          const callbacks = input.callbacks;
          if (callbacks === undefined) {
            fail(new Error('question store is not configured'), 'question store unavailable');
            write?.({ type: 'question_response', requestId, response: { decline: true } });
            return;
          }
          try {
            if (expiresAt === undefined) throw new Error('question runtime is not attached');
            const question = await callbacks.request(
              { requestId, toolUseId, questions },
              expiresAt,
            );
            pending.set(question.requestId, question);
            record(question);
            startPolling();
          } catch (err) {
            fail(err, 'failed to persist a question');
            write?.({ type: 'question_response', requestId, response: { decline: true } });
          }
        });
        return true;
      }
      if (event.type === 'question_closed') {
        const { requestId } = event;
        enqueue(async () => {
          if (input.callbacks === undefined) return;
          try {
            for (const question of await input.callbacks.close('closed', requestId)) {
              record(question);
            }
            pending.delete(requestId);
          } catch (err) {
            fail(err, 'failed to close a question');
          }
        });
        return true;
      }
      return false;
    },
    attach(writeCommand, deadline) {
      write = writeCommand;
      expiresAt = deadline;
    },
    async settle(reason) {
      if (!sawQuestions) return;
      stopped = true;
      await chain;
      if (polling !== undefined) await polling;
      if (input.callbacks === undefined) return;
      try {
        for (const question of await input.callbacks.close(reason)) record(question);
        for (const question of await input.callbacks.list()) record(question);
      } catch (err) {
        fail(err, 'failed to settle pending questions');
      }
    },
    error: () => failure,
  };
}

export function createInstructionRuntime(input: {
  runId: string;
  callbacks: SandboxInstructionCallbacks | undefined;
  logger: Logger;
}): {
  attach(write: (command: SandboxInputCommand) => boolean): void;
  stop(): void;
} {
  const sent = new Set<string>();
  let stopped = false;
  let polling = false;
  let timer: NodeJS.Timeout | undefined;
  let write: ((command: SandboxInputCommand) => boolean) | undefined;

  const tick = async (): Promise<void> => {
    if (stopped || polling || input.callbacks === undefined) return;
    polling = true;
    try {
      let items: Array<{ id: string; body: string }>;
      try {
        items = await input.callbacks.list();
      } catch (err) {
        input.logger.warn({ err, runId: input.runId }, 'instruction poll failed');
        return;
      }
      for (const item of items) {
        if (stopped) break;
        if (sent.has(item.id)) continue;
        let delivered = false;
        try {
          delivered =
            write?.({ type: 'user_message', text: item.body, uuid: crypto.randomUUID() }) ?? false;
        } catch (err) {
          input.logger.warn(
            { err, runId: input.runId, instructionId: item.id },
            'instruction send failed',
          );
          continue;
        }
        if (!delivered) {
          input.logger.warn(
            { runId: input.runId, instructionId: item.id },
            'instruction not delivered: session is not accepting input',
          );
          continue;
        }
        sent.add(item.id);
        await input.callbacks.markDelivered(item.id).catch((err: unknown) => {
          input.logger.warn(
            { err, runId: input.runId, instructionId: item.id },
            'instruction delivery mark failed',
          );
        });
      }
    } finally {
      polling = false;
    }
  };

  const schedule = (): void => {
    if (stopped || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void tick().finally(schedule);
    }, POLL_MS);
    timer.unref();
  };

  return {
    attach(activeWrite) {
      if (input.callbacks === undefined) return;
      write = activeWrite;
      schedule();
    },
    stop() {
      stopped = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}
