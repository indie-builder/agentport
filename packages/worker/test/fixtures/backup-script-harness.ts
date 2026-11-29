import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const SCRIPTS = join(ROOT, 'scripts');

interface Env {
  dir: string;
  bin: string;
  workspaces: string;
  knowledge: string;
  backupDir: string;
  envFile: string;
  log: string;
}

const tools = [
  'bash',
  'sh',
  'tar',
  'gzip',
  'node',
  'shasum',
  'sha256sum',
  'find',
  'sort',
  'uniq',
  'sed',
  'wc',
  'mktemp',
  'head',
  'tail',
  'grep',
  'cut',
  'tr',
  'ls',
  'mv',
  'cp',
  'rm',
  'mkdir',
  'chmod',
  'install',
  'cat',
  'dirname',
  'basename',
  'date',
];

const toolPaths = new Map<string, string | null>();

function resolveTool(name: string): string | null {
  let resolved = toolPaths.get(name);
  if (resolved === undefined) {
    resolved = Bun.which(name);
    toolPaths.set(name, resolved);
  }
  return resolved;
}

const resolvedTools = tools.flatMap((tool) => {
  const path = resolveTool(tool);
  return path === null ? [] : ([[tool, path]] as const);
});

export function createBackupScriptSuite() {
  let env: Env;

  async function makeEnv(): Promise<Env> {
    const dir = await mkdtemp(join(tmpdir(), 'backup-script-'));
    const bin = join(dir, 'bin');
    const workspaces = join(dir, 'workspaces');
    const knowledge = join(dir, 'knowledge');
    const backupDir = join(dir, 'backups');
    await Promise.all([
      mkdir(bin),
      mkdir(join(workspaces, 'demo-agent', 'agent-memory'), { recursive: true }),
      mkdir(join(workspaces, 'demo-agent', 'run_01abc'), { recursive: true }),
      mkdir(join(workspaces, 'demo-agent', 'sessions'), { recursive: true }),
      mkdir(join(workspaces, 'sandbox-probes'), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(workspaces, 'demo-agent', 'agent-memory', 'MEMORY.md'), '# memory\n'),
      writeFile(join(workspaces, 'demo-agent', 'run_01abc', 'workspace.txt'), 'derived\n'),
      writeFile(join(workspaces, 'demo-agent', 'sessions', 'transcript.jsonl'), '{"x":1}\n'),
      writeFile(
        join(dir, '.env'),
        [
          'APP_SECRET_KEY=super-secret-value',
          'DATABASE_URL=postgres://u:secret@db:5432/app',
          '',
        ].join('\n'),
        { mode: 0o644 },
      ),
      ...resolvedTools.map(([tool, path]) => symlink(path, join(bin, tool))),
    ]);
    const envFile = join(dir, '.env');
    return { dir, bin, workspaces, knowledge, backupDir, envFile, log: join(dir, 'calls.log') };
  }

  async function stub(name: string, body: string) {
    const path = join(env.bin, name);
    await writeFile(
      path,
      ['#!/bin/bash', `printf '%s\\n' "${name} $*" >>"${env.log}"`, body, ''].join('\n'),
      { mode: 0o755 },
    );
  }

  async function addPassThrough(name: string) {
    const path = resolveTool(name);
    if (path === null) throw new Error(`command not found: ${name}`);
    const link = join(env.bin, name);
    const existing = await stat(link).catch(() => null);
    if (!existing) await symlink(path, link);
  }

  async function stubDocker() {
    const shebang = process.execPath.includes(' ')
      ? '#!/usr/bin/env node'
      : `#!${process.execPath}`;
    const code = `${shebang}
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const log = (line) => fs.appendFileSync(process.env.STUB_LOG, line + '\\n');
const args = process.argv.slice(2);
log('docker ' + args.join(' '));
const kn = process.env.STUB_KN_DIR || '';
const ws = process.env.STUB_WS_DIR || '';
const fail = process.env.STUB_DOCKER_FAIL === '1';
const mapPath = (p) =>
  p.startsWith('/knowledge') ? kn + p.slice('/knowledge'.length)
  : p.startsWith('/workspaces') ? ws + p.slice('/workspaces'.length)
  : p;
if (args[0] === 'version') process.exit(0);
if (args[0] === 'volume') {
  if (process.env.STUB_VOLUME === '0') process.exit(1);
  if (args.includes('--format')) process.stdout.write(process.env.STUB_VOLUME_MOUNT || '/nonexistent/docker-volume');
  process.exit(0);
}
if (args[0] !== 'compose') process.exit(0);
let i = 1;
if (args[i] === '-f') i += 2;
const sub = args[i++];
if (sub === 'version') process.exit(0);
if (sub === 'config') {
  if (args.slice(i).includes('--services')) process.stdout.write('api\\nworker\\npostgres\\nredis\\n');
  else process.stdout.write(JSON.stringify({ name: 'agentport', volumes: { knowledgedata: {}, workspaces: {} } }));
  process.exit(0);
}
if (sub === 'ps') {
  if (process.env.STUB_COMPOSE_RUNNING === '1') process.stdout.write('cid\\n');
  process.exit(0);
}
if (sub !== 'exec' && sub !== 'run') process.exit(0);
const envs = {};
let svc = null;
let entry = null;
let inHost = null;
const cmd = [];
for (; i < args.length; i++) {
  const a = args[i];
  if (a === '-T' || a === '--rm' || a === '--no-deps') continue;
  if (a === '--entrypoint') { entry = args[++i]; continue; }
  if (a === '-e') { const kv = args[++i]; const eq = kv.indexOf('='); envs[kv.slice(0, eq)] = kv.slice(eq + 1); continue; }
  if (a === '-v') {
    const [host, container] = args[++i].split(':');
    if (container === '/in') inHost = host;
    continue;
  }
  if (svc === null) { svc = a; continue; }
  cmd.push(a);
}
if (envs.SRC === '/in') envs.SRC = inHost;
const argv = entry ? [entry, ...cmd] : cmd;
if (svc === 'postgres') { process.stdout.write('postgres (PostgreSQL) 18.0\\n'); process.exit(0); }
if (fail && (argv[0] === 'tar' || argv[0] === 'sh')) process.exit(1);
if (argv[0] === 'tar') process.exit(spawnSync('tar', argv.slice(1).map(mapPath), { stdio: 'inherit' }).status ?? 1);
if (argv[0] === 'sh') {
  const env = { ...process.env, ...envs };
  if (env.SRC) env.SRC = mapPath(env.SRC);
  if (env.ROOT) env.ROOT = mapPath(env.ROOT);
  const script = String(argv[2] ?? '').replaceAll('/knowledge', kn);
  process.exit(spawnSync('sh', ['-c', script], { stdio: 'inherit', env }).status ?? 1);
}
process.exit(0);
`;
    await writeFile(join(env.bin, 'docker'), code, { mode: 0o755 });
  }

  function scriptEnv(extra: Record<string, string> = {}) {
    return {
      PATH: env.bin,
      HOME: env.dir,
      TMPDIR: env.dir,
      STUB_LOG: env.log,
      DATABASE_URL: '',
      BACKUP_WORKSPACES_DIR: env.workspaces,
      KNOWLEDGE_DIR: env.knowledge,
      BACKUP_DIR: env.backupDir,
      BACKUP_ENV_FILE: env.envFile,
      ...extra,
    };
  }

  async function backup(extra: Record<string, string> = {}) {
    return run('bash', [join(SCRIPTS, 'backup.sh')], { env: scriptEnv(extra) });
  }
  async function backupError(extra: Record<string, string> = {}) {
    try {
      await backup(extra);
    } catch (error) {
      const failure = error as { stdout: string; stderr: string };
      return { stdout: failure.stdout, stderr: failure.stderr };
    }
    throw new Error('expected backup.sh to fail');
  }

  async function restore(args: string[], extra: Record<string, string> = {}) {
    return run('bash', [join(SCRIPTS, 'restore.sh'), ...args], { env: scriptEnv(extra) });
  }

  async function restoreError(args: string[], extra: Record<string, string> = {}) {
    try {
      await restore(args, extra);
    } catch (error) {
      const failure = error as { stdout: string; stderr: string };
      return { stdout: failure.stdout, stderr: failure.stderr };
    }
    throw new Error('expected restore.sh to fail');
  }

  async function archiveEntries(file: string): Promise<string[]> {
    return (await run('tar', ['-tzf', file])).stdout.split('\n').filter(Boolean);
  }

  async function readArchiveFile(file: string, member: string): Promise<Buffer> {
    const { stdout } = await run('tar', ['-xzOf', file, member], {
      encoding: 'buffer',
    } as never);
    return stdout as unknown as Buffer;
  }

  async function defaultStubs() {
    await Promise.all([
      stub('psql', 'cat </dev/null; printf 0'),
      stub(
        'pg_dump',
        'printf "PGDUMP %s\\n" "$*" >>"$STUB_LOG"; for a in "$@"; do case "$a" in postgres*) printf "dump-of:%s" "$a";; esac; done',
      ),
      stub(
        'pg_restore',
        `printf "PGRESTORE %s\\n" "$*" >>"$STUB_LOG"; cat </dev/null; for a in "$@"; do case "$a" in --dbname=*) printf "%s" "\${a#--dbname=}";; esac; done`,
      ),
      stub(
        'bun',
        `printf "BUN %s DATABASE_URL=%s\\n" "$*" "$DATABASE_URL" >>"$STUB_LOG"\nif [ "$1" = "-e" ]; then exec "${process.execPath}" "$@"; fi`,
      ),
      addPassThrough('gzip'),
      addPassThrough('shasum'),
    ]);
  }

  async function stubLog(): Promise<string[]> {
    return (await readFile(env.log, 'utf8').catch(() => '')).split('\n').filter(Boolean);
  }

  function composeEnv(extra: Record<string, string> = {}) {
    const { KNOWLEDGE_DIR: _ignored, ...base } = scriptEnv(extra);
    return {
      ...base,
      STUB_KN_DIR: env.knowledge,
      STUB_WS_DIR: env.workspaces,
      ...extra,
    } as Record<string, string>;
  }

  async function composeBackup(extra: Record<string, string> = {}) {
    return run('bash', [join(SCRIPTS, 'backup.sh')], { env: composeEnv(extra) });
  }

  async function composeRestore(args: string[], extra: Record<string, string> = {}) {
    return run('bash', [join(SCRIPTS, 'restore.sh'), ...args], { env: composeEnv(extra) });
  }

  async function seedKnowledge() {
    await Promise.all([
      mkdir(join(env.knowledge, 'blobs', 'ab'), { recursive: true }),
      mkdir(join(env.knowledge, 'docs', 'doc-1', 'ver-1'), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(env.knowledge, 'blobs', 'ab', 'abcdef'), 'original-bytes\n'),
      writeFile(join(env.knowledge, 'docs', 'doc-1', 'ver-1', 'markdown.md'), '# parsed\n'),
    ]);
  }

  async function backupFile(): Promise<string> {
    const { stdout } = await backup();
    return stdout.trim().split('\n').at(-1)?.replace('BACKUP OK ', '') ?? '';
  }

  async function repack(archive: string, mutate: (dir: string) => Promise<void>, name: string) {
    const unpacked = await mkdtemp(join(env.dir, 'unpacked-'));
    await run('tar', ['-xzf', archive, '-C', unpacked]);
    await mutate(unpacked);
    const poisoned = join(env.dir, name);
    await run('tar', ['-czf', poisoned, '-C', unpacked, '.']);
    return poisoned;
  }

  async function restoreTargets(): Promise<string[]> {
    return (await stubLog())
      .filter((line) => line.startsWith('PGRESTORE ') && line.includes('--dbname='))
      .map((line) => line.split('--dbname=')[1]?.split(' ')[0] ?? '');
  }

  async function setup() {
    env = await makeEnv();
  }

  async function teardown() {
    await rm(env.dir, { recursive: true, force: true });
  }

  return {
    setup,
    teardown,
    get env() {
      return env;
    },
    makeEnv,
    run,
    stub,
    addPassThrough,
    stubDocker,
    scriptEnv,
    backup,
    backupError,
    restore,
    restoreError,
    archiveEntries,
    readArchiveFile,
    defaultStubs,
    stubLog,
    composeEnv,
    composeBackup,
    composeRestore,
    seedKnowledge,
    backupFile,
    repack,
    restoreTargets,
  };
}
