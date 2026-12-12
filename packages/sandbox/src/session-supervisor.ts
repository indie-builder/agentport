import { readdirSync, readFileSync } from 'node:fs';

import * as S from '@agentport/shared';
import * as Bun from 'bun';

import {
  buildSupervisorFallbackFrame,
  capMarked,
  RUNNER_OUTPUT_MAX_BYTES,
  serializeSupervisorOutputLines,
  wrapRunnerEventLine,
} from './framing.js';
import { isEntry, pumpNdjson, pumpStream, writeJson } from './ndjson.js';

type RunExit = { code: number | null; signal: string | null };
type StartInput = Extract<S.SupervisorInput, { type: 'start' }>;
type RejectCode = Extract<S.SupervisorOutput, { type: 'rejected' }>['code'];

const RUNNER_PATH = Bun.fileURLToPath(new URL('./runner.js', import.meta.url));
const [GRACE_MS, KILL_CHECK_MS, MAX_BYTES, RUNNER_MAX_BYTES] = [
  S.SUPERVISOR_CANCEL_GRACE_MS,
  500,
  S.SUPERVISOR_INPUT_MAX_BYTES,
  RUNNER_OUTPUT_MAX_BYTES,
];
const quietly = <T>(fn: () => T): T | undefined => {
  try {
    return fn();
  } catch {
    return undefined;
  }
};
const sigGroup = (pid: number | undefined, sig: NodeJS.Signals) =>
  pid && pid > 1 && pid !== process.pid ? quietly(() => process.kill(-pid, sig)) : undefined;
const envEquals = (a: Record<string, string>, b: Record<string, string>) => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
};

function liveProcesses(rootPid: number, keepWarm = false): number[] {
  const entries = process.platform === 'linux' ? quietly(() => readdirSync('/proc')) : undefined;
  if (!entries) {
    if (keepWarm || rootPid <= 1 || rootPid === process.pid) return [];
    try {
      process.kill(-rootPid, 0);
      return [rootPid];
    } catch (err) {
      return S.hasErrorCode(err, 'EPERM') ? [rootPid] : [];
    }
  }
  const byPid = new Map<number, [number, number, string, string]>();
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue;
    const raw = quietly(() => readFileSync(`/proc/${e}/stat`, 'utf8'));
    const [start, end] = raw ? [raw.indexOf('('), raw.lastIndexOf(')')] : [-1, -1];
    if (!raw || start === -1 || end === -1) continue;
    const [state, pp, pg] = raw.slice(end + 2).split(' ');
    const [ppid, pgid] = [Number(pp), Number(pg)];
    if (state && Number.isFinite(ppid) && Number.isFinite(pgid))
      byPid.set(Number(e), [ppid, pgid, state, raw.slice(start + 1, end)]);
  }
  const dedicated = process.pid === 1 || process.ppid === 1;
  const descends = (pid: number) => {
    for (let id = pid, seen = new Set<number>(), c = byPid.get(id); c && !seen.has(id); id = c[0], c = byPid.get(id)) {
      if (c[0] === rootPid) return true;
      if (c[0] <= 1) return false;
      seen.add(id);
    }
    return false;
  };
  let warmClaudeKept = false;
  const live: number[] = [];
  for (const [pid, [ppid, pgid, state, comm]] of [...byPid.entries()].sort((a, b) => a[0] - b[0])) {
    const match = pgid === rootPid || descends(pid) || (dedicated && ppid === 1);
    if (pid === process.pid || pid === 1 || state === 'Z' || !match || (keepWarm && pid === rootPid)) continue;
    if (keepWarm && !warmClaudeKept && ppid === rootPid && comm === 'claude') {
      warmClaudeKept = true;
      continue;
    }
    live.push(pid);
  }
  return live;
}

async function settleRun(rootPid: number | undefined, exit: RunExit): Promise<S.ExecutionSettlement> {
  if (rootPid === undefined) return { state: 'stopped', ...exit };
  let live = liveProcesses(rootPid);
  if (live.length) {
    sigGroup(rootPid, 'SIGTERM');
    for (const pid of live) if (pid > 1 && pid !== process.pid) quietly(() => process.kill(pid, 'SIGTERM'));
    for (const end = Date.now() + GRACE_MS; Date.now() < end && live.length; live = liveProcesses(rootPid))
      await Bun.sleep(50);
  }
  if (live.length) {
    sigGroup(rootPid, 'SIGKILL');
    for (const pid of live) if (pid > 1 && pid !== process.pid) quietly(() => process.kill(pid, 'SIGKILL'));
    for (const end = Date.now() + KILL_CHECK_MS; Date.now() < end && live.length; live = liveProcesses(rootPid))
      await Bun.sleep(50);
  }
  return live.length === 0
    ? { state: 'stopped', ...exit }
    : { state: 'unconfirmed', error: `processes still running after ${GRACE_MS}ms + SIGKILL: ${live.join(', ')}` };
}

export async function runSupervisor(signal?: AbortSignal): Promise<void> {
  const emit = (o: S.SupervisorOutput): boolean => {
    const serialized = serializeSupervisorOutputLines(o, MAX_BYTES);
    if (!serialized.ok) return false;
    for (const line of serialized.lines) process.stdout.write(`${line}\n`);
    return true;
  };
  const reject = (runId: string, code: RejectCode, message: string) => {
    if (!emit({ type: 'rejected', runId, code, message })) {
      writeJson({ type: 'rejected', runId: '', code, message: capMarked(message, 4_096) });
    }
  };
  const stderr = (runId: string, text: string) => {
    const frame: Extract<S.SupervisorOutput, { type: 'stderr' }> = { type: 'stderr', runId, text };
    if (!emit(frame)) writeJson(buildSupervisorFallbackFrame(frame));
  };
  let active: ReturnType<typeof spawnRun> | undefined;
  let warm: ReturnType<typeof spawnRun> | undefined;

  function spawnRun(input: StartInput) {
    const [persistentKey, baseEnv] = [input.task.persistentKey, { ...input.env }];
    let [runId, lastRunId] = [input.runId, input.runId];
    let sessionId: string | undefined;
    const proc = Bun.spawn([process.execPath, RUNNER_PATH], {
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...input.env },
    });
    const [exitP, startP] = [Promise.withResolvers<RunExit>(), Promise.withResolvers<void>()];
    let [everStarted, turnStarted, startSettled, cancelling] = [false, false, false, false];
    let [exited, turnActive, sawRunFinished, usedNextTurn] = [false, true, false, false];
    let turnStartP: Promise<void> = startP.promise;
    let [startError, outputError] = [undefined as string | undefined, undefined as string | undefined];

    let sendChain: Promise<void> = Promise.resolve();
    const send = (v: unknown): Promise<void> => {
      const payload = `${JSON.stringify(v)}\n`;
      const run = async () => {
        await proc.stdin.write(payload);
        await proc.stdin.flush();
      };
      const next = sendChain.then(run, run);
      sendChain = next.catch(() => undefined);
      return next;
    };
    const term = () => quietly(() => proc.kill('SIGTERM'));
    const cancelProc = () => ((cancelling = true), term());
    const endStdin = () => quietly(() => void Promise.resolve(proc.stdin.end()).catch(() => {}));
    const failStart = (error: string) => {
      if (startSettled) return;
      [startSettled, startError] = [true, error];
      startP.resolve();
    };
    const isFastTextDelta = (v: unknown): boolean => {
      if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
      const o = v as Record<string, unknown>;
      if (o.type !== 'text_delta' || typeof o.text !== 'string') return false;
      if (
        o.blockIndex !== undefined &&
        (typeof o.blockIndex !== 'number' || !Number.isInteger(o.blockIndex) || o.blockIndex < 0)
      )
        return false;
      if (o.sdkUuid !== undefined && typeof o.sdkUuid !== 'string') return false;
      if (o.parentToolUseId !== undefined && typeof o.parentToolUseId !== 'string') return false;
      if (o.streamBlockId !== undefined && typeof o.streamBlockId !== 'string') return false;
      return true;
    };
    const failOversize = (reason: string) => {
      if (outputError) return;
      outputError = capMarked(reason, 4_096);
      out.stop();
      if (turnActive && turnStarted && !sawRunFinished) {
        sawRunFinished = true;
        const sid = sessionId ? { sessionId } : {};
        const sent = emit({
          type: 'event',
          runId,
          event: { type: 'run_finished', status: 'failed', failureKind: 'infra', error: outputError, ...sid },
        });
        if (!sent) stderr(runId, `[supervisor] ${outputError}\n`);
      }
      term();
      setTimeout(() => !exited && sigGroup(proc.pid, 'SIGKILL'), GRACE_MS).unref();
    };
    const onOutLine = (line: string) => {
      if (Buffer.byteLength(line, 'utf8') > RUNNER_MAX_BYTES) {
        return failOversize(`runner output line exceeds ${RUNNER_MAX_BYTES} bytes`);
      }
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        return stderr(lastRunId, '[supervisor] runner emitted non-JSON output\n');
      }
      if (isFastTextDelta(raw)) {
        if (turnActive) {
          const wrapped = wrapRunnerEventLine(runId, line, RUNNER_MAX_BYTES, MAX_BYTES);
          if (!wrapped.ok) return failOversize(wrapped.reason);
          process.stdout.write(`${wrapped.line}\n`);
        }
        return;
      }
      const p = S.runnerOutputSchema.safeParse(raw);
      if (!p.success) return stderr(lastRunId, '[supervisor] runner emitted a non-contract event\n');
      const ev = p.data;
      if (ev.type === 'turn_idle') {
        if (ev.sessionId) sessionId = ev.sessionId;
        // 非预期 idle 或除 runner 与单 claude 外存在遗留子进程时，强制标准退出清理确保零孤儿残留。
        const okKeep = turnActive && !cancelling && sawRunFinished && persistentKey !== undefined;
        if (!okKeep || liveProcesses(proc.pid, true).length > 0) {
          if (turnActive && !cancelling) cancelProc();
          return;
        }
        turnActive = false;
        if (active === handle) active = undefined;
        warm = handle;
        emit({ type: 'settled', runId, code: 0, signal: null, stopped: true });
        return;
      }
      if (turnActive && !emit({ type: 'event', runId, event: ev })) {
        return failOversize(`supervisor wrapped ${ev.type} event exceeds ${MAX_BYTES} bytes`);
      }
      if (ev.type === 'run_finished') [sawRunFinished, sessionId] = [true, ev.sessionId ?? sessionId];
    };
    const out = pumpNdjson(proc.stdout, {
      maxBytes: RUNNER_MAX_BYTES,
      onLine: (line) => !outputError && onOutLine(line),
      onOverflow: () => failOversize(`runner output line exceeds ${RUNNER_MAX_BYTES} bytes`),
      onError: (err) => stderr(lastRunId, `[supervisor] runner stdout error: ${S.errorText(err)}\n`),
    });
    const errStream = pumpStream(
      proc.stderr,
      (t) => stderr(lastRunId, t),
      undefined,
      (err) => process.stderr.write(`[supervisor] runner stderr error: ${S.errorText(err)}\n`),
    );
    const pumpDone = Promise.all([out.done, errStream.done]).then(() => undefined);
    const stopStreams = () => (out.stop(), errStream.stop(), pumpDone);

    void proc.exited.then((code) => {
      exited = true;
      const sig = typeof proc.signalCode === 'string' ? proc.signalCode : null;
      exitP.resolve({ code: proc.signalCode === null ? code : null, signal: sig });
    });
    void send(input.task).then(
      () => {
        if (startSettled) return;
        startSettled = everStarted = turnStarted = true;
        emit({ type: 'started', runId });
        startP.resolve();
      },
      (err: unknown) => failStart(S.errorText(err)),
    );

    const handle = {
      get runId() {
        return runId;
      },
      canReuseFor(next: StartInput) {
        const alive = !exited && proc.exitCode === null && proc.signalCode === null && !cancelling && !outputError;
        const sameSess = sessionId !== undefined && next.task.resumeSessionId === sessionId;
        const sameKey = persistentKey !== undefined && next.task.persistentKey === persistentKey;
        return alive && !turnActive && sameKey && sameSess && envEquals(baseEnv, next.env);
      },
      async beginNextTurn(next: StartInput) {
        if (exited || cancelling || proc.exitCode !== null) return false;
        runId = lastRunId = next.runId;
        [sawRunFinished, turnActive, turnStarted] = [false, true, false];
        const turnP = Promise.withResolvers<void>();
        turnStartP = turnP.promise;
        try {
          const { prompt, userMessageUuid, dynamicMcpServers } = next.task;
          await send({
            type: 'next_turn',
            runId: next.runId,
            prompt,
            userMessageUuid,
            ...(dynamicMcpServers ? { dynamicMcpServers } : {}),
          } satisfies S.RunnerNextTurn);
          if (exited || cancelling) {
            turnActive = false;
            return false;
          }
          turnStarted = usedNextTurn = true;
          emit({ type: 'started', runId: next.runId });
          return true;
        } catch {
          turnActive = false;
          return false;
        } finally {
          turnP.resolve();
        }
      },
      cancel() {
        if (!cancelling && !exited && turnActive) cancelProc();
      },
      forward(cmd: S.SandboxInputCommand) {
        if (exited || proc.exitCode !== null || !turnActive)
          return reject(runId, 'NOT_ACTIVE', `run ${runId} is no longer accepting input`);
        void send(cmd).catch((err: unknown) =>
          reject(runId, 'NOT_ACTIVE', `failed to forward input: ${S.errorText(err)}`),
        );
      },
      async shutdown() {
        if (!exited) {
          endStdin();
          cancelProc();
          await Promise.race([exitP.promise, Bun.sleep(GRACE_MS)]);
          if (!exited) sigGroup(proc.pid, 'SIGKILL');
          await exitP.promise;
        }
        await finish;
      },
    };
    const clear = () => {
      endStdin();
      if (active === handle) active = undefined;
      if (warm === handle) warm = undefined;
    };
    const finish = (async () => {
      const exit = await exitP.promise;
      if (warm === handle) warm = undefined;
      await Promise.race([turnStartP, Bun.sleep(1_000)]);
      failStart(startError ?? 'runner exited before accepting the task');
      if (!everStarted) {
        await stopStreams();
        reject(runId, 'SPAWN_FAILED', startError ?? 'runner failed to start');
        return clear();
      }
      let st = await settleRun(proc.pid, exit);
      const drained = await Promise.race([pumpDone.then(() => true), Bun.sleep(GRACE_MS).then(() => false)]);
      if (!drained) {
        await stopStreams();
        if (st.state === 'stopped')
          st = { state: 'unconfirmed', error: `runner stdio stayed open after ${GRACE_MS}ms` };
      }
      if (outputError) st = { state: 'unconfirmed', error: outputError };
      if (turnActive && turnStarted) {
        const ok0 = st.state === 'stopped' && st.code === 0 && st.signal === null;
        if (usedNextTurn && !sawRunFinished && ok0 && !cancelling) {
          const error = 'warm runner exited before completing next turn';
          const sid = sessionId ? { sessionId } : {};
          emit({
            type: 'event',
            runId,
            event: { type: 'run_finished', status: 'failed', failureKind: 'infra', error, ...sid },
          });
        }
        const settledFrame: Extract<S.SupervisorOutput, { type: 'settled' }> =
          st.state === 'stopped'
            ? { type: 'settled', runId, code: st.code, signal: st.signal, stopped: true }
            : { type: 'settled', runId, ...exit, stopped: false, error: st.error };
        if (!emit(settledFrame)) writeJson(buildSupervisorFallbackFrame(settledFrame));
      }
      clear();
    })();
    return handle;
  }

  const handleLine = async (line: string) => {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return reject('', 'INVALID_COMMAND', 'input is not valid JSON');
    }
    const parsed = S.supervisorInputSchema.safeParse(raw);
    if (!parsed.success) {
      const r = raw as { runId?: unknown } | null;
      const id = typeof raw === 'object' && typeof r?.runId === 'string' ? r.runId : '';
      return reject(id, 'INVALID_COMMAND', parsed.error.issues[0]?.message ?? 'invalid supervisor input');
    }
    const input = parsed.data;
    if (input.type === 'start') {
      if (active) return reject(input.runId, 'BUSY', `run ${active.runId} is still active`);
      if (warm) {
        const prev = warm;
        warm = undefined;
        if (prev.canReuseFor(input)) {
          active = prev;
          if (await prev.beginNextTurn(input)) return;
          if (active === prev) active = undefined;
        }
        await prev.shutdown();
      }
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

  emit({ type: 'ready' });
  if (signal?.aborted) return;
  let chain = Promise.resolve();
  const stdin = pumpNdjson(process.stdin, {
    maxBytes: MAX_BYTES,
    onLine: (line) => {
      if (!signal?.aborted) chain = chain.then(() => handleLine(line));
    },
    onOverflow: (max) => reject('', 'INVALID_COMMAND', `input line exceeds ${max} bytes`),
    onError: (err) => process.stderr.write(`[supervisor] stdin error: ${S.errorText(err)}\n`),
  });
  const aborted = signal
    ? new Promise<void>((r) => signal.addEventListener('abort', () => r(), { once: true }))
    : stdin.done;
  try {
    await Promise.race([stdin.done, aborted]);
    stdin.stop();
    await chain;
  } finally {
    await (active ?? warm)?.shutdown();
  }
}

if (isEntry(import.meta.url)) {
  const ac = new AbortController();
  for (const s of ['SIGTERM', 'SIGINT'] as const) process.once(s, () => ac.abort());
  try {
    await runSupervisor(ac.signal);
    process.exitCode = 0;
  } catch (err) {
    process.stderr.write(`[supervisor] ${S.errorText(err)}\n`);
    process.exitCode = 1;
  } finally {
    process.stdin.destroy();
  }
}
