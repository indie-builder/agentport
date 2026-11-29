import { RunFailure } from '@agentport/core';
import { errorText } from '@agentport/shared';
import { Deferred, Effect, Exit } from 'effect';
import type { Logger } from 'pino';
import { subscribeCancel } from './runner-redis.js';
import { SandboxCleanupError } from './sandbox/provider.js';
import type {
  SessionSandboxes,
  SessionSandboxLease,
  SessionSandboxSpec,
} from './sandbox/sessions.js';

const ACQUIRE_BUDGET_MS = 30_000;

export async function acquireSessionSandbox(input: {
  runId: string;
  manager: Pick<SessionSandboxes, 'acquire'>;
  spec: SessionSandboxSpec;
  signal: AbortSignal;
  logger: Logger;
}): Promise<SessionSandboxLease> {
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const cancelled = yield* Deferred.make<void>();
        const aborter = new AbortController();
        const onCancel = (): void => {
          Deferred.doneUnsafe(cancelled, Exit.succeed(undefined));
          aborter.abort();
        };
        const deadline = Date.now() + ACQUIRE_BUDGET_MS;
        const prepared = yield* Effect.result(
          Effect.raceAllFirst([
            Effect.gen(function* () {
              yield* subscribeCancel(input.runId, input.logger, onCancel, input.signal);
              return Deferred.isDoneUnsafe(cancelled) || input.signal.aborted
                ? ({ kind: 'cancelled' } as const)
                : ({ kind: 'prepared' } as const);
            }),
            Deferred.await(cancelled).pipe(Effect.map(() => ({ kind: 'cancelled' }) as const)),
            Effect.sleep(ACQUIRE_BUDGET_MS).pipe(Effect.map(() => ({ kind: 'timeout' }) as const)),
          ]),
        );
        if (prepared._tag === 'Failure') return yield* Effect.fail(prepared.failure);
        if (prepared.success.kind === 'cancelled') {
          return yield* Effect.fail(
            new RunFailure('cancelled', 'cancelled during sandbox acquire'),
          );
        }
        if (prepared.success.kind === 'timeout') {
          return yield* Effect.fail(
            new RunFailure('infra', `sandbox acquire timed out after ${ACQUIRE_BUDGET_MS}ms`),
          );
        }
        return yield* Effect.tryPromise({
          try: () =>
            acquireLease({
              manager: input.manager,
              spec: input.spec,
              runId: input.runId,
              aborter,
              cancelled: () => Deferred.isDoneUnsafe(cancelled) || input.signal.aborted,
              remainingMs: Math.max(0, deadline - Date.now()),
            }),
          catch: (err) =>
            err instanceof RunFailure ? err : new RunFailure('infra', errorText(err), err),
        });
      }),
    ),
  );
}

async function acquireLease(input: {
  manager: Pick<SessionSandboxes, 'acquire'>;
  spec: SessionSandboxSpec;
  runId: string;
  aborter: AbortController;
  cancelled: () => boolean;
  remainingMs: number;
}): Promise<SessionSandboxLease> {
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    input.aborter.abort();
  }, input.remainingMs);
  try {
    let lease: SessionSandboxLease;
    try {
      lease = await input.manager.acquire(input.spec, input.aborter.signal, input.runId);
    } catch (err) {
      const cancelled = input.cancelled();
      if (err instanceof RunFailure && !timedOut && !cancelled) throw err;
      throw new RunFailure(
        !timedOut && cancelled ? 'cancelled' : 'infra',
        timedOut
          ? `sandbox acquire timed out after ${ACQUIRE_BUDGET_MS}ms`
          : cancelled
            ? 'cancelled during sandbox acquire'
            : errorText(err),
        err,
      );
    }
    if (!timedOut && !input.cancelled()) return lease;
    const reason = timedOut ? 'infra' : 'cancelled';
    const message = timedOut
      ? `sandbox acquire timed out after ${ACQUIRE_BUDGET_MS}ms`
      : 'cancelled during sandbox acquire';
    try {
      await lease.release({ reuse: false });
    } catch (cleanupError) {
      throw new RunFailure(
        reason,
        message,
        cleanupError instanceof SandboxCleanupError
          ? cleanupError
          : new SandboxCleanupError(lease.sandboxId, message, cleanupError),
      );
    }
    throw new RunFailure(reason, message);
  } finally {
    clearTimeout(timer);
  }
}
