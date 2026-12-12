import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { resolveMainCheckoutRoot } from './test-env.js';

const ROOT = resolve(import.meta.dir, '..');
const FORMAL_DIR = join(ROOT, 'formal');
export const TLA_JAR_NAME = 'tla2tools-1.7.4.jar';
const JAR_PATH = join(ROOT, '.cache', TLA_JAR_NAME);
const JAR_URL = 'https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar';
const JAR_SHA256 = '936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88';
const HEAVY_WORKERS = Math.min(8, Math.max(4, availableParallelism() - 2));

type CheckSpec = readonly [string, string, string, (string | undefined)?, (number | undefined)?, (true | undefined)?];

const RUN = ['agent-run-lifecycle', 'AgentRunLifecycle.tla'] as const;
const SYNC = ['scheduler-sync', 'SchedulerSync.tla'] as const;
const CHECKS: readonly CheckSpec[] = [
  [...RUN, 'AgentRunLifecycle', undefined, HEAVY_WORKERS, true],
  [...RUN, 'BugWorkerClaimRunning', 'NoDoubleExecution'],
  [...RUN, 'BugPendingFinishOverwrite', 'NoPendingFinishOverwrite', 2],
  [...RUN, 'BugDoubleTerminalClaim', 'AtMostOneTerminalWinner', 2],
  [...RUN, 'FindingNoStuckEnqueueFailure', 'NoStuckEnqueueFailure'],
  [...RUN, 'FindingEnqueueOkImpliesJobWasActive', 'EnqueueOkImpliesJobWasActive'],
  [...SYNC, 'SchedulerSync'],
  [...SYNC, 'BugConcurrentSync', 'NoStaleOverwrite'],
];

const isFile = (p: string) => Boolean(statSync(p, { throwIfNoEntry: false })?.isFile());
const sha256 = (bytes: ArrayBuffer | Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex');

export function findLocalTlaJar(root: string): string | null {
  const localJar = join(root, '.cache', TLA_JAR_NAME);
  if (isFile(localJar)) return localJar;
  const mainRoot = resolveMainCheckoutRoot(root);
  const mainJar = mainRoot ? join(mainRoot, '.cache', TLA_JAR_NAME) : null;
  return mainJar && isFile(mainJar) ? mainJar : null;
}

const macJvms = (dir: string) => {
  try {
    return readdirSync(dir)
      .sort()
      .reverse()
      .map((e) => join(dir, e, 'Contents', 'Home', 'bin', 'java'));
  } catch {
    return [];
  }
};

function resolveJava17(): string {
  const cands = [
    process.env.JAVA,
    process.env.JAVA_HOME && join(process.env.JAVA_HOME, 'bin', 'java'),
    ...(process.env.HOME ? macJvms(join(process.env.HOME, 'Library/Java/JavaVirtualMachines')) : []),
    ...macJvms('/Library/Java/JavaVirtualMachines'),
    Bun.which('java'),
  ];
  for (const bin of cands) {
    if (!bin || !isFile(bin)) continue;
    const p = Bun.spawnSync([bin, '-version'], { stdout: 'pipe', stderr: 'pipe' });
    const out = `${p.stdout.toString()}\n${p.stderr.toString()}`;
    const m = p.exitCode === 0 ? out.match(/version\s+"(\d+)(?:\.(\d+))?/i) : null;
    const major = m ? (Number(m[1]) === 1 && m[2] ? Number(m[2]) : Number(m[1])) : null;
    if (major !== null && major >= 17) return bin;
  }
  throw new Error('Java 17+ not found. Set JAVA=/path/to/java (JDK 17+).');
}

async function ensureJar(): Promise<string> {
  const local = findLocalTlaJar(ROOT);
  if (local && sha256(await Bun.file(local).arrayBuffer()) === JAR_SHA256) return local;
  mkdirSync(dirname(JAR_PATH), { recursive: true });
  const res = await fetch(JAR_URL);
  if (!res.ok) throw new Error(`Failed to download tla2tools.jar: ${res.status} ${res.statusText}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (sha256(bytes) !== JAR_SHA256) throw new Error('tla2tools.jar SHA-256 mismatch');
  await Bun.write(JAR_PATH, bytes);
  return JAR_PATH;
}

async function runTlc(javaBin: string, jarPath: string, [dir, tla, name, , workers = 1, heavy]: CheckSpec) {
  const metaDir = mkdtempSync(join(tmpdir(), 'agentport-tlc-'));
  const javaTmp = join(metaDir, 'tmp');
  mkdirSync(javaTmp);
  const jvm = heavy ? ['-XX:+UseParallelGC'] : ['-XX:TieredStopAtLevel=1', '-Xms64m', '-Xmx256m', '-XX:+UseSerialGC'];
  const tlc = ['-nowarning', '-cleanup', '-workers', String(workers), ...(workers > 1 ? ['-fpbits', '3'] : [])];
  try {
    const cmd = [javaBin, `-Djava.io.tmpdir=${javaTmp}`, ...jvm, '-cp', jarPath, 'tlc2.TLC', ...tlc];
    cmd.push('-metadir', metaDir, '-config', join(FORMAL_DIR, dir, `${name}.cfg`), join(FORMAL_DIR, dir, tla));
    const proc = Bun.spawn(cmd, { stdout: 'pipe', stderr: 'pipe' });
    const [out, err, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, output: `${out}\n${err}` };
  } finally {
    rmSync(metaDir, { recursive: true, force: true });
  }
}

const summarize = (out: string) => {
  const st = out.match(/(\d+)\s+states generated,\s+(\d+)\s+distinct states found/);
  const dp = out.match(/The depth of the complete state graph search is (\d+)/);
  const fin = out.match(/Finished in ([^\s]+)\s/);
  return [st && `${st[1]} states / ${st[2]} distinct`, dp && `depth ${dp[1]}`, fin?.[1]].filter(Boolean).join(', ');
};

async function main() {
  const started = performance.now();
  const [javaBin, jarPath] = [resolveJava17(), await ensureJar()];
  const outcomes = new Map<CheckSpec, { exitCode: number; output: string }>();
  const short = CHECKS.filter((c) => !c[5]);
  let cursor = 0;

  await Promise.all([
    ...CHECKS.filter((c) => c[5]).map(async (c) => void outcomes.set(c, await runTlc(javaBin, jarPath, c))),
    ...Array.from({ length: Math.min(4, short.length) }, async () => {
      for (let c = short[cursor++]; c; c = short[cursor++]) outcomes.set(c, await runTlc(javaBin, jarPath, c));
    }),
  ]);

  let failed = false;
  for (const c of CHECKS) {
    const res = outcomes.get(c);
    if (!res) throw new Error(`Missing TLC outcome for ${c[2]}`);
    const [, , name, inv] = c;
    const summary = summarize(res.output);
    const violated = inv ? `Invariant ${inv} is violated` : '';
    const ok = inv ? res.exitCode !== 0 && res.output.includes(violated) : res.exitCode === 0;
    if (ok) console.log(inv ? `BUG-RED ${name} (${violated}; ${summary})` : `PASS ${name} (${summary})`);
    else {
      failed = true;
      const msg = !inv
        ? ` (exit ${res.exitCode})\n${res.output}`
        : res.exitCode === 0
          ? `: expected violation of ${inv}, but TLC passed`
          : `: expected "${violated}", got exit ${res.exitCode}\n${res.output}`;
      console.error(`FAIL ${name}${msg}`);
    }
  }
  console.log(`formal verification finished in ${((performance.now() - started) / 1000).toFixed(1)}s`);
  if (failed) process.exit(1);
}

if (import.meta.main) await main();
