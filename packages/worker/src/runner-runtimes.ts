import type { Logger } from '@agentport/core/logger';
import * as S from '@agentport/shared';

const POLL_MS = 500;

export interface QuestionCallbacks {
  request(
    e: { requestId: string; toolUseId: string; questions: S.NativeQuestion[] },
    expiresAt: Date,
  ): Promise<S.RunQuestion>;
  list(): Promise<S.RunQuestion[]>;
  close(reason: string, requestId?: string): Promise<S.RunQuestion[]>;
  expireStale?(): Promise<void>;
}

export interface InstructionCallbacks {
  list(): Promise<Array<{ id: string; body: string }>>;
  markDelivered(id: string): Promise<void>;
}

export function createStreamBlockIds(): (e: S.ChatEvent) => S.ChatEvent {
  const [open, last] = [new Map<string, string>(), new Map<string, string>()];
  let n = 0;
  const next = () => `b${n++}`;
  return (e) => {
    const p = 'parentToolUseId' in e && typeof e.parentToolUseId === 'string' ? e.parentToolUseId : '';
    if (e.type === 'assistant_block_start') {
      const id = next();
      open.set(`${p}:${e.blockIndex}`, id);
      last.set(`${p}:${e.blockIndex}`, id);
      return { ...e, streamBlockId: id };
    }
    if (e.type === 'assistant_block_stop') {
      const id = open.get(`${p}:${e.blockIndex}`);
      open.delete(`${p}:${e.blockIndex}`);
      return id ? { ...e, streamBlockId: id } : e;
    }
    if (e.type !== 'text_delta' && e.type !== 'assistant_text') return e;
    const k = e.blockIndex === undefined ? `legacy:${p}` : `${p}:${e.blockIndex}`;
    const map = e.blockIndex === undefined ? open : last;
    const id = open.get(k) ?? last.get(k) ?? next();
    if (e.type === 'assistant_text') map.delete(k);
    else map.set(k, id);
    return { ...e, streamBlockId: id };
  };
}

export function createQuestionRuntime(
  runId: string,
  cb: QuestionCallbacks | undefined,
  logger: Logger,
  record: (e: S.ChatEvent) => void,
  abort: (msg: string) => void,
) {
  const [pending, sent] = [new Map<string, S.RunQuestion>(), new Set<string>()];
  let [chain, polling] = [Promise.resolve(), undefined as Promise<void> | undefined];
  let [stopped, saw] = [false, false];
  let failure: string | undefined;
  let write: ((cmd: S.SandboxInputCommand) => void) | undefined;
  let expiresAt: Date | undefined;

  const emit = (q: S.RunQuestion) => record({ type: 'question_updated', question: S.publicRunQuestion(q) });
  const fail = (err: unknown, msg: string) => {
    const d = S.errorText(err);
    failure ??= d;
    logger.error({ err, runId }, msg);
    return d;
  };
  const reply = (requestId: string, answers?: Record<string, string>) =>
    write?.({
      type: 'question_response',
      requestId,
      response: answers ? { answers } : { decline: true },
    });
  const enqueue = (op: () => Promise<void>) => {
    chain = chain.then(op).catch((err) => void fail(err, 'question operation failed'));
  };
  const poll = () => {
    if (polling || stopped) return;
    polling = (async () => {
      try {
        while (!stopped && pending.size > 0) {
          await Bun.sleep(POLL_MS);
          if (stopped || !pending.size || !cb) break;
          await cb.expireStale?.().catch((err) => logger.warn({ err }, 'question expire sweep failed'));
          let items: S.RunQuestion[];
          try {
            items = await cb.list();
          } catch (err) {
            stopped = true;
            for (const id of pending.keys()) {
              if (!sent.has(id)) {
                sent.add(id);
                reply(id);
              }
            }
            pending.clear();
            abort(fail(err, 'failed to poll questions'));
            break;
          }
          for (const q of items) {
            if (!pending.has(q.requestId) || q.status === 'pending' || sent.has(q.requestId)) continue;
            sent.add(q.requestId);
            pending.delete(q.requestId);
            reply(q.requestId, q.status === 'answered' && q.answers !== null ? q.answers : undefined);
          }
        }
      } finally {
        polling = undefined;
      }
    })();
  };

  return {
    handle(e: S.ChatEvent) {
      if (e.type === 'question_requested') {
        if (stopped) return true;
        saw = true;
        enqueue(async () => {
          if (!cb || !expiresAt) {
            fail(
              new Error(cb ? 'question runtime is not attached' : 'question store is not configured'),
              'question store unavailable',
            );
            return reply(e.requestId);
          }
          try {
            const q = await cb.request(e, expiresAt);
            pending.set(q.requestId, q);
            emit(q);
            poll();
          } catch (err) {
            fail(err, 'failed to persist a question');
            reply(e.requestId);
          }
        });
        return true;
      }
      if (e.type !== 'question_closed') return false;
      enqueue(async () => {
        if (!cb) return;
        try {
          for (const q of await cb.close('closed', e.requestId)) emit(q);
          pending.delete(e.requestId);
        } catch (err) {
          fail(err, 'failed to close a question');
        }
      });
      return true;
    },
    attach(w: (cmd: S.SandboxInputCommand) => void, deadline: Date) {
      [write, expiresAt] = [w, deadline];
    },
    async settle(reason: string) {
      if (!saw) return;
      stopped = true;
      await chain;
      if (polling) await polling;
      if (!cb) return;
      try {
        for (const q of await cb.close(reason)) emit(q);
        for (const q of await cb.list()) emit(q);
      } catch (err) {
        fail(err, 'failed to settle pending questions');
      }
    },
    error: () => failure,
  };
}

export function createInstructionRuntime(runId: string, cb: InstructionCallbacks | undefined, logger: Logger) {
  const sent = new Set<string>();
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let write: ((cmd: S.SandboxInputCommand) => boolean) | undefined;

  const schedule = () => {
    if (stopped || timer || !cb) return;
    timer = setTimeout(async () => {
      timer = undefined;
      if (stopped) return;
      const items = await cb.list().catch((err) => {
        logger.warn({ err, runId }, 'instruction poll failed');
        return null;
      });
      for (const item of items ?? []) {
        if (stopped || sent.has(item.id)) continue;
        let ok = false;
        try {
          ok = write?.({ type: 'user_message', text: item.body, uuid: crypto.randomUUID() }) ?? false;
        } catch (err) {
          logger.warn({ err, runId, instructionId: item.id }, 'instruction send failed');
          continue;
        }
        if (!ok) {
          logger.warn({ runId, instructionId: item.id }, 'instruction not delivered: session is not accepting input');
          continue;
        }
        sent.add(item.id);
        await cb
          .markDelivered(item.id)
          .catch((err) => logger.warn({ err, runId, instructionId: item.id }, 'instruction delivery mark failed'));
      }
      schedule();
    }, POLL_MS);
    timer.unref();
  };
  return {
    attach(w: (cmd: S.SandboxInputCommand) => boolean) {
      write = w;
      schedule();
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  };
}
