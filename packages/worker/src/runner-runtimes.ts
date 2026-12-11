import type { Logger } from '@agentport/core/logger';
import { type Database, repo } from '@agentport/db';
import * as S from '@agentport/shared';

const [POLL_MS, R] = [500, repo.runs];

export function createStreamBlockIds(): (e: S.ChatEvent) => S.ChatEvent {
  const [open, last] = [new Map<string, string>(), new Map<string, string>()];
  let n = 0;
  return (e) => {
    const p = 'parentToolUseId' in e && typeof e.parentToolUseId === 'string' ? e.parentToolUseId : '';
    if (e.type === 'assistant_block_start') {
      const [k, id] = [`${p}:${e.blockIndex}`, `b${n++}`];
      open.set(k, id);
      last.set(k, id);
      return { ...e, streamBlockId: id };
    }
    if (e.type === 'assistant_block_stop') {
      const k = `${p}:${e.blockIndex}`;
      const id = open.get(k);
      open.delete(k);
      return id ? { ...e, streamBlockId: id } : e;
    }
    if (e.type !== 'text_delta' && e.type !== 'assistant_text') return e;
    const [k, map] = e.blockIndex === undefined ? [`legacy:${p}`, open] : [`${p}:${e.blockIndex}`, last];
    const id = open.get(k) ?? last.get(k) ?? `b${n++}`;
    if (e.type === 'assistant_text') map.delete(k);
    else map.set(k, id);
    return { ...e, streamBlockId: id };
  };
}

export function createQuestionRuntime(
  db: Database,
  run: { id: string; initiatedBy: string | null; channelId: string | null },
  logger: Logger,
  record: (e: S.ChatEvent) => void,
  abort: (msg: string) => void,
) {
  const runId = run.id;
  const [pending, sent] = [new Set<string>(), new Set<string>()];
  let [chain, polling]: [Promise<void>, Promise<void>?] = [Promise.resolve()];
  let [stopped, saw, failure]: [boolean, boolean, string?] = [false, false];
  let [write, expiresAt]: [((cmd: S.SandboxInputCommand) => void)?, Date?] = [];
  const emit = (q: S.RunQuestion) => record({ type: 'question_updated', question: S.publicRunQuestion(q) });
  const fail = (err: unknown, msg: string) => {
    const d = S.errorText(err);
    failure ??= d;
    logger.error({ err, runId }, msg);
    return d;
  };
  const reply = (requestId: string, answers?: Record<string, string>) => {
    if (sent.has(requestId)) return;
    sent.add(requestId);
    write?.({ type: 'question_response', requestId, response: answers ? { answers } : { decline: true } });
  };
  const enqueue = (msg: string, op: () => Promise<void>) => {
    chain = chain.then(op).catch((err) => void fail(err, msg));
  };
  const poll = () => {
    if (polling || stopped) return;
    polling = (async () => {
      try {
        while (!stopped && pending.size > 0) {
          await Bun.sleep(POLL_MS);
          if (stopped || !pending.size) break;
          await R.expireStaleQuestions(db, { runId }).catch((err) =>
            logger.warn({ err }, 'question expire sweep failed'),
          );
          const items = await R.listQuestions(db, runId).catch((err) => {
            stopped = true;
            for (const id of pending) reply(id);
            pending.clear();
            abort(fail(err, 'failed to poll questions'));
            return null;
          });
          if (!items) break;
          for (const q of items) {
            if (!pending.has(q.requestId) || q.status === 'pending') continue;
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
        enqueue('failed to persist a question', async () => {
          if (!expiresAt) {
            fail(new Error('question runtime is not attached'), 'question store unavailable');
            return reply(e.requestId);
          }
          try {
            const q = await R.createQuestion(db, { runId, ...e, expiresAt });
            if (run.initiatedBy) {
              const link = run.channelId ? `/channels/${run.channelId}` : `/runs/${runId}`;
              const body = e.questions[0]?.question ?? '运行正在等待你的回答';
              const [businessId, sourceId] = [run.initiatedBy, `question:${runId}:${e.requestId}`];
              const note = { businessId, kind: 'question' as const, title: '运行需要你的回答', body, link, sourceId };
              const onErr = (err: unknown) =>
                logger.warn({ err, runId, requestId: e.requestId }, 'question notification failed');
              await repo.notifications.createNotification(db, note).catch(onErr);
            }
            pending.add(q.requestId);
            emit(q);
            poll();
          } catch (err) {
            reply(e.requestId);
            throw err;
          }
        });
        return true;
      }
      if (e.type !== 'question_closed') return false;
      enqueue('failed to close a question', async () => {
        for (const q of await R.closeQuestions(db, runId, 'closed', e.requestId)) emit(q);
        pending.delete(e.requestId);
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
      await polling;
      try {
        for (const q of await R.closeQuestions(db, runId, reason)) emit(q);
        for (const q of await R.listQuestions(db, runId)) emit(q);
      } catch (err) {
        fail(err, 'failed to settle pending questions');
      }
    },
    error: () => failure,
  };
}

export function createInstructionRuntime(db: Database, runId: string, active: boolean, logger: Logger) {
  const sent = new Set<string>();
  let [stopped, timer, write]: [boolean, NodeJS.Timeout?, ((cmd: S.SandboxInputCommand) => boolean)?] = [!active];
  const arm = () => {
    if (!stopped && !timer) (timer = setTimeout(() => void tick(), POLL_MS)).unref();
  };
  const tick = async () => {
    timer = undefined;
    if (stopped) return;
    const onPollErr = (err: unknown) => {
      logger.warn({ err, runId }, 'instruction poll failed');
      return [] as Array<{ id: string; body: string }>;
    };
    for (const { id, body } of await R.listPendingRunInstructions(db, runId).catch(onPollErr)) {
      if (stopped || sent.has(id)) continue;
      let ok = false;
      try {
        ok = write?.({ type: 'user_message', text: body, uuid: crypto.randomUUID() }) ?? false;
      } catch (err) {
        logger.warn({ err, runId, instructionId: id }, 'instruction send failed');
        continue;
      }
      if (!ok) {
        logger.warn({ runId, instructionId: id }, 'instruction not delivered: session is not accepting input');
        continue;
      }
      sent.add(id);
      const onErr = (err: unknown) =>
        logger.warn({ err, runId, instructionId: id }, 'instruction delivery mark failed');
      await R.markRunInstructionDelivered(db, id).catch(onErr);
    }
    arm();
  };
  return {
    attach(w: (cmd: S.SandboxInputCommand) => boolean) {
      write = w;
      arm();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
