import { readdirSync, readFileSync } from 'node:fs';
import type { Readable, Writable } from 'node:stream';
import * as s from '@agentport/shared';
import * as Bun from 'bun';
import { createNdjsonStream, isEntryPoint, streamChunks } from './ndjson-stream.js';

type RunExit = { code: number | null; signal: string | null };
type ProcInfo = { pid: number; ppid: number; pgid: number; state: string };

const killProc = (proc: Bun.PipedSubprocess, sig: NodeJS.Signals) => {
  try {
    proc.kill(sig);
  } catch {}
};
const signalGroup = (pid: number | undefined, sig: NodeJS.Signals) => {
  if (pid !== undefined && pid > 1 && pid !== process.pid) {
    try {
      process.kill(-pid, sig);
    } catch {}
  }
};

/** 解析 /proc/<pid>/stat：进程名可能含空格/括号，从最后一个 ')' 之后取字段。 */
function procTable(): ProcInfo[] | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const table: ProcInfo[] = [];
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const raw = readFileSync(`/proc/${entry}/stat`, 'utf8');
        const end = raw.lastIndexOf(')');
        if (end === -1) continue;
        const [state, ppidText, pgidText] = raw.slice(end + 2).split(' ');
        const [ppid, pgid] = [Number(ppidText), Number(pgidText)];
        if (state !== undefined && Number.isFinite(ppid) && Number.isFinite(pgid))
          table.push({ pid: Number(entry), ppid, pgid, state });
      } catch {}
    }
    return table;
  } catch {
    return undefined;
  }
}

function descendsFrom(pid: number, ancestor: number, byPid: Map<number, ProcInfo>) {
  const seen = new Set<number>();
  for (let cur = byPid.get(pid); cur && !seen.has(cur.pid); cur = byPid.get(cur.ppid)) {
    if (cur.ppid === ancestor) return true;
    if (cur.ppid <= 1) return false;
    seen.add(cur.pid);
  }
  return false;
}

function liveProcesses(rootPid: number) {
  const table = procTable();
  if (table === undefined) {
    if (rootPid <= 1 || rootPid === process.pid) return [];
    try {
      process.kill(-rootPid, 0);
      return [rootPid];
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM' ? [rootPid] : [];
    }
  }
  const byPid = new Map(table.map((info) => [info.pid, info]));
  const dedicated = process.pid === 1 || process.ppid === 1;
  return table
    .filter(
      (i) =>
        i.pid !== process.pid &&
        i.pid !== 1 &&
        i.state !== 'Z' &&
        (i.pgid === rootPid || descendsFrom(i.pid, rootPid, byPid) || (dedicated && i.ppid === 1)),
    )
    .map((i) => i.pid)
    .sort((a, b) => a - b);
}

async function settleRun(
  rootPid: number | undefined,
  graceMs: number,
  exit: RunExit,
): Promise<s.ExecutionSettlement> {
  if (rootPid === undefined) return { state: 'stopped', code: exit.code, signal: exit.signal };
  let live = liveProcesses(rootPid);
  if (live.length > 0) {
    signalGroup(rootPid, 'SIGTERM');
    for (const pid of live)
      if (pid > 1 && pid !== process.pid)
        try {
          process.kill(pid, 'SIGTERM');
        } catch {}
    for (
      const deadline = Date.now() + graceMs;
      Date.now() < deadline && live.length > 0;
      live = liveProcesses(rootPid)
    )
      await Bun.sleep(50);
  }
  return live.length === 0
    ? { state: 'stopped', code: exit.code, signal: exit.signal }
    : {
        state: 'unconfirmed',
        error: `processes still running after ${graceMs}ms: ${live.join(', ')}`,
      };
}

const runIdOf = (raw: unknown) =>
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
const writeLine = async (sink: Bun.FileSink, text: string) => {
  await sink.write(text);
  await sink.flush();
};

export async function runSupervisor(options: {
  stdin: Readable;
  stdout: Writable;
  runnerPath?: string;
  graceMs?: number;
  signal?: AbortSignal;
}): Promise<void> {
  const runnerPath =
    options.runnerPath ?? Bun.fileURLToPath(new URL('./runner.js', import.meta.url));
  const graceMs = options.graceMs ?? s.SUPERVISOR_CANCEL_GRACE_MS;
  const emit = (output: s.SupervisorOutput) => options.stdout.write(`${JSON.stringify(output)}\n`);
  const reject = (
    runId: string,
    code: Extract<s.SupervisorOutput, { type: 'rejected' }>['code'],
    message: string,
  ) => emit({ type: 'rejected', runId, code, message });

  const reader = createNdjsonStream(options.stdin, {
    maxBytes: s.SUPERVISOR_INPUT_MAX_BYTES,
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
    const resolveStart = (error: string | null) => {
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
        maxBytes: s.SUPERVISOR_INPUT_MAX_BYTES,
        onOverflow: () => {
          if (run.outputError !== undefined) return;
          run.outputError = `runner output line exceeds ${s.SUPERVISOR_INPUT_MAX_BYTES} bytes`;
          run.outputReader.close();
          killProc(proc, 'SIGTERM');
          setTimeout(() => !run.exited && signalGroup(proc.pid, 'SIGKILL'), graceMs).unref();
        },
      }),
    };

    const pumpStdout = async () => {
      for (
        let line = await run.outputReader.next();
        line !== null;
        line = await run.outputReader.next()
      ) {
        const json = parseJson(line);
        const parsed = json.ok ? s.chatEventSchema.safeParse(json.value) : null;
        if (parsed?.success) emit({ type: 'event', runId, event: parsed.data });
        else
          emit({
            type: 'stderr',
            runId,
            text: `[supervisor] ${json.ok ? 'runner emitted a non-contract event' : 'runner emitted non-JSON output'}\n`,
          });
      }
    };
    const pumpStderr = async () => {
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
      (e: unknown) => resolveStart(s.errorText(e)),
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
        if (
          !(await Promise.race([pumpDone.then(() => true), Bun.sleep(graceMs).then(() => false)]))
        ) {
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
  const cancelActive = () => {
    if (!active || active.cancelling || active.exited) return;
    active.cancelling = true;
    killProc(active.proc, 'SIGTERM');
  };

  const handleLine = (line: string) => {
    const json = parseJson(line);
    if (!json.ok) return reject('', 'INVALID_COMMAND', 'input is not valid JSON');
    const parsed = s.supervisorInputSchema.safeParse(json.value);
    if (!parsed.success)
      return reject(
        runIdOf(json.value),
        'INVALID_COMMAND',
        parsed.error.issues[0]?.message ?? 'invalid supervisor input',
      );
    const input = parsed.data;
    if (input.type === 'start') {
      if (active !== undefined)
        return reject(input.runId, 'BUSY', `run ${active.runId} is still active`);
      try {
        active = spawnRun(input.runId, input.task, input.env);
      } catch (e) {
        reject(input.runId, 'SPAWN_FAILED', s.errorText(e));
      }
      return;
    }
    if (active === undefined || active.runId !== input.runId)
      return reject(input.runId, 'NOT_ACTIVE', `run ${input.runId} is not active`);
    if (input.type === 'cancel') return cancelActive();
    if (active.exited || active.proc.exitCode !== null)
      return reject(active.runId, 'NOT_ACTIVE', `run ${active.runId} is no longer accepting input`);
    const targetRunId = active.runId;
    void writeLine(active.proc.stdin, `${JSON.stringify(input.command)}\n`).then(
      undefined,
      (error) =>
        reject(targetRunId, 'NOT_ACTIVE', `failed to forward input: ${s.errorText(error)}`),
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
  const abort = () => controller.abort();
  process.once('SIGTERM', abort);
  process.once('SIGINT', abort);
  void runSupervisor({ stdin: process.stdin, stdout: process.stdout, signal: controller.signal })
    .then(() => {
      process.exitCode = 0;
    })
    .catch((error: unknown) => {
      process.stderr.write(`[supervisor] ${s.errorText(error)}\n`);
      process.exitCode = 1;
    })
    .finally(() => process.stdin.destroy());
}
