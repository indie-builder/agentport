import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { findStaleDistPackages } from './check-dist-fresh.js';

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const listSql = (dir: string) =>
  existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith('.sql'))
        .map((e) => e.name)
        .sort()
    : [];

async function readJournal(path: string): Promise<{ entries?: unknown[] | undefined; error?: string }> {
  try {
    const raw = await Bun.file(path).json();
    if (!isObj(raw)) return { error: `[db-migrations] _journal.json 格式无效: ${path}` };
    return { entries: Array.isArray(raw.entries) ? raw.entries : undefined };
  } catch (e) {
    return {
      error: `[db-migrations] 无法解析 _journal.json (${path}): ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

async function validateJournal(dir: string) {
  const jPath = join(dir, 'meta', '_journal.json');
  if (!existsSync(jPath)) return { errors: [`[db-migrations] 缺少迁移索引文件: ${jPath}`], count: 0 };
  const parsed = await readJournal(jPath);
  if (parsed.error) return { errors: [parsed.error], count: 0 };
  if (!parsed.entries?.length)
    return {
      errors: [`[db-migrations] _journal.json 的 entries 必须为非空数组: ${jPath}`],
      count: 0,
    };

  const errors: string[] = [];
  const seen = new Set<string>();
  for (const [i, raw] of parsed.entries.entries()) {
    if (!isObj(raw)) {
      errors.push(`[db-migrations] _journal.json 第 ${i} 项格式无效`);
      continue;
    }
    if (raw.idx !== i)
      errors.push(
        `[db-migrations] _journal.json 条目 idx 不连续：期望 ${i}，实际为 ${String(raw.idx)} (tag=${String(raw.tag)})`,
      );
    if (typeof raw.tag !== 'string' || !raw.tag) {
      errors.push(`[db-migrations] _journal.json 第 ${i} 项缺少有效的 tag`);
      continue;
    }
    if (seen.has(raw.tag)) {
      errors.push(`[db-migrations] _journal.json 存在重复 tag: ${raw.tag}`);
      continue;
    }
    seen.add(raw.tag);
    const sqlPath = join(dir, `${raw.tag}.sql`);
    if (!existsSync(sqlPath) || !statSync(sqlPath).isFile())
      errors.push(`[db-migrations] 迁移 ${raw.tag} 缺少对应 SQL 文件: ${sqlPath}`);
    else if (!(await Bun.file(sqlPath).text()).trim()) errors.push(`[db-migrations] 迁移 SQL 文件为空: ${sqlPath}`);
  }
  for (const name of listSql(dir)) {
    if (!seen.has(name.slice(0, -4)))
      errors.push(`[db-migrations] 发现未注册到 _journal.json 的孤立 SQL 文件: ${join(dir, name)}`);
  }
  return { errors, count: parsed.entries.length };
}

async function runCmd(cmd: string[], cwd: string) {
  const p = Bun.spawn(cmd, { cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [code, stdout, stderr] = await Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  return {
    ok: code === 0 && p.signalCode == null,
    code,
    stdout,
    stderr,
    out: [stderr.trim(), stdout.trim()].filter(Boolean).join('\n'),
  };
}

const drizzleBin = (root: string) => {
  const local = join(root, 'packages', 'db', 'node_modules', '.bin', 'drizzle-kit');
  return existsSync(local) ? local : join(root, 'node_modules', '.bin', 'drizzle-kit');
};

const drizzleEntry = (root: string) => {
  for (const rel of [
    join('packages', 'db', 'node_modules', 'drizzle-kit', 'bin.cjs'),
    join('node_modules', 'drizzle-kit', 'bin.cjs'),
  ]) {
    const p = join(root, rel);
    if (existsSync(p)) return p;
  }
  return null;
};

async function runDrizzleChecks(root: string, migrationsDir: string, count: number, tmpDir: string) {
  const entry = drizzleEntry(root);
  const bin = entry ?? drizzleBin(root);
  if (!existsSync(bin)) return `[db-migrations] 找不到 drizzle-kit 可执行文件: ${bin}`;
  const drizzleCmd = entry ? [process.execPath, entry] : [bin];
  const stale = findStaleDistPackages(root, ['shared', 'core']);
  if (stale.length) {
    return `[db-migrations] workspace dist 产物缺失或过期 (${stale.map((i) => `${i.pkg}: ${i.reason} ${i.detail}`).join(', ')})，请先运行 bun run emit:dist（或 bun run typecheck:backend）后再执行 bun run lint:db`;
  }
  const dbDir = join(root, 'packages', 'db');
  mkdirSync(tmpDir, { recursive: true });
  const scratch = mkdtempSync(join(tmpDir, 'db-drift-'));
  try {
    const tmpMig = join(scratch, 'migrations');
    cpSync(migrationsDir, tmpMig, { recursive: true });
    const outRel = relative(dbDir, tmpMig).replaceAll('\\', '/');
    const [chk, gen] = await Promise.all([
      runCmd([...drizzleCmd, 'check'], dbDir),
      runCmd(
        [
          ...drizzleCmd,
          'generate',
          '--dialect',
          'postgresql',
          '--schema',
          './src/schema.ts',
          '--out',
          outRel,
          '--name',
          '__ci_drift_probe__',
        ],
        dbDir,
      ),
    ]);
    if (!chk.ok || chk.stderr.trim())
      return `[db-migrations] drizzle-kit check 失败：${chk.out || `exit ${chk.code ?? 1}`}`;
    if (!gen.ok)
      return `[db-migrations] drizzle-kit generate 离线漂移检测失败：\n${gen.out || `exit ${gen.code ?? 1}`}`;
    const orig = new Set(listSql(migrationsDir));
    const added = listSql(tmpMig).filter((n) => !orig.has(n));
    const tmpCount = (await readJournal(join(tmpMig, 'meta', '_journal.json'))).entries?.length ?? count;
    if (added.length || tmpCount > count) {
      const preview = added[0]
        ? `\n${(await Bun.file(join(tmpMig, added[0])).text()).split('\n').slice(0, 25).join('\n')}`
        : '';
      return `[db-migrations] packages/db/src/schema.ts 与 packages/db/migrations/ 存在未生成迁移的漂移，请运行 bun run db:generate：${preview}`;
    }
    if (gen.stderr.trim() || !gen.stdout.includes('No schema changes, nothing to migrate')) {
      return `[db-migrations] drizzle-kit generate 离线漂移检测未确认零变更：\n${gen.out}`;
    }
    return null;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function parseArgs(argv: string[]) {
  let root = resolve(import.meta.dir, '..');
  let staticOnly = false;
  let tmpDir: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--static-only') staticOnly = true;
    else if (a === '--root' || a?.startsWith('--root=')) {
      const v = a === '--root' ? argv[++i] : a.slice(7);
      if (!v) throw new Error('[db-migrations] --root 需要提供目录路径');
      root = resolve(v);
    } else if (a === '--tmp-dir' || a?.startsWith('--tmp-dir=')) {
      const v = a === '--tmp-dir' ? argv[++i] : a.slice(10);
      if (!v) throw new Error('[db-migrations] --tmp-dir 需要提供目录路径');
      tmpDir = resolve(v);
    } else throw new Error(`[db-migrations] 未知参数: ${a ?? ''}`);
  }
  return { root, staticOnly, tmpDir: tmpDir ?? join(root, 'tmp') };
}

if (import.meta.main) {
  try {
    const { root, staticOnly, tmpDir } = parseArgs(process.argv.slice(2));
    const migDir = join(root, 'packages', 'db', 'migrations');
    const j = await validateJournal(migDir);
    if (j.errors.length) {
      console.error(j.errors.join('\n'));
      process.exit(1);
    }
    if (staticOnly) {
      console.log(`db migrations OK (${j.count} migrations, static)`);
      process.exit(0);
    }
    const err = await runDrizzleChecks(root, migDir, j.count, tmpDir);
    if (err) {
      console.error(err);
      process.exit(1);
    }
    console.log(`db migrations OK (${j.count} migrations, snapshots valid, 0 schema drift)`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(msg.startsWith('[db-migrations]') ? msg : `[db-migrations] ${msg}`);
    process.exit(1);
  }
}
