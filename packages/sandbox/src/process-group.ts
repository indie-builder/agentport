import { readdirSync, readFileSync } from 'node:fs';
import type { ExecutionSettlement } from '@agentport/shared';
import * as Bun from 'bun';

export interface RunExit {
  code: number | null;
  signal: string | null;
}

interface ProcInfo {
  pid: number;
  ppid: number;
  pgid: number;
  state: string;
}

export function signalGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined || pid <= 1 || pid === process.pid) return;
  try {
    process.kill(-pid, signal);
  } catch {}
}

/** 解析 /proc/<pid>/stat：进程名可能含空格/括号，从最后一个 ')' 之后取字段。 */
function procTable(): ProcInfo[] | undefined {
  if (process.platform !== 'linux') return undefined;
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return undefined;
  }
  const table: ProcInfo[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const raw = readFileSync(`/proc/${entry}/stat`, 'utf8');
      const end = raw.lastIndexOf(')');
      if (end === -1) continue;
      const [state, ppidText, pgidText] = raw.slice(end + 2).split(' ');
      const ppid = Number(ppidText);
      const pgid = Number(pgidText);
      if (state !== undefined && Number.isFinite(ppid) && Number.isFinite(pgid)) {
        table.push({ pid: Number(entry), ppid, pgid, state });
      }
    } catch {}
  }
  return table;
}

function descendsFrom(pid: number, ancestor: number, byPid: Map<number, ProcInfo>): boolean {
  const seen = new Set<number>();
  for (let cur = byPid.get(pid); cur && !seen.has(cur.pid); cur = byPid.get(cur.ppid)) {
    if (cur.ppid === ancestor) return true;
    if (cur.ppid <= 1) return false;
    seen.add(cur.pid);
  }
  return false;
}

function liveProcesses(rootPid: number): number[] {
  const table = procTable();
  if (table === undefined) {
    // 非 Linux 没有 /proc：只能按独立进程组判断是否还有成员。
    if (rootPid <= 1 || rootPid === process.pid) return [];
    try {
      process.kill(-rootPid, 0);
      return [rootPid];
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM' ? [rootPid] : [];
    }
  }
  const byPid = new Map(table.map((info) => [info.pid, info]));
  // 只有专用容器里（supervisor 是 PID1 或 PID1 的直接子进程）才能把 PID1 的
  // 其他子进程当作本轮 setsid 后回挂的残留；宿主机/CI 上这样会误杀无关进程。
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

export async function settleRun(
  rootPid: number | undefined,
  graceMs: number,
  exit: RunExit,
): Promise<ExecutionSettlement> {
  if (rootPid === undefined) return { state: 'stopped', code: exit.code, signal: exit.signal };
  let live = liveProcesses(rootPid);
  if (live.length > 0) {
    signalGroup(rootPid, 'SIGTERM');
    for (const pid of live) {
      if (pid > 1 && pid !== process.pid) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {}
      }
    }
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline && live.length > 0) {
      await Bun.sleep(50);
      live = liveProcesses(rootPid);
    }
  }
  return live.length === 0
    ? { state: 'stopped', code: exit.code, signal: exit.signal }
    : {
        state: 'unconfirmed',
        error: `processes still running after ${graceMs}ms: ${live.join(', ')}`,
      };
}
