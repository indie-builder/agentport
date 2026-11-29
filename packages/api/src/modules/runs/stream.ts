import { fail, notFound } from '@agentport/core';
import { repo } from '@agentport/db';
import {
  type ChannelRole,
  type ChatEvent,
  isTerminalRunStatus,
  publicRunQuestion,
  STREAM_INTERRUPTED_MESSAGE,
  wireFailureKind,
} from '@agentport/shared';
import type { SSEStreamingApi } from 'hono/streaming';
import type { Logger } from 'pino';
import { auditOk, authorizeObject, requireUser } from '../../http/access.js';
import { actorOf, type RequestContext } from '../../http/context.js';
import { serializeDates } from '../../http/route-helpers.js';
import { isRunCancelRequested, subscribeRun } from '../../queue/producer.js';
import { enforceContentPolicy } from '../security/policy-gate.js';

export const RUN_MISSING = '运行记录不存在，可能已被清理；请刷新运行列表';
export const toRunItem = (run: repo.runs.RunListItem) => serializeDates(run);
export const toRunDetail = (
  detail: NonNullable<Awaited<ReturnType<typeof repo.runs.getRunDetail>>>,
) => ({
  ...detail,
  run: serializeDates(detail.run),
});

type TerminalRun = Pick<
  NonNullable<Awaited<ReturnType<typeof repo.chat.getRun>>>,
  'status' | 'costUsd' | 'turns' | 'error' | 'errorKind'
>;

export function terminalRunEvent(run: TerminalRun): ChatEvent | null {
  if (!isTerminalRunStatus(run.status)) return null;
  return {
    type: 'run_finished',
    status: run.status,
    ...(run.costUsd !== null ? { costUsd: Number(run.costUsd) } : {}),
    ...(run.turns !== null ? { turns: run.turns } : {}),
    ...(run.error !== null ? { error: run.error } : {}),
    ...(run.errorKind === null ? {} : { failureKind: wireFailureKind(run.errorKind) }),
  };
}

export const writeChatEvent = (stream: SSEStreamingApi, event: ChatEvent) =>
  stream.writeSSE({ data: JSON.stringify(event) });

const authorizePrivateRun = (
  context: RequestContext,
  run: { id: string; initiatedBy: string | null },
  permissionId:
    | 'runs.read'
    | 'runs.approve'
    | 'runs.cancel'
    | 'runs.export'
    | 'runs.feedback'
    | 'runs.questions.answer',
) =>
  authorizeObject(
    context,
    permissionId,
    { objectId: run.id, createdBy: run.initiatedBy, privateContent: true },
    RUN_MISSING,
    'run',
  );

export async function authorizeRun(
  context: RequestContext,
  runId: string,
  permissionId:
    | 'runs.read'
    | 'runs.approve'
    | 'runs.cancel'
    | 'runs.export'
    | 'runs.feedback'
    | 'runs.questions.answer',
) {
  const run = await repo.chat.getRun(context.db, runId);
  if (!run || run.channelId !== null) notFound('run');
  await authorizePrivateRun(context, run, permissionId);
  return run;
}

export async function authorizeRunFeedback(
  context: RequestContext,
  runId: string,
  permissionId: 'runs.read' | 'runs.feedback',
): Promise<{
  run: NonNullable<Awaited<ReturnType<typeof repo.chat.getRun>>>;
  channelRole: ChannelRole | null;
}> {
  const run = await repo.chat.getRun(context.db, runId);
  if (!run) notFound('run', RUN_MISSING);
  if (run.channelId === null) {
    await authorizePrivateRun(context, run, permissionId);
    return { run, channelRole: null };
  }
  const access = await repo.channelControl.getChannelRunForMember(
    context.db,
    requireUser(context).businessId,
    run.channelId,
    run.id,
  );
  if (!access) notFound('run', RUN_MISSING);
  if (permissionId === 'runs.feedback' && access.role === 'viewer')
    fail('FORBIDDEN', '当前频道角色无权验收');
  return { run, channelRole: access.role };
}

export async function answerRunQuestion(
  context: RequestContext,
  runId: string,
  requestId: string,
  body: Parameters<typeof repo.questions.respondToQuestion>[3],
): Promise<ReturnType<typeof publicRunQuestion>> {
  if (await isRunCancelRequested(runId)) fail('CONFLICT', '运行正在停止，无法回答这次提问');
  const sourceId = `question:${runId}:${requestId}`;
  const missingMsg = '这次提问不存在，可能已失效；请刷新后重试';
  if ('answers' in body) {
    const [run, questions] = await Promise.all([
      repo.chat.getRun(context.db, runId),
      repo.questions.listQuestions(context.db, runId),
    ]);
    const question = questions.find((item) => item.requestId === requestId);
    if (run === null || question === undefined) fail('NOT_FOUND', missingMsg);
    const answers = repo.questions.buildQuestionAnswers(question.questions, body);
    const originalTexts = question.questions.map((item) => answers[item.question] ?? '');
    const [first, ...rest] = originalTexts;
    if (first !== undefined) {
      body = (
        await enforceContentPolicy({
          db: context.db,
          log: context.log,
          requestId: context.requestId,
          actor: actorOf(context),
          anthropicBaseUrl: context.config.ANTHROPIC_BASE_URL,
          agentId: run.agentId,
          runId,
          origin: 'question',
          sourceKind: 'run_prompt',
          sourceId,
          texts: [first, ...rest],
          payload: (texts) => ({
            data: texts.some((t, i) => t !== originalTexts[i])
              ? {
                  ...body,
                  choices: {},
                  answers: Object.fromEntries(texts.map((t, i) => [String(i), t])),
                }
              : body,
            binding: { runId, requestId, answers },
          }),
        })
      ).payload;
    }
  }
  const question = await repo.questions.respondToQuestion(context.db, runId, requestId, body);
  if (!question) fail('NOT_FOUND', missingMsg);
  await repo.notifications
    .markBySource(context.db, 'question', sourceId)
    .catch((err: unknown) =>
      context.log.warn({ err, runId, requestId }, 'question notification mark-read failed'),
    );
  await auditOk(context, 'agent.run.question.responded', runId, {
    requestId,
    status: question.status,
  });
  return publicRunQuestion(question);
}

type RelayLoadResult<TRun extends TerminalRun> =
  | { kind: 'run'; run: TRun }
  | { kind: 'unavailable'; reason: 'missing' | 'forbidden' };

export async function relayRunEvents<TRun extends TerminalRun>(opts: {
  stream: SSEStreamingApi;
  signal: AbortSignal;
  runId: string;
  initialRun: TRun;
  domain: {
    load: () => Promise<RelayLoadResult<TRun>>;
    writeUnavailable: (reason: 'missing' | 'forbidden') => Promise<void>;
    guard?: () => Promise<'ok' | 'forbidden' | 'error'>;
    labels: {
      recheckFailed: string;
      writeFailed: string;
      subscribeFailed: string;
      guardFailed?: string;
    };
  };
  log: Logger;
}): Promise<void> {
  const { stream, signal, runId, initialRun, domain, log } = opts;
  await stream.write('retry: 3000\n\n');
  let resolveClosed!: () => void;
  const ended = new Promise<void>((r) => {
    resolveClosed = r;
  });
  let [closed, finishing] = [false, false];
  let recheckTimer: ReturnType<typeof setTimeout> | undefined;
  const subscriptionAbort = new AbortController();
  let subscription: { close: () => void } | undefined;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    resolveClosed();
    signal.removeEventListener('abort', cleanup);
    if (recheckTimer !== undefined) clearTimeout(recheckTimer);
    subscriptionAbort.abort();
    subscription?.close();
  };
  const finish = () => {
    cleanup();
    void stream.close();
  };
  const finishWith = async (fn: () => Promise<void>) => {
    finishing = true;
    await fn();
    finish();
  };
  const writeTerminal = (event: NonNullable<ReturnType<typeof terminalRunEvent>>) =>
    finishWith(async () => {
      try {
        await writeChatEvent(stream, { type: 'replay_truncated', reason: 'terminal_missing' });
        await writeChatEvent(stream, event);
      } catch (err) {
        log.error({ err, runId }, domain.labels.writeFailed);
      }
    });
  const scheduleRecheck = () => {
    if (closed || finishing) return;
    recheckTimer = setTimeout(() => {
      recheckTimer = undefined;
      void recheck();
    }, 2000);
  };
  const recheck = async () => {
    let current: RelayLoadResult<TRun>;
    try {
      current = await domain.load();
    } catch {
      log.warn({ runId }, domain.labels.recheckFailed);
      return scheduleRecheck();
    }
    if (closed || finishing) return;
    if (current.kind === 'unavailable')
      return finishWith(() => domain.writeUnavailable(current.reason));
    const missed = terminalRunEvent(current.run);
    if (!missed) return scheduleRecheck();
    await writeTerminal(missed);
  };

  stream.onAbort(cleanup);
  if (signal.aborted) cleanup();
  else signal.addEventListener('abort', cleanup, { once: true });

  try {
    subscription = await subscribeRun(
      runId,
      async (event) => {
        if (closed || finishing) return;
        if (domain.guard) {
          const verdict = await domain.guard().catch(() => 'error' as const);
          if (verdict === 'error') {
            return finishWith(async () => {
              log.error({ runId }, domain.labels.guardFailed ?? domain.labels.subscribeFailed);
              try {
                await writeChatEvent(stream, {
                  type: 'error',
                  message: STREAM_INTERRUPTED_MESSAGE,
                });
              } catch (writeErr) {
                log.error({ err: writeErr, runId }, domain.labels.writeFailed);
              }
            });
          }
          if (closed || finishing) return;
          if (verdict === 'forbidden')
            return finishWith(() => domain.writeUnavailable('forbidden'));
        }
        const terminal =
          event.type === 'run_finished' ||
          event.type === 'error' ||
          event.type === 'run_unavailable';
        if (terminal) finishing = true;
        try {
          await writeChatEvent(stream, event);
        } catch (err) {
          log.error({ err, runId }, domain.labels.writeFailed);
          return finish();
        }
        if (terminal) finish();
      },
      subscriptionAbort.signal,
    );
  } catch (err) {
    log.error({ err, runId }, domain.labels.subscribeFailed);
    try {
      await writeChatEvent(stream, { type: 'error', message: STREAM_INTERRUPTED_MESSAGE });
    } catch {}
    return finish();
  }
  if (closed) return subscription.close();
  const finished = terminalRunEvent(initialRun);
  if (finished) return writeTerminal(finished);
  scheduleRecheck();
  await ended;
}
