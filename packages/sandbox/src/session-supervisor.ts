import type { Readable, Writable } from 'node:stream';
import {
  chatEventSchema,
  errorText,
  SUPERVISOR_CANCEL_GRACE_MS,
  SUPERVISOR_INPUT_MAX_BYTES,
  type SupervisorOutput,
  supervisorInputSchema,
} from '@agentport/shared';
import * as Bun from 'bun';
import { createNdjsonStream, isEntryPoint, streamChunks } from './ndjson-stream.js';
import { type RunExit, settleRun, signalGroup } from './process-group.js';

const killProc = (proc: Bun.PipedSubprocess, signal: NodeJS.Signals): void => {
  try {
    proc.kill(signal);
  } catch {}
};

const runIdOf = (raw: unknown): string =>
  typeof raw === 'object' && raw !== null && typeof (raw as { runId?: unknown }).runId === 'string'
    ? (raw as { runId: string }).runId
    : '';

const parseJson = (line: string): { ok: true; value: unknown } | { ok: false } => {
  try {
    return { ok: true, value: JSON.parse(line) };
  } catch {
    return { ok: false };
  }
};

async function writeLine(sink: Bun.FileSink, text: string): Promise<void> {
  await sink.write(text);
  await sink.flush();
}

export async function runSupervisor(options: {
  stdin: Readable;
  stdout: Writable;
  runnerPath?: string;
  graceMs?: number;
  signal?: AbortSignal;
}): Promise<void> {
  const runnerPath =
    options.runnerPath ?? Bun.fileURLToPath(new URL('./runner.js', import.meta.url));
  const graceMs = options.graceMs ?? SUPERVISOR_CANCEL_GRACE_MS;

  const emit = (output: SupervisorOutput): void => {
    options.stdout.write(`${JSON.stringify(output)}\n`);
  };
  const reject = (
    runId: string,
    code: Extract<SupervisorOutput, { type: 'rejected' }>['code'],
    message: string,
  ): void => emit({ type: 'rejected', runId, code, message });

  const reader = createNdjsonStream(options.stdin, {
    maxBytes: SUPERVISOR_INPUT_MAX_BYTES,
    ...(options.signal && { signal: options.signal }),
    onOverflow: (maxBytes) => reject('', 'INVALID_COMMAND', `input line exceeds ${maxBytes} bytes`),
  });

  const spawnRun = (runId: string, task: unknown, env: Record<string, string>) => {
    const proc = Bun.spawn([process.execPath, runnerPath], {
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    });
    const exitDeferred = Promise.withResolvers<RunExit>();
    const startDeferred = Promise.withResolvers<string | null>();
    const stderr = streamChunks(proc.stderr);
    let outcome: string | null | undefined;
    const resolveStart = (error: string | null): void => {
      if (outcome !== undefined) return;
      outcome = error;
      if (error === null) emit({ type: 'started', runId });
      startDeferred.resolve(error);
    };
    const run = {
      runId,
      proc,
      cancelling: false,
      exited: false,
      rootExit: exitDeferred.promise,
      outputError: undefined as string | undefined,
      finish: Promise.resolve(),
      outputReader: createNdjsonStream(proc.stdout, {
        maxBytes: SUPERVISOR_INPUT_MAX_BYTES,
        onOverflow: () => {
          if (run.outputError !== undefined) return;
          run.outputError = `runner output line exceeds ${SUPERVISOR_INPUT_MAX_BYTES} bytes`;
          run.outputReader.close();
          killProc(proc, 'SIGTERM');
          setTimeout(() => !run.exited && signalGroup(proc.pid, 'SIGKILL'), graceMs).unref();
        },
      }),
    };

    const pumpStdout = async (): Promise<void> => {
      for (
        let line = await run.outputReader.next();
        line !== null;
        line = await run.outputReader.next()
      ) {
        const json = parseJson(line);
        const parsed = json.ok ? chatEventSchema.safeParse(json.value) : null;
        if (parsed?.success) emit({ type: 'event', runId, event: parsed.data });
        else
          emit({
            type: 'stderr',
            runId,
            text: `[supervisor] ${json.ok ? 'runner emitted a non-contract event' : 'runner emitted non-JSON output'}\n`,
          });
      }
    };
    const pumpStderr = async (): Promise<void> => {
      const decoder = new TextDecoder();
      try {
        for await (const chunk of stderr.chunks)
          emit({ type: 'stderr', runId, text: decoder.decode(chunk, { stream: true }) });
        const rest = decoder.decode();
        if (rest.length > 0) emit({ type: 'stderr', runId, text: rest });
      } catch {}
    };

    const pumpDone = Promise.all([pumpStdout(), pumpStderr()]).then(() => undefined);
    void proc.exited.then((code) => {
      run.exited = true;
      exitDeferred.resolve({
        code: proc.signalCode === null ? code : null,
        signal: typeof proc.signalCode === 'string' ? proc.signalCode : null,
      });
    });
    void writeLine(proc.stdin, `${JSON.stringify(task)}\n`).then(
      () => resolveStart(null),
      (error: unknown) => resolveStart(errorText(error)),
    );

    const closeStreams = () => {
      run.outputReader.close();
      stderr.cancel();
    };
    run.finish = (async () => {
      const exit = await run.rootExit;
      await Promise.race([startDeferred.promise, Bun.sleep(1_000)]);
      resolveStart('runner exited before accepting the task');
      if (outcome !== null) {
        closeStreams();
        if (!run.exited) killProc(proc, 'SIGTERM');
        await pumpDone;
        reject(runId, 'SPAWN_FAILED', outcome ?? 'runner failed to start');
      } else {
        let settlement = await settleRun(proc.pid, graceMs, exit);
        const drained = await Promise.race([
          pumpDone.then(() => true),
          Bun.sleep(graceMs).then(() => false),
        ]);
        if (!drained) {
          closeStreams();
          await pumpDone;
          if (settlement.state === 'stopped')
            settlement = {
              state: 'unconfirmed',
              error: `runner stdio stayed open after ${graceMs}ms`,
            };
        }
        if (run.outputError !== undefined)
          settlement = { state: 'unconfirmed', error: run.outputError };
        emit({
          type: 'settled',
          runId,
          ...(settlement.state === 'stopped'
            ? { code: settlement.code, signal: settlement.signal, stopped: true }
            : { code: exit.code, signal: exit.signal, stopped: false, error: settlement.error }),
        });
      }
      try {
        void Promise.resolve(proc.stdin.end()).catch(() => undefined);
      } catch {}
      if (active === run) active = undefined;
    })();
    return run;
  };

  let active: ReturnType<typeof spawnRun> | undefined;
  const cancelActive = (): void => {
    if (!active || active.cancelling || active.exited) return;
    active.cancelling = true;
    killProc(active.proc, 'SIGTERM');
  };

  const handleLine = (line: string): void => {
    const json = parseJson(line);
    if (!json.ok) {
      reject('', 'INVALID_COMMAND', 'input is not valid JSON');
      return;
    }
    const parsed = supervisorInputSchema.safeParse(json.value);
    if (!parsed.success) {
      reject(
        runIdOf(json.value),
        'INVALID_COMMAND',
        parsed.error.issues[0]?.message ?? 'invalid supervisor input',
      );
      return;
    }
    const input = parsed.data;
    if (input.type === 'start') {
      if (active !== undefined) {
        reject(input.runId, 'BUSY', `run ${active.runId} is still active`);
        return;
      }
      try {
        active = spawnRun(input.runId, input.task, input.env);
      } catch (error) {
        reject(input.runId, 'SPAWN_FAILED', errorText(error));
      }
      return;
    }
    if (active === undefined || active.runId !== input.runId) {
      reject(input.runId, 'NOT_ACTIVE', `run ${input.runId} is not active`);
      return;
    }
    if (input.type === 'cancel') {
      cancelActive();
      return;
    }
    if (active.exited || active.proc.exitCode !== null) {
      reject(active.runId, 'NOT_ACTIVE', `run ${active.runId} is no longer accepting input`);
      return;
    }
    const targetRunId = active.runId;
    void writeLine(active.proc.stdin, `${JSON.stringify(input.command)}\n`).then(
      undefined,
      (error) => {
        reject(targetRunId, 'NOT_ACTIVE', `failed to forward input: ${errorText(error)}`);
      },
    );
  };

  emit({ type: 'ready' });
  try {
    for (let line = await reader.next(); line !== null; line = await reader.next())
      handleLine(line);
  } finally {
    if (active !== undefined) {
      if (!active.exited) {
        cancelActive();
        await Promise.race([active.rootExit, Bun.sleep(graceMs)]);
        if (!active.exited) signalGroup(active.proc.pid, 'SIGKILL');
        await active.rootExit;
      }
      await active.finish;
    }
    reader.close();
  }
}

if (isEntryPoint(import.meta.url)) {
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  process.once('SIGTERM', abort);
  process.once('SIGINT', abort);
  void runSupervisor({ stdin: process.stdin, stdout: process.stdout, signal: controller.signal })
    .then(() => {
      process.exitCode = 0;
    })
    .catch((error: unknown) => {
      process.stderr.write(`[supervisor] ${errorText(error)}\n`);
      process.exitCode = 1;
    })
    .finally(() => process.stdin.destroy());
}
