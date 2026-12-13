import { readdirSync, readFileSync } from 'node:fs';

import * as S from '@agentport/shared';
import * as Bun from 'bun';

import {
  buildSupervisorFallbackFrame,
  capMarked,
  RUNNER_OUTPUT_MAX_BYTES,
  serializeChatEventLines,
  serializeSupervisorOutputLines,
  wrapRunnerEventLine,
} from './framing.js';
import { isEntry, pumpNdjson } from './ndjson.js';
import type { RunnerSessionHandle, RunnerSessionOptions } from './runner.js';

type StartInput = Extract<S.SupervisorInput, { type: 'start' }>;
type RejectCode = Extract<S.SupervisorOutput, { type: 'rejected' }>['code'];
type ProcEntry = { pid: number; ppid: number; pgid: number; state: string; comm: string };
type StartRunnerFn = (opts: RunnerSessionOptions) => RunnerSessionHandle;

export interface RunSupervisorOptions {
  warmRunnerTtlMs?: number;
  stdin?: AsyncIterable<Uint8Array | string> | ReadableStream<Uint8Array>;
  writeStdout?: (chunk: string) => void;
  writeStderr?: (chunk: string) => void;
  startRunner?: StartRunnerFn;
  hasStrayProcesses?: () => boolean;
  settleProcessTree?: () => Promise<S.ExecutionSettlement>;
}

const DEFAULT_WARM_RUNNER_TTL_MS = 15_000;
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
const envEquals = (a: Record<string, string>, b: Record<string, string>) => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
};
const parseWarmRunnerTtlMs = (raw: string | undefined): number => {
  if (raw === undefined || raw.trim() === '') return DEFAULT_WARM_RUNNER_TTL_MS;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_WARM_RUNNER_TTL_MS;
};

function scanProcChildren(keepWarm: boolean): ProcEntry[] {
  const entries = process.platform === 'linux' ? quietly(() => readdirSync('/proc')) : undefined;
  if (!entries) return [];
  const byPid = new Map<number, ProcEntry>();
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue;
    const raw = quietly(() => readFileSync(`/proc/${e}/stat`, 'utf8'));
    const [start, end] = raw ? [raw.indexOf('('), raw.lastIndexOf(')')] : [-1, -1];
    if (!raw || start === -1 || end === -1) continue;
    const [state, pp, pg] = raw.slice(end + 2).split(' ');
    const [ppid, pgid] = [Number(pp), Number(pg)];
    if (state && Number.isFinite(ppid) && Number.isFinite(pgid)) {
      const pid = Number(e);
      byPid.set(pid, { pid, ppid, pgid, state, comm: raw.slice(start + 1, end) });
    }
  }
  const dedicated = process.pid === 1 || process.ppid === 1;
  const descends = (pid: number) => {
    for (
      let id = pid, seen = new Set<number>(), c = byPid.get(id);
      c && !seen.has(id);
      id = c.ppid, c = byPid.get(id)
    ) {
      if (c.ppid === process.pid) return true;
      if (c.ppid <= 1) return false;
      seen.add(id);
    }
    return false;
  };
  let warmClaudeKept = false;
  const live: ProcEntry[] = [];
  for (const entry of [...byPid.values()].sort((a, b) => a.pid - b.pid)) {
    const match = descends(entry.pid) || (dedicated && entry.ppid === 1);
    if (entry.pid === process.pid || entry.pid === 1 || entry.state === 'Z' || !match) continue;
    if (keepWarm && !warmClaudeKept && entry.ppid === process.pid && entry.comm === 'claude') {
      warmClaudeKept = true;
      continue;
    }
    live.push(entry);
  }
  return live;
}

function signalLiveChildren(entries: readonly ProcEntry[], sig: NodeJS.Signals) {
  const groups = new Set<number>();
  for (const e of entries) {
    if (e.pgid > 1 && e.pgid !== process.pid && e.pgid !== process.ppid) groups.add(e.pgid);
  }
  for (const pgid of groups) quietly(() => process.kill(-pgid, sig));
  for (const e of entries) {
    if (e.pid > 1 && e.pid !== process.pid) quietly(() => process.kill(e.pid, sig));
  }
}

async function settleChildProcesses(): Promise<S.ExecutionSettlement> {
  let live = scanProcChildren(false);
  if (live.length) {
    signalLiveChildren(live, 'SIGTERM');
    for (const end = Date.now() + GRACE_MS; Date.now() < end && live.length; live = scanProcChildren(false))
      await Bun.sleep(50);
  }
  if (live.length) {
    signalLiveChildren(live, 'SIGKILL');
    for (const end = Date.now() + KILL_CHECK_MS; Date.now() < end && live.length; live = scanProcChildren(false))
      await Bun.sleep(50);
  }
  return live.length === 0
    ? { state: 'stopped', code: 0, signal: null }
    : {
        state: 'unconfirmed',
        error: `processes still running after ${GRACE_MS}ms + SIGKILL: ${live.map((e) => e.pid).join(', ')}`,
      };
}

let cachedStartRunner: StartRunnerFn | undefined;
async function loadStartRunner(): Promise<StartRunnerFn> {
  if (!cachedStartRunner) {
    const mod = await import('./runner.js');
    cachedStartRunner = mod.startRunnerSession;
  }
  return cachedStartRunner;
}

export async function runSupervisor(signal?: AbortSignal, opts: RunSupervisorOptions = {}): Promise<void> {
  const warmRunnerTtlMs = opts.warmRunnerTtlMs ?? parseWarmRunnerTtlMs(process.env.AGENTPORT_WARM_RUNNER_TTL_MS);
  const writeOut = opts.writeStdout ?? ((chunk: string) => void process.stdout.write(chunk));
  const writeErr = opts.writeStderr ?? ((chunk: string) => void process.stderr.write(chunk));
  const hasStray = opts.hasStrayProcesses ?? (() => scanProcChildren(true).length > 0);
  const settleTree = opts.settleProcessTree ?? settleChildProcesses;
  const writeRawJson = (v: unknown) => writeOut(`${JSON.stringify(v)}\n`);
  const emit = (o: S.SupervisorOutput): boolean => {
    const serialized = serializeSupervisorOutputLines(o, MAX_BYTES);
    if (!serialized.ok) return false;
    for (const line of serialized.lines) writeOut(`${line}\n`);
    return true;
  };
  const reject = (runId: string, code: RejectCode, message: string) => {
    if (!emit({ type: 'rejected', runId, code, message })) {
      writeRawJson({ type: 'rejected', runId: '', code, message: capMarked(message, 4_096) });
    }
  };
  const stderr = (runId: string, text: string) => {
    const frame: Extract<S.SupervisorOutput, { type: 'stderr' }> = { type: 'stderr', runId, text };
    if (!emit(frame)) writeRawJson(buildSupervisorFallbackFrame(frame));
  };

  const internalAc = new AbortController();
  let fatalError: string | undefined;
  const stopSignal = signal ? AbortSignal.any([signal, internalAc.signal]) : internalAc.signal;

  let active: ReturnType<typeof createInProcessRun> | undefined;
  let warm: ReturnType<typeof createInProcessRun> | undefined;
  let warmTimer: NodeJS.Timeout | undefined;
  let chain = Promise.resolve();

  const clearWarmTimer = () => {
    if (!warmTimer) return;
    clearTimeout(warmTimer);
    warmTimer = undefined;
  };
  const scheduleWarmEvict = (target: ReturnType<typeof createInProcessRun>) => {
    clearWarmTimer();
    if (warmRunnerTtlMs <= 0 || stopSignal.aborted) return;
    warmTimer = setTimeout(() => {
      warmTimer = undefined;
      chain = chain.then(async () => {
        if (warm !== target || active !== undefined || stopSignal.aborted) return;
        warm = undefined;
        const st = await target.shutdown();
        if (st.state !== 'stopped') {
          fatalError = `warm runner eviction failed: ${st.error}`;
          writeErr(`[supervisor] ${fatalError}\n`);
          internalAc.abort();
        }
      });
    }, warmRunnerTtlMs);
    warmTimer.unref();
  };

  function createInProcessRun(input: StartInput, startRunner: StartRunnerFn) {
    const [persistentKey, baseEnv] = [input.task.persistentKey, { ...input.env }];
    let [runId, lastRunId] = [input.runId, input.runId];
    let sessionId: string | undefined;
    let [cancelling, exited, turnActive, sawRunFinished, usedNextTurn, readyToEmit] = [
      false,
      false,
      true,
      false,
      false,
      false,
    ];
    let pendingIdle: { fired: boolean; sessionId?: string | undefined } = { fired: false };
    const bufferedEvents: S.ChatEvent[] = [];
    let outputError: string | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let settlementResult: S.ExecutionSettlement = { state: 'stopped', code: 0, signal: null };
    const sessionAc = new AbortController();

    const clearKillTimer = () => {
      if (!killTimer) return;
      clearTimeout(killTimer);
      killTimer = undefined;
    };
    let session!: RunnerSessionHandle;
    const triggerAbort = () => {
      cancelling = true;
      sessionAc.abort();
      session?.closeInput();
      session?.abort();
      if (!killTimer && !exited) {
        killTimer = setTimeout(() => {
          killTimer = undefined;
          if (!exited) signalLiveChildren(scanProcChildren(false), 'SIGKILL');
        }, GRACE_MS);
        killTimer.unref();
      }
    };
    const failOversize = (reason: string) => {
      if (outputError) return;
      outputError = capMarked(reason, 4_096);
      if (turnActive && !sawRunFinished) {
        sawRunFinished = true;
        const sid = sessionId ? { sessionId } : {};
        const sent = emit({
          type: 'event',
          runId,
          event: { type: 'run_finished', status: 'failed', failureKind: 'infra', error: outputError, ...sid },
        });
        if (!sent) stderr(runId, `[supervisor] ${outputError}\n`);
      }
      triggerAbort();
    };
    const onRunnerLog = (msg: string) => stderr(lastRunId, `[runner] ${msg}\n`);
    const deliverEvent = (ev: S.ChatEvent) => {
      if (outputError) return;
      if (ev.type === 'run_finished') [sawRunFinished, sessionId] = [true, ev.sessionId ?? sessionId];
      if (!turnActive) return;
      for (const line of serializeChatEventLines(ev, RUNNER_MAX_BYTES, onRunnerLog)) {
        const wrapped = wrapRunnerEventLine(runId, line, RUNNER_MAX_BYTES, MAX_BYTES);
        if (!wrapped.ok) return failOversize(wrapped.reason);
        writeOut(`${wrapped.line}\n`);
      }
    };
    const onEvent = (ev: S.ChatEvent) => {
      if (!readyToEmit) bufferedEvents.push(ev);
      else deliverEvent(ev);
    };
    const deliverTurnIdle = (idleSessionId?: string) => {
      if (idleSessionId) sessionId = idleSessionId;
      // 非预期 idle 或除单 claude 外存在遗留子进程时，强制标准退出清理确保零孤儿残留。
      const okKeep = turnActive && !cancelling && !outputError && sawRunFinished && persistentKey !== undefined;
      if (!okKeep || hasStray()) {
        if (turnActive && !cancelling) triggerAbort();
        return;
      }
      turnActive = false;
      if (active === handle) active = undefined;
      warm = handle;
      emit({ type: 'settled', runId, code: 0, signal: null, stopped: true });
      scheduleWarmEvict(handle);
    };
    const onTurnIdle = (idleSessionId?: string) => {
      if (!readyToEmit) pendingIdle = { fired: true, sessionId: idleSessionId };
      else deliverTurnIdle(idleSessionId);
    };

    session = startRunner({
      task: input.task,
      env: input.env,
      signal: sessionAc.signal,
      onEvent,
      onTurnIdle,
      onLog: onRunnerLog,
    });
    emit({ type: 'started', runId });
    readyToEmit = true;

    const handle = {
      get runId() {
        return runId;
      },
      canReuseFor(next: StartInput) {
        const alive = !exited && !cancelling && !outputError;
        const sameSess = sessionId !== undefined && next.task.resumeSessionId === sessionId;
        const sameKey = persistentKey !== undefined && next.task.persistentKey === persistentKey;
        return alive && !turnActive && sameKey && sameSess && envEquals(baseEnv, next.env);
      },
      beginNextTurn(next: StartInput) {
        if (exited || cancelling || outputError || turnActive) return false;
        runId = lastRunId = next.runId;
        [sawRunFinished, turnActive, usedNextTurn] = [false, true, true];
        const { prompt, userMessageUuid, dynamicMcpServers } = next.task;
        emit({ type: 'started', runId: next.runId });
        session.sendCommand({
          type: 'next_turn',
          runId: next.runId,
          prompt,
          userMessageUuid,
          ...(dynamicMcpServers ? { dynamicMcpServers } : {}),
        } satisfies S.RunnerNextTurn);
        return true;
      },
      cancel() {
        if (!cancelling && !exited && turnActive) triggerAbort();
      },
      forward(cmd: S.SandboxInputCommand) {
        if (exited || cancelling || !turnActive)
          return reject(runId, 'NOT_ACTIVE', `run ${runId} is no longer accepting input`);
        session.sendCommand(cmd);
      },
      async shutdown(): Promise<S.ExecutionSettlement> {
        if (!exited) {
          session.closeInput();
          triggerAbort();
          await Promise.race([session.done, Bun.sleep(GRACE_MS + KILL_CHECK_MS)]);
          if (!exited) {
            signalLiveChildren(scanProcChildren(false), 'SIGKILL');
            await Promise.race([session.done, Bun.sleep(KILL_CHECK_MS)]);
          }
        }
        await finish;
        return settlementResult;
      },
    };

    const clear = () => {
      clearKillTimer();
      if (active === handle) active = undefined;
      if (warm === handle) {
        clearWarmTimer();
        warm = undefined;
      }
    };
    active = handle;
    for (const ev of bufferedEvents.splice(0)) deliverEvent(ev);
    if (pendingIdle.fired) deliverTurnIdle(pendingIdle.sessionId);
    const finish = (async () => {
      await session.done.catch((err: unknown) =>
        stderr(lastRunId, `[supervisor] runner crashed: ${S.errorText(err)}\n`),
      );
      exited = true;
      clearKillTimer();
      if (warm === handle) {
        clearWarmTimer();
        warm = undefined;
      }
      let st = await settleTree();
      if (outputError) st = { state: 'unconfirmed', error: outputError };
      settlementResult = st;
      if (turnActive) {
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
            : { type: 'settled', runId, code: null, signal: null, stopped: false, error: st.error };
        if (!emit(settledFrame)) writeRawJson(buildSupervisorFallbackFrame(settledFrame));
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
      clearWarmTimer();
      if (warm) {
        const prev = warm;
        warm = undefined;
        if (prev.canReuseFor(input)) {
          active = prev;
          if (prev.beginNextTurn(input)) return;
          if (active === prev) active = undefined;
        }
        const st = await prev.shutdown();
        if (st.state !== 'stopped') {
          reject(input.runId, 'SPAWN_FAILED', st.error);
          internalAc.abort();
          return;
        }
      }
      try {
        const startRunner = opts.startRunner ?? (await loadStartRunner());
        createInProcessRun(input, startRunner);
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
  if (stopSignal.aborted) return;
  const stdin = pumpNdjson(opts.stdin ?? process.stdin, {
    maxBytes: MAX_BYTES,
    onLine: (line) => {
      if (!stopSignal.aborted) chain = chain.then(() => handleLine(line));
    },
    onOverflow: (max) => reject('', 'INVALID_COMMAND', `input line exceeds ${max} bytes`),
    onError: (err) => writeErr(`[supervisor] stdin error: ${S.errorText(err)}\n`),
  });
  const aborted = new Promise<void>((r) => {
    if (stopSignal.aborted) r();
    else stopSignal.addEventListener('abort', () => r(), { once: true });
  });
  try {
    await Promise.race([stdin.done, aborted]);
    stdin.stop();
    await chain;
  } finally {
    clearWarmTimer();
    await (active ?? warm)?.shutdown();
  }
  if (fatalError !== undefined) throw new Error(fatalError);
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
