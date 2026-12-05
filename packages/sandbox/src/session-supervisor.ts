import { readdirSync, readFileSync } from 'node:fs';
import type { Readable, Writable } from 'node:stream';
import * as S from '@agentport/shared';
import * as Bun from 'bun';
import { cancelableStream, isEntry, openNdjson } from './ndjson.js';

type RunExit = { code: number | null; signal: string | null };
type RejectCode = Extract<S.SupervisorOutput, { type: 'rejected' }>['code'];

const writeLine = async (sink: Bun.FileSink, text: string) => {
  await sink.write(text);
  await sink.flush();
};
const quietly = (fn: () => unknown) => {
  try {
    fn();
  } catch {}
};
const sigGroup = (pid: number | undefined, sig: NodeJS.Signals) => {
  if (pid && pid > 1 && pid !== process.pid) quietly(() => process.kill(-pid, sig));
};

function liveProcesses(rootPid: number): number[] {
  let entries: string[] | undefined;
  if (process.platform === 'linux') quietly(() => (entries = readdirSync('/proc')));
  if (!entries) {
    if (rootPid <= 1 || rootPid === process.pid) return [];
    try {
      process.kill(-rootPid, 0);
      return [rootPid];
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'EPERM' ? [rootPid] : [];
    }
  }
  const byPid = new Map<number, [number, number, string]>();
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue;
    quietly(() => {
      const raw = readFileSync(`/proc/${e}/stat`, 'utf8');
      const end = raw.lastIndexOf(')');
      if (end === -1) return;
      const [state, pp, pg] = raw.slice(end + 2).split(' ');
      const [ppid, pgid] = [Number(pp), Number(pg)];
      if (state && Number.isFinite(ppid) && Number.isFinite(pgid))
        byPid.set(Number(e), [ppid, pgid, state]);
    });
  }
  const dedicated = process.pid === 1 || process.ppid === 1;
  const descends = (pid: number) => {
    const seen = new Set<number>();
    for (
      let id = pid, cur = byPid.get(id);
      cur && !seen.has(id);
      id = cur[0], cur = byPid.get(id)
    ) {
      if (cur[0] === rootPid) return true;
      if (cur[0] <= 1) return false;
      seen.add(id);
    }
    return false;
  };
  const live: number[] = [];
  for (const [pid, [ppid, pgid, state]] of byPid) {
    const match = pgid === rootPid || descends(pid) || (dedicated && ppid === 1);
    if (pid !== process.pid && pid !== 1 && state !== 'Z' && match) live.push(pid);
  }
  return live.sort((a, b) => a - b);
}

async function settleRun(
  rootPid: number | undefined,
  graceMs: number,
  exit: RunExit,
): Promise<S.ExecutionSettlement> {
  if (rootPid === undefined) return { state: 'stopped', ...exit };
  let live = liveProcesses(rootPid);
  if (live.length) {
    sigGroup(rootPid, 'SIGTERM');
    for (const pid of live)
      if (pid > 1 && pid !== process.pid) quietly(() => process.kill(pid, 'SIGTERM'));
    for (const end = Date.now() + graceMs; Date.now() < end && live.length; ) {
      await Bun.sleep(50);
      live = liveProcesses(rootPid);
    }
  }
  const error = `processes still running after ${graceMs}ms: ${live.join(', ')}`;
  return live.length === 0 ? { state: 'stopped', ...exit } : { state: 'unconfirmed', error };
}

export async function runSupervisor(opts: {
  stdin: Readable;
  stdout: Writable;
  runnerPath?: string;
  graceMs?: number;
  signal?: AbortSignal;
}): Promise<void> {
  const runnerPath = opts.runnerPath ?? Bun.fileURLToPath(new URL('./runner.js', import.meta.url));
  const graceMs = opts.graceMs ?? S.SUPERVISOR_CANCEL_GRACE_MS;
  const maxBytes = S.SUPERVISOR_INPUT_MAX_BYTES;
  const emit = (o: S.SupervisorOutput) => opts.stdout.write(`${JSON.stringify(o)}\n`);
  const reject = (runId: string, code: RejectCode, message: string) =>
    emit({ type: 'rejected', runId, code, message });
  const stderr = (runId: string, text: string) => emit({ type: 'stderr', runId, text });
  let active: ReturnType<typeof spawnRun> | undefined;

  function spawnRun(input: Extract<S.SupervisorInput, { type: 'start' }>) {
    const { runId } = input;
    const proc = Bun.spawn([process.execPath, runnerPath], {
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...input.env },
    });
    const [exitP, startP] = [Promise.withResolvers<RunExit>(), Promise.withResolvers<void>()];
    let [started, startSettled, cancelling, exited] = [false, false, false, false];
    let [startError, outputError] = [
      undefined as string | undefined,
      undefined as string | undefined,
    ];

    const failStart = (error: string) => {
      if (startSettled) return;
      startSettled = true;
      startError = error;
      startP.resolve();
    };
    const out = openNdjson(proc.stdout, {
      maxBytes,
      onOverflow: () => {
        if (outputError) return;
        outputError = `runner output line exceeds ${maxBytes} bytes`;
        out.close();
        quietly(() => proc.kill('SIGTERM'));
        setTimeout(() => !exited && sigGroup(proc.pid, 'SIGKILL'), graceMs).unref();
      },
    });
    const errStream = cancelableStream(proc.stderr);
    const onOutLine = (line: string) => {
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        return stderr(runId, '[supervisor] runner emitted non-JSON output\n');
      }
      const p = S.chatEventSchema.safeParse(raw);
      if (!p.success) stderr(runId, '[supervisor] runner emitted a non-contract event\n');
      else emit({ type: 'event', runId, event: p.data });
    };
    const pumpOut = (async () => {
      for (let line = await out.next(); line !== null; line = await out.next()) onOutLine(line);
    })();
    const pumpErr = (async () => {
      const dec = new TextDecoder();
      try {
        for await (const c of errStream.chunks) stderr(runId, dec.decode(c, { stream: true }));
        const rest = dec.decode();
        if (rest) stderr(runId, rest);
      } catch {}
    })();
    const pumpDone = Promise.all([pumpOut, pumpErr]).then(() => undefined);

    void proc.exited.then((code) => {
      exited = true;
      const sig = typeof proc.signalCode === 'string' ? proc.signalCode : null;
      exitP.resolve({ code: proc.signalCode === null ? code : null, signal: sig });
    });
    void writeLine(proc.stdin, `${JSON.stringify(input.task)}\n`).then(
      () => {
        if (startSettled) return;
        startSettled = started = true;
        emit({ type: 'started', runId });
        startP.resolve();
      },
      (err: unknown) => failStart(S.errorText(err)),
    );

    const handle = {
      runId,
      cancel() {
        if (cancelling || exited) return;
        cancelling = true;
        quietly(() => proc.kill('SIGTERM'));
      },
      forward(cmd: S.SandboxInputCommand) {
        if (exited || proc.exitCode !== null)
          return reject(runId, 'NOT_ACTIVE', `run ${runId} is no longer accepting input`);
        void writeLine(proc.stdin, `${JSON.stringify(cmd)}\n`).catch((err: unknown) =>
          reject(runId, 'NOT_ACTIVE', `failed to forward input: ${S.errorText(err)}`),
        );
      },
      async shutdown() {
        if (!exited) {
          cancelling = true;
          quietly(() => proc.kill('SIGTERM'));
          await Promise.race([exitP.promise, Bun.sleep(graceMs)]);
          if (!exited) sigGroup(proc.pid, 'SIGKILL');
          await exitP.promise;
        }
        await finish;
      },
    };
    const clear = () => {
      quietly(() => void Promise.resolve(proc.stdin.end()).catch(() => {}));
      if (active === handle) active = undefined;
    };
    const finish = (async () => {
      const exit = await exitP.promise;
      await Promise.race([startP.promise, Bun.sleep(1_000)]);
      failStart(startError ?? 'runner exited before accepting the task');
      if (!started) {
        out.close();
        errStream.cancel();
        if (!exited) quietly(() => proc.kill('SIGTERM'));
        await pumpDone;
        reject(runId, 'SPAWN_FAILED', startError ?? 'runner failed to start');
        return clear();
      }
      let st = await settleRun(proc.pid, graceMs, exit);
      const drained = await Promise.race([
        pumpDone.then(() => true),
        Bun.sleep(graceMs).then(() => false),
      ]);
      if (!drained) {
        out.close();
        errStream.cancel();
        await pumpDone;
        if (st.state === 'stopped')
          st = { state: 'unconfirmed', error: `runner stdio stayed open after ${graceMs}ms` };
      }
      if (outputError) st = { state: 'unconfirmed', error: outputError };
      if (st.state === 'stopped')
        emit({ type: 'settled', runId, code: st.code, signal: st.signal, stopped: true });
      else emit({ type: 'settled', runId, ...exit, stopped: false, error: st.error });
      clear();
    })();
    return handle;
  }

  const handleLine = (line: string) => {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return reject('', 'INVALID_COMMAND', 'input is not valid JSON');
    }
    const parsed = S.supervisorInputSchema.safeParse(raw);
    if (!parsed.success) {
      const obj = typeof raw === 'object' && raw !== null ? (raw as { runId?: unknown }) : null;
      const id = typeof obj?.runId === 'string' ? obj.runId : '';
      return reject(
        id,
        'INVALID_COMMAND',
        parsed.error.issues[0]?.message ?? 'invalid supervisor input',
      );
    }
    const input = parsed.data;
    if (input.type === 'start') {
      if (active) return reject(input.runId, 'BUSY', `run ${active.runId} is still active`);
      try {
        active = spawnRun(input);
      } catch (err) {
        reject(input.runId, 'SPAWN_FAILED', S.errorText(err));
      }
      return;
    }
    if (!active || active.runId !== input.runId)
      return reject(input.runId, 'NOT_ACTIVE', `run ${input.runId} is not active`);
    if (input.type === 'cancel') active.cancel();
    else active.forward(input.command);
  };

  const reader = openNdjson(opts.stdin, {
    maxBytes,
    signal: opts.signal,
    onOverflow: (max) => reject('', 'INVALID_COMMAND', `input line exceeds ${max} bytes`),
  });
  emit({ type: 'ready' });
  try {
    for (let line = await reader.next(); line !== null; line = await reader.next())
      handleLine(line);
  } finally {
    await active?.shutdown();
    reader.close();
  }
}

if (isEntry(import.meta.url)) {
  const ac = new AbortController();
  for (const s of ['SIGTERM', 'SIGINT'] as const) process.once(s, () => ac.abort());
  void runSupervisor({ stdin: process.stdin, stdout: process.stdout, signal: ac.signal })
    .then(() => {
      process.exitCode = 0;
    })
    .catch((err: unknown) => {
      process.stderr.write(`[supervisor] ${S.errorText(err)}\n`);
      process.exitCode = 1;
    })
    .finally(() => process.stdin.destroy());
}
