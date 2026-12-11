import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { findStaleDistPackages } from './check-dist-fresh.js';

const P = '[db-migrations]';
const GEN = 'generate --dialect postgresql --schema ./src/schema.ts --name __ci_drift_probe__ --out'.split(' ');
const BINS = ['drizzle-kit/bin.cjs', '.bin/drizzle-kit'];
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const listSql = (dir: string) => (existsSync(dir) ? [...new Bun.Glob('*.sql').scanSync({ cwd: dir })].sort() : []);
const die: (msg: string) => never = (msg) => (console.error(msg), process.exit(1));
const txt = (s: ReadableStream) => new Response(s).text();

async function readJournal(path: string): Promise<{ entries?: unknown[] | undefined; error?: string }> {
  try {
    const raw = await Bun.file(path).json();
    if (!isObj(raw)) return { error: `${P} _journal.json 格式无效: ${path}` };
    return { entries: Array.isArray(raw.entries) ? raw.entries : undefined };
  } catch (e) {
    return { error: `${P} 无法解析 _journal.json (${path}): ${e instanceof Error ? e.message : String(e)}` };
  }
}

async function runCmd(cmd: string[], cwd: string) {
  const p = Bun.spawn(cmd, { cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [code, stdout, stderr] = await Promise.all([p.exited, txt(p.stdout), txt(p.stderr)]);
  const out = [stderr.trim(), stdout.trim()].filter(Boolean).join('\n');
  return { ok: code === 0 && p.signalCode == null, code, stdout, stderr, out };
}

async function runDrizzleChecks(root: string, migDir: string, count: number, tmpDir: string) {
  const nm = (p: string, b: string) => join(root, p, 'node_modules', b);
  const bin = BINS.flatMap((b) => [nm('packages/db', b), nm('', b)]).find(existsSync);
  if (!bin) return `${P} 找不到 drizzle-kit 可执行文件: ${join(root, 'node_modules/.bin/drizzle-kit')}`;
  const stale = findStaleDistPackages(root, ['shared', 'core']);
  if (stale.length)
    return `${P} workspace dist 产物缺失或过期 (${stale.map((i) => `${i.pkg}: ${i.reason} ${i.detail}`).join(', ')})，请先运行 bun run emit:dist（或 bun run typecheck:backend）后再执行 bun run lint:db`;
  const [cmd, dbDir] = [bin.endsWith('.cjs') ? [process.execPath, bin] : [bin], join(root, 'packages/db')];
  mkdirSync(tmpDir, { recursive: true });
  const scratch = mkdtempSync(join(tmpDir, 'db-drift-'));
  try {
    const tmpMig = join(scratch, 'migrations');
    cpSync(migDir, tmpMig, { recursive: true });
    const outRel = relative(dbDir, tmpMig).replaceAll('\\', '/');
    const [chk, gen] = await Promise.all([runCmd([...cmd, 'check'], dbDir), runCmd([...cmd, ...GEN, outRel], dbDir)]);
    if (!chk.ok || chk.stderr.trim()) return `${P} drizzle-kit check 失败：${chk.out || `exit ${chk.code ?? 1}`}`;
    if (!gen.ok) return `${P} drizzle-kit generate 离线漂移检测失败：\n${gen.out || `exit ${gen.code ?? 1}`}`;
    const [orig, tmpSql] = [new Set(listSql(migDir)), listSql(tmpMig)];
    const added = tmpSql.filter((n) => !orig.has(n));
    const tmpCount = (await readJournal(join(tmpMig, 'meta/_journal.json'))).entries?.length ?? count;
    if (added.length || tmpCount > count) {
      const f0 = added[0] ? await Bun.file(join(tmpMig, added[0])).text() : '';
      const prev = f0 ? `\n${f0.split('\n').slice(0, 25).join('\n')}` : '';
      return `${P} packages/db/src/schema.ts 与 packages/db/migrations/ 存在未生成迁移的漂移，请运行 bun run db:generate：${prev}`;
    }
    if (gen.stderr.trim() || !gen.stdout.includes('No schema changes, nothing to migrate'))
      return `${P} drizzle-kit generate 离线漂移检测未确认零变更：\n${gen.out}`;
    return null;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

let root = resolve(import.meta.dir, '..');
let [staticOnly, tmpDir]: [boolean, string | undefined] = [false, undefined];
for (let argv = process.argv.slice(2), i = 0; i < argv.length; i += 1) {
  const a = argv[i] ?? '';
  if (a === '--static-only') staticOnly = true;
  else if (/^--(?:root|tmp-dir)(?:=|$)/.test(a)) {
    const flag = a.startsWith('--root') ? '--root' : '--tmp-dir';
    const v = a === flag ? argv[++i] : a.slice(flag.length + 1);
    if (!v) die(`${P} ${flag} 需要提供目录路径`);
    if (flag === '--root') root = resolve(v);
    else tmpDir = resolve(v);
  } else die(`${P} 未知参数: ${a}`);
}

const migDir = join(root, 'packages/db/migrations');
const jPath = join(migDir, 'meta/_journal.json');
if (!existsSync(jPath)) die(`${P} 缺少迁移索引文件: ${jPath}`);
const parsed = await readJournal(jPath);
if (parsed.error) die(parsed.error);
if (!parsed.entries?.length) die(`${P} _journal.json 的 entries 必须为非空数组: ${jPath}`);
const [errors, seen]: [string[], Set<string>] = [[], new Set()];
const err = (m: string) => errors.push(`${P} ${m}`);
for (const [i, raw] of parsed.entries.entries()) {
  if (!isObj(raw)) {
    err(`_journal.json 第 ${i} 项格式无效`);
    continue;
  }
  if (raw.idx !== i)
    err(`_journal.json 条目 idx 不连续：期望 ${i}，实际为 ${String(raw.idx)} (tag=${String(raw.tag)})`);
  if (typeof raw.tag !== 'string' || !raw.tag) err(`_journal.json 第 ${i} 项缺少有效的 tag`);
  else if (seen.has(raw.tag)) err(`_journal.json 存在重复 tag: ${raw.tag}`);
  else {
    seen.add(raw.tag);
    const sqlPath = join(migDir, `${raw.tag}.sql`);
    if (!statSync(sqlPath, { throwIfNoEntry: false })?.isFile()) err(`迁移 ${raw.tag} 缺少对应 SQL 文件: ${sqlPath}`);
    else if (!(await Bun.file(sqlPath).text()).trim()) err(`迁移 SQL 文件为空: ${sqlPath}`);
  }
}
for (const n of listSql(migDir))
  if (!seen.has(n.slice(0, -4))) err(`发现未注册到 _journal.json 的孤立 SQL 文件: ${join(migDir, n)}`);
if (errors.length) die(errors.join('\n'));
if (staticOnly) console.log(`db migrations OK (${parsed.entries.length} migrations, static)`);
else {
  const driftErr = await runDrizzleChecks(root, migDir, parsed.entries.length, tmpDir ?? join(root, 'tmp'));
  if (driftErr) die(driftErr);
  console.log(`db migrations OK (${parsed.entries.length} migrations, snapshots valid, 0 schema drift)`);
}
