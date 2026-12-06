import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { resolveMainCheckoutRoot } from './test-env.js';

const ROOT = resolve(import.meta.dir, '..');
const FORMAL_DIR = join(ROOT, 'formal');
const CACHE_DIR = join(ROOT, '.cache');
export const TLA_JAR_NAME = 'tla2tools-1.7.4.jar';
const JAR_PATH = join(CACHE_DIR, TLA_JAR_NAME);
const ENV_CACHE_PATH = join(CACHE_DIR, 'formal-env.json');
const JAR_URL = 'https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar';
const JAR_SHA256 = '936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88';
const HEAVY_WORKERS = Math.min(8, Math.max(4, availableParallelism() - 2));

type CheckSpec = { name: string; dir: string; tla: string; cfg: string; workers?: number; heavy?: boolean } & (
  { kind: 'pass' } | { kind: 'expect-fail' | 'finding'; invariant: string }
);

type FormalEnvCache = {
  javaEnv: string;
  javaHome: string;
  pathEnv: string;
  javaBin: string;
  javaSize: number;
  javaMtimeMs: number;
  jarPath: string;
  jarSize: number;
  jarMtimeMs: number;
  jarSha256: string;
};

const CHECKS: CheckSpec[] = [
  {
    kind: 'pass',
    name: 'AgentRunLifecycle',
    dir: 'agent-run-lifecycle',
    tla: 'AgentRunLifecycle.tla',
    cfg: 'AgentRunLifecycle.cfg',
    workers: HEAVY_WORKERS,
    heavy: true,
  },
  {
    kind: 'expect-fail',
    name: 'BugWorkerClaimRunning',
    dir: 'agent-run-lifecycle',
    tla: 'AgentRunLifecycle.tla',
    cfg: 'BugWorkerClaimRunning.cfg',
    invariant: 'NoDoubleExecution',
  },
  {
    kind: 'expect-fail',
    name: 'BugPendingFinishOverwrite',
    dir: 'agent-run-lifecycle',
    tla: 'AgentRunLifecycle.tla',
    cfg: 'BugPendingFinishOverwrite.cfg',
    invariant: 'NoPendingFinishOverwrite',
    workers: 2,
  },
  {
    kind: 'expect-fail',
    name: 'BugDoubleTerminalClaim',
    dir: 'agent-run-lifecycle',
    tla: 'AgentRunLifecycle.tla',
    cfg: 'BugDoubleTerminalClaim.cfg',
    invariant: 'AtMostOneTerminalWinner',
    workers: 2,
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
    tla: 'SchedulerSync.tla',
    cfg: 'BugConcurrentSync.cfg',
    invariant: 'NoStaleOverwrite',
  },
];

const statFile = (path: string) => {
  try {
    const st = statSync(path);
    return st.isFile() ? st : null;
  } catch {
    return null;
  }
};

const CACHE_STR_KEYS = ['javaEnv', 'javaHome', 'pathEnv', 'javaBin', 'jarPath', 'jarSha256'] as const;
const CACHE_NUM_KEYS = ['javaSize', 'javaMtimeMs', 'jarSize', 'jarMtimeMs'] as const;

function isFormalEnvCache(v: unknown): v is FormalEnvCache {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  return (
    CACHE_STR_KEYS.every((k) => typeof r[k] === 'string') &&
    CACHE_NUM_KEYS.every((k) => typeof r[k] === 'number' && Number.isFinite(r[k]))
  );
}

function readEnvCache(): FormalEnvCache | null {
  if (!existsSync(ENV_CACHE_PATH)) return null;
  try {
    const raw: unknown = JSON.parse(readFileSync(ENV_CACHE_PATH, 'utf8'));
    return isFormalEnvCache(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function findLocalTlaJar(root: string): string | null {
  const localJar = join(root, '.cache', TLA_JAR_NAME);
  if (statFile(localJar)) return localJar;
  const mainRoot = resolveMainCheckoutRoot(root);
  if (!mainRoot) return null;
  const mainJar = join(mainRoot, '.cache', TLA_JAR_NAME);
  return statFile(mainJar) ? mainJar : null;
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

async function resolveJava17(): Promise<string> {
  const whichJava = Bun.which('java');
  const cands = [
    ...(process.env.JAVA ? [process.env.JAVA] : []),
    ...(process.env.JAVA_HOME ? [join(process.env.JAVA_HOME, 'bin', 'java')] : []),
    ...(process.env.HOME ? macJvms(join(process.env.HOME, 'Library/Java/JavaVirtualMachines')) : []),
    ...macJvms('/Library/Java/JavaVirtualMachines'),
    ...(whichJava ? [whichJava] : []),
  ];
  for (const bin of cands) {
    if (!(await Bun.file(bin).exists())) continue;
    const p = Bun.spawnSync([bin, '-version'], { stdout: 'pipe', stderr: 'pipe' });
    const m =
      p.exitCode === 0 ? `${p.stdout.toString()}\n${p.stderr.toString()}`.match(/version\s+"(\d+)(?:\.(\d+))?/i) : null;
    const major = m ? (Number(m[1]) === 1 && m[2] ? Number(m[2]) : Number(m[1])) : null;
    if (major !== null && major >= 17) return bin;
  }
  throw new Error('Java 17+ not found. Set JAVA=/path/to/java (JDK 17+).');
}

const sha256 = (bytes: ArrayBuffer | Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex');

async function resolveCachedJava(cached: FormalEnvCache | null) {
  const javaEnv = process.env.JAVA ?? '';
  const javaHome = process.env.JAVA_HOME ?? '';
  const pathEnv = process.env.PATH ?? '';
  if (cached && cached.javaEnv === javaEnv && cached.javaHome === javaHome && cached.pathEnv === pathEnv) {
    const st = statFile(cached.javaBin);
    if (st && st.size === cached.javaSize && st.mtimeMs === cached.javaMtimeMs) {
      return { bin: cached.javaBin, size: st.size, mtimeMs: st.mtimeMs, javaEnv, javaHome, pathEnv, hit: true };
    }
  }
  const bin = await resolveJava17();
  const st = statFile(bin);
  return { bin, size: st?.size ?? 0, mtimeMs: st?.mtimeMs ?? 0, javaEnv, javaHome, pathEnv, hit: false };
}

async function resolveCachedJar(cached: FormalEnvCache | null) {
  const cand = findLocalTlaJar(ROOT);
  const st = cand ? statFile(cand) : null;
  if (cand && st) {
    if (
      cached &&
      cached.jarPath === cand &&
      cached.jarSize === st.size &&
      cached.jarMtimeMs === st.mtimeMs &&
      cached.jarSha256 === JAR_SHA256
    ) {
      return { path: cand, size: st.size, mtimeMs: st.mtimeMs, hit: true };
    }
    if (sha256(await Bun.file(cand).arrayBuffer()) === JAR_SHA256) {
      return { path: cand, size: st.size, mtimeMs: st.mtimeMs, hit: false };
    }
  }
  mkdirSync(dirname(JAR_PATH), { recursive: true });
  const res = await fetch(JAR_URL);
  if (!res.ok) throw new Error(`Failed to download tla2tools.jar: ${res.status} ${res.statusText}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (sha256(bytes) !== JAR_SHA256) throw new Error('tla2tools.jar SHA-256 mismatch');
  await Bun.write(JAR_PATH, bytes);
  const dlSt = statFile(JAR_PATH);
  return { path: JAR_PATH, size: dlSt?.size ?? bytes.byteLength, mtimeMs: dlSt?.mtimeMs ?? 0, hit: false };
}

async function resolveFormalEnv(): Promise<{ javaBin: string; jarPath: string }> {
  const cached = readEnvCache();
  const [java, jar] = await Promise.all([resolveCachedJava(cached), resolveCachedJar(cached)]);
  if (!java.hit || !jar.hit) {
    mkdirSync(CACHE_DIR, { recursive: true });
    const nextCache: FormalEnvCache = {
      javaEnv: java.javaEnv,
      javaHome: java.javaHome,
      pathEnv: java.pathEnv,
      javaBin: java.bin,
      javaSize: java.size,
      javaMtimeMs: java.mtimeMs,
      jarPath: jar.path,
      jarSize: jar.size,
      jarMtimeMs: jar.mtimeMs,
      jarSha256: JAR_SHA256,
    };
    await Bun.write(ENV_CACHE_PATH, `${JSON.stringify(nextCache, null, 2)}\n`);
  }
  return { javaBin: java.bin, jarPath: jar.path };
}

async function runTlc(javaBin: string, jarPath: string, check: CheckSpec) {
  const metaDir = mkdtempSync(join(tmpdir(), 'agentport-tlc-'));
  const javaTmp = join(metaDir, 'tmp');
  mkdirSync(javaTmp);
  const workers = check.workers ?? 1;
  const jvmArgs = [
    `-Djava.io.tmpdir=${javaTmp}`,
    ...(check.heavy ? ['-XX:+UseParallelGC'] : ['-XX:TieredStopAtLevel=1', '-Xms64m', '-Xmx256m', '-XX:+UseSerialGC']),
  ];
  const tlcArgs = ['-nowarning', '-cleanup', '-workers', String(workers), ...(workers > 1 ? ['-fpbits', '3'] : [])];
  try {
    const proc = Bun.spawn(
      [
        javaBin,
        ...jvmArgs,
        '-cp',
        jarPath,
        'tlc2.TLC',
        ...tlcArgs,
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
    return { exitCode, output: `${stdout}\n${stderr}` };
  } finally {
    rmSync(metaDir, { recursive: true, force: true });
  }
}

const summarize = (out: string) => {
  const st = out.match(/(\d+)\s+states generated,\s+(\d+)\s+distinct states found/);
  const dp = out.match(/The depth of the complete state graph search is (\d+)/);
  const fin = out.match(/Finished in ([^\s]+)\s/);
  return [st ? `${st[1]} states / ${st[2]} distinct` : '', dp ? `depth ${dp[1]}` : '', fin?.[1] ?? '']
    .filter(Boolean)
    .join(', ');
};

async function main() {
  const started = performance.now();
  const { javaBin, jarPath } = await resolveFormalEnv();
  const outcomes = new Map<CheckSpec, { exitCode: number; output: string }>();
  const heavy = CHECKS.filter((c) => c.heavy);
  const short = CHECKS.filter((c) => !c.heavy);
  let cursor = 0;

  await Promise.all([
    ...heavy.map(async (c) => {
      outcomes.set(c, await runTlc(javaBin, jarPath, c));
    }),
    ...Array.from({ length: Math.min(4, short.length) }, async () => {
      while (cursor < short.length) {
        const c = short[cursor++];
        if (c) outcomes.set(c, await runTlc(javaBin, jarPath, c));
      }
    }),
  ]);

  let failed = false;
  for (const c of CHECKS) {
    const res = outcomes.get(c);
    if (!res) throw new Error(`Missing TLC outcome for ${c.name}`);
    const summary = summarize(res.output);
    if (c.kind === 'pass') {
      if (res.exitCode !== 0) {
        failed = true;
        console.error(`FAIL ${c.name} (exit ${res.exitCode})\n${res.output}`);
      } else console.log(`PASS ${c.name} (${summary})`);
      continue;
    }
    const violated = `Invariant ${c.invariant} is violated`;
    if (res.exitCode === 0) {
      failed = true;
      console.error(
        c.kind === 'finding'
          ? `FAIL ${c.name}: Finding 已修复，请将 ${c.invariant} 移回 AgentRunLifecycle.cfg`
          : `FAIL ${c.name}: expected violation of ${c.invariant}, but TLC passed`,
      );
    } else if (!res.output.includes(violated)) {
      failed = true;
      console.error(`FAIL ${c.name}: expected "${violated}", got exit ${res.exitCode}\n${res.output}`);
    } else console.log(`${c.kind === 'finding' ? 'FINDING' : 'BUG-RED'} ${c.name} (${violated}; ${summary})`);
  }

  console.log(`formal verification finished in ${((performance.now() - started) / 1000).toFixed(1)}s`);
  if (failed) process.exit(1);
}

if (import.meta.main) await main();
