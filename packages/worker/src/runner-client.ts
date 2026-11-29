import { isRetryableFailure, RunFailure } from '@agentport/core';
import {
  type ChatEvent,
  type ExecutionSettlement,
  errorText,
  redactSecrets,
  type SandboxTaskInput,
  type TerminalRunStatus,
} from '@agentport/shared';
import { Deferred, Effect, Exit, type Scope } from 'effect';
import type { Logger } from 'pino';
import { acquireSessionSandbox } from './runner-acquire.js';
import {
  appendStderr,
  createRunnerEventRecorder,
  PERSIST_OVERFLOW_MESSAGE,
  STDERR_KEEP_CHARS,
  type StderrTap,
  stderrExcerpt,
} from './runner-events.js';
import {
  clearRunCancel,
  closeRunnerClient,
  configureRunnerClient,
  publishChannelEventSafely,
  publishRun,
  subscribeCancel,
} from './runner-redis.js';
import {
  createInstructionRuntime,
  createQuestionRuntime,
  type QuestionHandle,
  type SandboxInstructionCallbacks,
  type SandboxQuestionCallbacks,
} from './runner-sidecars.js';
import type { SandboxExecution, SessionSandboxLease } from './sandbox/sessions.js';

export {
  acquireSessionSandbox,
  clearRunCancel,
  closeRunnerClient,
  configureRunnerClient,
  publishChannelEventSafely,
  publishRun,
};

interface SandboxRunInput {
  runId: string;
  timeoutMs: number;
  task: SandboxTaskInput;
  lease: SessionSandboxLease;
  env: Record<string, string>;
  signal?: AbortSignal;
  logger: Logger;
  questions?: SandboxQuestionCallbacks;
  instructions?: SandboxInstructionCallbacks;
}

export interface SandboxRunOutcome {
  status: TerminalRunStatus;
  sandboxId: string;
  settlement: ExecutionSettlement;
  leaseReleased?: true;
  costUsd?: number;
  turns?: number;
  sessionId?: string;
  inputTokens?: number;
  outputTokens?: number;
  error?: string;
  failure?: RunFailure;
  cleanupError?: string;
  events: ChatEvent[];
}

export function isRetryable(outcome: SandboxRunOutcome): boolean {
  return (
    outcome.settlement.state === 'stopped' &&
    outcome.cleanupError === undefined &&
    outcome.failure !== undefined &&
    isRetryableFailure(outcome.failure)
  );
}

export async function runInSandbox(input: SandboxRunInput): Promise<SandboxRunOutcome> {
  const questions: QuestionHandle = {};
  let outcome = await Effect.runPromise(
    Effect.scoped(runInSandboxEffect(input, questions)).pipe(
      Effect.catch((failure) =>
        Effect.succeed<SandboxRunOutcome>({
          status: 'failed',
          sandboxId: input.lease.sandboxId,
          settlement: { state: 'unconfirmed', error: failure.message },
          error: failure.message,
          failure,
          events: [],
        }),
      ),
    ),
  );
  if (questions.settle !== undefined) {
    await questions.settle(outcome.status === 'succeeded' ? 'finished' : outcome.status);
    if (outcome.status === 'succeeded' && questions.persistOverflowed?.() === true) {
      outcome = {
        ...outcome,
        status: 'failed',
        error: PERSIST_OVERFLOW_MESSAGE,
        failure: new RunFailure('agent', PERSIST_OVERFLOW_MESSAGE),
      };
    }
    const failure = questions.error?.();
    if (failure !== undefined) {
      outcome = {
        ...outcome,
        error: `${outcome.error ?? outcome.status}；问题记录失败：${failure}`,
      };
    }
  }
  if (
    outcome.status === 'failed' ||
    outcome.status === 'timeout' ||
    outcome.settlement.state !== 'stopped'
  ) {
    try {
      await input.lease.release({ reuse: false });
      outcome = {
        ...outcome,
        leaseReleased: true,
        settlement: { state: 'stopped', code: null, signal: null },
      };
    } catch (err) {
      const error = errorText(err);
      input.logger.warn(
        { err, runId: input.runId, sandbox: input.lease.sandboxId },
        'sandbox cleanup failed',
      );
      outcome = {
        ...outcome,
        leaseReleased: true,
        settlement: { state: 'unconfirmed', error },
        cleanupError: error,
        ...(outcome.failure === undefined
          ? {}
          : { failure: new RunFailure(outcome.failure.reason, outcome.failure.message, err) }),
      };
    }
  }
  return outcome;
}

function runInSandboxEffect(
  input: SandboxRunInput,
  questionHandle: QuestionHandle,
): Effect.Effect<SandboxRunOutcome, RunFailure, Scope.Scope> {
  return Effect.gen(function* () {
    const { logger, runId } = input;
    const stderrTap: StderrTap = { text: '', dropped: 0 };

    const instructionRuntime = createInstructionRuntime({
      runId,
      callbacks: input.instructions,
      logger,
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => instructionRuntime.stop()));

    const questionFailed = yield* Deferred.make<string>();
    const recorder = createRunnerEventRecorder({
      runId,
      logger,
      publish: (event) => {
        void publishRun(runId, event, logger).catch((err: unknown) => {
          logger.warn({ err, runId }, 'publish failed');
        });
      },
      handleQuestion: (event) => questionRuntime.handle(event),
      onFinished: () => instructionRuntime.stop(),
    });
    const questionRuntime = createQuestionRuntime({
      runId,
      callbacks: input.questions,
      logger,
      record: recorder.acceptPersisted,
      abort: (message) => Deferred.doneUnsafe(questionFailed, Exit.succeed(message)),
    });
    questionHandle.settle = questionRuntime.settle;
    questionHandle.error = questionRuntime.error;
    questionHandle.persistOverflowed = recorder.persistOverflowed;

    const cancelled = yield* Deferred.make<void>();
    let execution: SandboxExecution | undefined;
    let startRequested = false;
    questionRuntime.attach(
      (command) => execution?.send(command),
      new Date(Date.now() + input.timeoutMs),
    );
    const starting = yield* Effect.result(
      Effect.raceAllFirst([
        Effect.gen(function* () {
          yield* subscribeCancel(
            runId,
            logger,
            () => Deferred.doneUnsafe(cancelled, Exit.succeed(undefined)),
            input.signal,
          );
          if (Deferred.isDoneUnsafe(cancelled) || input.signal?.aborted) {
            return { kind: 'cancelled' as const };
          }
          return yield* Effect.tryPromise({
            try: () => {
              startRequested = true;
              return input.lease.start({
                runId,
                task: input.task,
                env: input.env,
                onEvent: recorder.onEvent,
                onStderr: (text: string) => {
                  appendStderr(stderrTap, text);
                  logger.debug({ runId, sandbox: input.lease.sandboxId }, redactSecrets(text));
                },
              });
            },
            catch: (err) => new RunFailure('infra', errorText(err)),
          }).pipe(
            Effect.map((startedExec) => ({ kind: 'started' as const, execution: startedExec })),
          );
        }),
        Deferred.await(cancelled).pipe(Effect.map(() => ({ kind: 'cancelled' as const }))),
        Effect.sleep(30_000).pipe(Effect.map(() => ({ kind: 'startup_timeout' as const }))),
      ]),
    );
    const budget = recorder.metadata();
    if (starting._tag === 'Failure') {
      return {
        ...budget,
        status: 'failed',
        sandboxId: input.lease.sandboxId,
        settlement: { state: 'unconfirmed', error: starting.failure.message },
        error: starting.failure.message,
        failure: starting.failure,
        events: recorder.events,
      };
    }
    if (starting.success.kind !== 'started') {
      const wasCancelled = starting.success.kind === 'cancelled';
      const error = wasCancelled
        ? 'cancelled before runner start ACK'
        : 'runner start ACK timed out';
      return {
        ...budget,
        status: wasCancelled ? 'cancelled' : 'failed',
        sandboxId: input.lease.sandboxId,
        settlement: startRequested
          ? { state: 'unconfirmed', error }
          : { state: 'stopped', code: 0, signal: null },
        events: recorder.events,
        failure: new RunFailure(wasCancelled ? 'cancelled' : 'infra', error),
        ...(wasCancelled ? {} : { error }),
      };
    }

    const activeExecution = starting.success.execution;
    execution = activeExecution;
    questionRuntime.attach(
      (command) => execution?.send(command),
      new Date(Date.now() + input.timeoutMs),
    );
    instructionRuntime.attach((command) => execution?.send(command) ?? false);

    const result = yield* Effect.raceAll([
      Effect.promise(() =>
        activeExecution.done.catch(
          (err: unknown): ExecutionSettlement => ({ state: 'unconfirmed', error: errorText(err) }),
        ),
      ).pipe(Effect.map((settlement) => ({ kind: 'done' as const, settlement }))),
      Deferred.await(cancelled).pipe(Effect.map(() => ({ kind: 'cancelled' as const }))),
      Effect.sleep(input.timeoutMs).pipe(Effect.map(() => ({ kind: 'timeout' as const }))),
      Deferred.await(questionFailed).pipe(
        Effect.map((message) => ({ kind: 'question_failed' as const, message })),
      ),
    ]);
    const settlement =
      result.kind === 'done'
        ? result.settlement
        : yield* Effect.promise(async () => {
            try {
              const cancelSettlement = await activeExecution.cancel();
              return cancelSettlement.state === 'stopped'
                ? await activeExecution.done
                : cancelSettlement;
            } catch (err) {
              return { state: 'unconfirmed', error: errorText(err) } as const;
            }
          });

    const base = {
      sandboxId: input.lease.sandboxId,
      settlement,
      events: recorder.events,
      ...recorder.metadata(),
    };
    const failOutcome = (
      status: TerminalRunStatus,
      reason: RunFailure['reason'],
      error?: string,
    ): SandboxRunOutcome => ({
      ...base,
      status,
      ...(error === undefined ? {} : { error }),
      failure: new RunFailure(reason, error ?? status),
    });

    if (result.kind === 'cancelled') return failOutcome('cancelled', 'cancelled');
    if (result.kind === 'timeout') {
      return failOutcome('timeout', 'timeout', `sandbox timed out after ${input.timeoutMs}ms`);
    }
    if (result.kind === 'question_failed') {
      return failOutcome('failed', 'infra', `问题状态读取失败：${result.message}`);
    }
    if (settlement.state === 'stopped' && (settlement.code !== 0 || settlement.signal !== null)) {
      return failOutcome(
        'failed',
        'sandbox',
        `sandbox runner exited abnormally (code ${settlement.code}, signal ${settlement.signal})`,
      );
    }
    const { reported } = recorder;
    if (reported.status === undefined) {
      const detail =
        settlement.state === 'unconfirmed'
          ? settlement.error
          : `sandbox exited without run_finished (code ${settlement.code})`;
      const stderr = stderrExcerpt(stderrTap, 2_000);
      return failOutcome('failed', 'sandbox', stderr ? `${detail}: ${stderr}` : detail);
    }
    if (reported.status !== 'succeeded') {
      const suffix = stderrExcerpt(stderrTap, STDERR_KEEP_CHARS);
      if (suffix) {
        logger.warn(
          { runId, sandbox: input.lease.sandboxId, status: reported.status, stderr: suffix },
          'sandbox stderr on failed run',
        );
      }
    }
    const persistFailure =
      recorder.persistOverflowed() && reported.status === 'succeeded'
        ? new RunFailure('agent', PERSIST_OVERFLOW_MESSAGE)
        : undefined;
    const failure =
      persistFailure ??
      (reported.status !== 'succeeded'
        ? new RunFailure(reported.failureKind ?? 'agent', reported.error ?? 'agent failed')
        : undefined);
    return {
      ...base,
      status: persistFailure === undefined ? reported.status : 'failed',
      ...(persistFailure === undefined
        ? reported.error === undefined
          ? {}
          : { error: reported.error }
        : { error: persistFailure.message }),
      ...(failure === undefined ? {} : { failure }),
    };
  });
}
