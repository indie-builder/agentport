import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const FORMAL_DIR = join(ROOT, 'formal');
const JAR_PATH = join(ROOT, '.cache', 'tla2tools-1.7.4.jar');
const JAR_URL = 'https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar';
const JAR_SHA256 = '936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88';
const HEAVY_WORKERS = Math.min(4, Math.max(2, Math.floor(availableParallelism() / 3)));

type CheckSpec = {
  name: string;
  dir: string;
  tla: string;
  cfg: string;
  workers?: number;
  kind: 'pass' | 'expect-fail' | 'finding';
  invariant?: string;
};

const CHECKS: CheckSpec[] = [
  {
    kind: 'pass',
    name: 'AgentRunLifecycle',
    dir: 'agent-run-lifecycle',
    tla: 'AgentRunLifecycle.tla',
    cfg: 'AgentRunLifecycle.cfg',
    workers: HEAVY_WORKERS,
  },
  {
    kind: 'expect-fail',
    name: 'BugWorkerClaimRunning',
    dir: 'agent-run-lifecycle',
    tla: 'BugWorkerClaimRunning.tla',
    cfg: 'BugWorkerClaimRunning.cfg',
    invariant: 'NoDoubleExecution',
  },
  {
    kind: 'expect-fail',
    name: 'BugPendingFinishOverwrite',
    dir: 'agent-run-lifecycle',
    tla: 'BugPendingFinishOverwrite.tla',
    cfg: 'BugPendingFinishOverwrite.cfg',
    invariant: 'NoPendingFinishOverwrite',
  },
  {
    kind: 'expect-fail',
    name: 'BugDoubleTerminalClaim',
    dir: 'agent-run-lifecycle',
    tla: 'BugDoubleTerminalClaim.tla',
    cfg: 'BugDoubleTerminalClaim.cfg',
    invariant: 'AtMostOneTerminalWinner',
  },
  {
    kind: 'finding',
    name: 'FindingNoStuckEnqueueFailure',
    dir: 'agent-run-lifecycle',
    tla: 'AgentRunLifecycle.tla',
    cfg: 'FindingNoStuckEnqueueFailure.cfg',
    invariant: 'NoStuckEnqueueFailure',
  },
  {
    kind: 'finding',
    name: 'FindingEnqueueOkImpliesJobWasActive',
    dir: 'agent-run-lifecycle',
    tla: 'AgentRunLifecycle.tla',
    cfg: 'FindingEnqueueOkImpliesJobWasActive.cfg',
    invariant: 'EnqueueOkImpliesJobWasActive',
  },
  {
    kind: 'pass',
    name: 'SchedulerSync',
    dir: 'scheduler-sync',
    tla: 'SchedulerSync.tla',
    cfg: 'SchedulerSync.cfg',
  },
  {
    kind: 'expect-fail',
    name: 'BugConcurrentSync',
    dir: 'scheduler-sync',
    tla: 'BugConcurrentSync.tla',
    cfg: 'BugConcurrentSync.cfg',
    invariant: 'NoStaleOverwrite',
  },
];

const macJvms = (base: string) => {
  try {
    return readdirSync(base)
      .sort()
      .reverse()
      .map((e) => join(base, e, 'Contents', 'Home', 'bin', 'java'));
  } catch {
    return [];
  }
};

async function resolveJava17(): Promise<string> {
  const candidates = [
    process.env.JAVA,
    process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', 'java') : undefined,
    ...(process.env.HOME
      ? macJvms(join(process.env.HOME, 'Library', 'Java', 'JavaVirtualMachines'))
      : []),
    ...macJvms('/Library/Java/JavaVirtualMachines'),
    Bun.which('java'),
  ].filter((c): c is string => Boolean(c));
  for (const bin of candidates) {
    if (!(await Bun.file(bin).exists())) continue;
    const proc = Bun.spawnSync([bin, '-version'], { stdout: 'pipe', stderr: 'pipe' });
    if (proc.exitCode !== 0) continue;
    const m = `${proc.stdout.toString()}\n${proc.stderr.toString()}`.match(
      /version\s+"(\d+)(?:\.(\d+))?/i,
    );
    const major = m ? (Number(m[1]) === 1 && m[2] !== undefined ? Number(m[2]) : Number(m[1])) : 0;
    if (major >= 17) return bin;
  }
  throw new Error('Java 17+ not found. Set JAVA=/path/to/java (JDK 17+).');
}

const sha256Hex = (bytes: ArrayBuffer | Uint8Array<ArrayBuffer>) =>
  new Bun.CryptoHasher('sha256').update(bytes).digest('hex');

async function ensureTlaJar(): Promise<string> {
  mkdirSync(dirname(JAR_PATH), { recursive: true });
  if (
    (await Bun.file(JAR_PATH).exists()) &&
    sha256Hex(await Bun.file(JAR_PATH).arrayBuffer()) === JAR_SHA256
  )
    return JAR_PATH;
  const res = await fetch(JAR_URL);
  if (!res.ok) throw new Error(`Failed to download tla2tools.jar: ${res.status} ${res.statusText}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const actual = sha256Hex(bytes);
  if (actual !== JAR_SHA256)
    throw new Error(`tla2tools.jar SHA-256 mismatch: expected ${JAR_SHA256}, got ${actual}`);
  await Bun.write(JAR_PATH, bytes);
  return JAR_PATH;
}

const summarizeTlc = (out: string) => {
  const stats = out.match(/(\d+)\s+states generated,\s+(\d+)\s+distinct states found/);
  const depth = out.match(/The depth of the complete state graph search is (\d+)/);
  const finished = out.match(/Finished in ([^\s]+)\s/);
  return [
    stats?.[1] && stats[2] ? `${stats[1]} states / ${stats[2]} distinct` : '',
    depth?.[1] ? `depth ${depth[1]}` : '',
    finished?.[1] ?? '',
  ]
    .filter(Boolean)
    .join(', ');
};

async function runTlc(javaBin: string, jarPath: string, check: CheckSpec) {
  const metaDir = mkdtempSync(join(tmpdir(), 'agentport-tlc-'));
  try {
    const proc = Bun.spawn(
      [
        javaBin,
        '-XX:+UseParallelGC',
        '-cp',
        jarPath,
        'tlc2.TLC',
        '-workers',
        String(check.workers ?? 1),
        '-metadir',
        metaDir,
        '-config',
        join(FORMAL_DIR, check.dir, check.cfg),
        join(FORMAL_DIR, check.dir, check.tla),
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { check, exitCode, output: `${stdout}\n${stderr}` };
  } finally {
    rmSync(metaDir, { recursive: true, force: true });
  }
}

const started = performance.now();
const javaBin = await resolveJava17();
const jarPath = await ensureTlaJar();
const outcomes: Awaited<ReturnType<typeof runTlc>>[] = [];
let cursor = 0;
await Promise.all(
  Array.from({ length: Math.min(2, CHECKS.length) }, async () => {
    while (cursor < CHECKS.length) {
      const i = cursor;
      cursor += 1;
      const spec = CHECKS[i];
      if (spec) outcomes[i] = await runTlc(javaBin, jarPath, spec);
    }
  }),
);

let failed = false;
for (const { check, exitCode, output } of outcomes) {
  const summary = summarizeTlc(output);
  if (check.kind === 'pass') {
    if (exitCode !== 0) {
      failed = true;
      console.error(`FAIL ${check.name} (expected pass, got exit ${exitCode})\n${output}`);
    } else console.log(`PASS ${check.name} (${summary})`);
    continue;
  }
  const violated = `Invariant ${check.invariant ?? ''} is violated`;
  if (exitCode === 0) {
    failed = true;
    console.error(
      check.kind === 'finding'
        ? `FAIL ${check.name}: Finding ${check.name} 已被生产代码修复：请将 ${check.invariant ?? ''} 移回 AgentRunLifecycle.cfg 并移除 ${check.cfg}`
        : `FAIL ${check.name}: expected violation of ${check.invariant ?? ''}, but TLC passed`,
    );
  } else if (!output.includes(violated)) {
    failed = true;
    console.error(
      `FAIL ${check.name}: expected "${violated}", got exit ${exitCode} with different output\n${output}`,
    );
  } else
    console.log(
      `${check.kind === 'finding' ? 'FINDING' : 'BUG-RED'} ${check.name} (${violated}; ${summary})`,
    );
}

console.log(
  `formal verification finished in ${((performance.now() - started) / 1000).toFixed(1)}s`,
);
if (failed) process.exit(1);
