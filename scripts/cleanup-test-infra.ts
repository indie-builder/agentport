import { createDb } from '@agentport/db';

import { docker } from './e2e-infra.js';
import { firstLine } from './stack.js';
import { loadTestEnv } from './test-env.js';

const REDIS_RE = /^(?:backend_test|pace_visual)_redis_[0-9a-f]{16}$/;
const LABELS = new Set(['agentport.test.ephemeral=1', 'agentport.test.reusable=1']);
const EPHEMERAL_IMAGE_LABEL = 'agentport.test.ephemeral=1';
const TEST_IMAGE_RE =
  /^(?:agentport\/test-[a-z0-9._-]+:(?:ephemeral|test)-[a-z0-9._-]+|(?:backend_test|e2e_channel|pace_visual)_[a-z0-9._-]+:[a-z0-9._-]+)$/;
const PROTECTED_IMAGE_RE = /^agentport\/(?:sandbox|api|worker|web):(?:dev|latest|v?\d+\.\d+\.\d+(?:[-+].*)?)$/;
const DB_RE = /^(?:backend_test|e2e_channel|visual|pace_visual)_[a-z0-9_]+$/;
const TPL_RE = /^backend_test_tpl_[0-9a-f]+$/;
const USAGE = '用法: bun scripts/cleanup-test-infra.ts [--dry-run] [--all] [--max-age-minutes <n>] [-h|--help]';

type Opts = { dryRun: boolean; all: boolean; maxAgeMinutes: number; help: boolean };
type Stats = { matched: number; removed: number; skipped: number; failed: number; preservedTemplates: number };
const newStats = (): Stats => ({ matched: 0, removed: 0, skipped: 0, failed: 0, preservedTemplates: 0 });
const fmtAge = (ms: number, now: number) => `${Math.max(0, Math.round((now - ms) / 60_000))}m`;
const errMsg = (e: unknown) => firstLine(e instanceof Error ? e.message : String(e));
const parseMs = (v: unknown) => {
  const n = v instanceof Date ? v.getTime() : typeof v === 'string' && v.trim() ? Date.parse(v) : Number.NaN;
  return Number.isNaN(n) ? null : n;
};

function parseArgs(argv: readonly string[]): Opts {
  const o: Opts = { dryRun: false, all: false, maxAgeMinutes: 120, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a) continue;
    if (a === '--dry-run') o.dryRun = true;
    else if (a === '--all') o.all = true;
    else if (a === '-h' || a === '--help') o.help = true;
    else if (a === '--max-age-minutes' || a.startsWith('--max-age-minutes=')) {
      const v = a === '--max-age-minutes' ? argv[++i] : a.slice(18);
      const n = v === undefined ? Number.NaN : Number(v);
      if (v === undefined) throw new Error('缺少 --max-age-minutes 数值参数');
      if (!v.trim() || !Number.isFinite(n) || n < 0) throw new Error(`无效的 --max-age-minutes 参数: ${v}`);
      o.maxAgeMinutes = n;
    } else throw new Error(`未知参数: ${a}`);
  }
  return o;
}

async function cleanItem(
  ctx: { tag: string; noun: string; opts: Opts; nowMs: number; s: Stats },
  name: string,
  ms: number | null,
  skipReason: string | null,
  remove: () => Promise<string | null>,
) {
  const { tag, noun, opts, nowMs, s } = ctx;
  const ageMiss = ms === null ? '无法获取创建时间' : `未过期，已存在 ${fmtAge(ms, nowMs)}`;
  const reason =
    skipReason ?? (!opts.all && (ms === null || ms > nowMs - opts.maxAgeMinutes * 60_000) ? ageMiss : null);
  if (reason) return ((s.skipped += 1), console.info(`[${tag}] 跳过 ${name}（${reason}）`));
  const age = ms !== null ? `，已存在 ${fmtAge(ms, nowMs)}` : '';
  if (opts.dryRun) return ((s.removed += 1), console.info(`[${tag}][dry-run] 将删除${noun} ${name}${age}`));
  const err = await remove();
  if (!err) {
    s.removed += 1;
    console.info(`[${tag}] 已删除${noun} ${name}${age}`);
  } else {
    s.failed += 1;
    console.error(`[${tag}] 删除${noun} ${name} 失败: ${err}`);
  }
}

async function cleanupDocker(opts: Opts, nowMs: number) {
  const s = newStats();
  const listed = await docker(['ps', '-a', '--format', '{{.Names}}\t{{.CreatedAt}}\t{{.Labels}}']);
  if (listed.code !== 0)
    return (console.info(`[docker] 跳过容器清理（Docker 不可用）: ${firstLine(listed.stderr)}`), s);
  const cands = listed.stdout.split('\n').flatMap((l) => {
    const [name = '', , labels = ''] = l.trim().split('\t');
    return name && (REDIS_RE.test(name) || labels.split(',').some((x) => LABELS.has(x.trim()))) ? [name] : [];
  });
  s.matched = cands.length;
  const created = new Map<string, number>();
  if (cands.length && !opts.all) {
    const ins = await docker(['inspect', '--format', '{{.Name}}\t{{.Created}}', ...cands]);
    if (ins.code === 0)
      for (const l of ins.stdout.split('\n')) {
        const [raw = '', iso = ''] = l.trim().split('\t');
        const ms = parseMs(iso);
        if (raw && ms !== null) created.set(raw.replace(/^\//, ''), ms);
      }
  }
  const ctx = { tag: 'docker', noun: '容器', opts, nowMs, s };
  for (const name of cands)
    await cleanItem(ctx, name, created.get(name) ?? null, null, () =>
      docker(['rm', '-f', name]).then((r) => (r.code === 0 ? null : firstLine(r.stderr))),
    );
  return s;
}

async function cleanupDockerImages(opts: Opts, nowMs: number) {
  const s = newStats();
  const [allRes, labeledRes] = await Promise.all([
    docker(['images', '--no-trunc', '--format', '{{.ID}}\t{{.Repository}}:{{.Tag}}']),
    docker(['images', '--filter', `label=${EPHEMERAL_IMAGE_LABEL}`, '--no-trunc', '--format', '{{.ID}}']),
  ]);
  if (allRes.code !== 0 || labeledRes.code !== 0) {
    const err = firstLine(allRes.code !== 0 ? allRes.stderr : labeledRes.stderr);
    return (console.info(`[docker-image] 跳过镜像清理（Docker 不可用）: ${err}`), s);
  }
  const labeledIds = new Set(
    labeledRes.stdout
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean),
  );
  const refsById = new Map<string, string[]>();
  for (const l of allRes.stdout.split('\n')) {
    const [id = '', ref = ''] = l.trim().split('\t');
    if (!id) continue;
    const refs = refsById.get(id) ?? [];
    if (ref && ref !== '<none>:<none>' && !refs.includes(ref)) refs.push(ref);
    refsById.set(id, refs);
  }
  const cands: { id: string; label: string; targets: string[] }[] = [];
  for (const [id, refs] of refsById) {
    if (refs.some((r) => PROTECTED_IMAGE_RE.test(r))) continue;
    const byLabel = labeledIds.has(id);
    const byPrefix = refs.length > 0 && refs.every((r) => TEST_IMAGE_RE.test(r));
    if (!byLabel && !byPrefix) continue;
    const shortId = id.replace(/^sha256:/, '').slice(0, 12);
    cands.push({ id, label: refs[0] ?? shortId, targets: refs.length > 0 ? refs : [id] });
  }
  s.matched = cands.length;
  const created = new Map<string, number>();
  if (cands.length && !opts.all) {
    const ins = await docker(['image', 'inspect', '--format', '{{.Id}}\t{{.Created}}', ...cands.map((c) => c.id)]);
    if (ins.code === 0)
      for (const l of ins.stdout.split('\n')) {
        const [raw = '', iso = ''] = l.trim().split('\t');
        const ms = parseMs(iso);
        if (raw && ms !== null) created.set(raw, ms);
      }
  }
  const ctx = { tag: 'docker-image', noun: '镜像', opts, nowMs, s };
  for (const c of cands)
    await cleanItem(ctx, c.label, created.get(c.id) ?? null, null, () =>
      docker(['rmi', ...c.targets]).then((r) => (r.code === 0 ? null : firstLine(r.stderr))),
    );
  return s;
}

async function cleanupPostgres(opts: Opts, nowMs: number) {
  const s = newStats();
  const url = process.env.DATABASE_URL?.trim();
  if (!url) return (console.info('[postgres] 跳过数据库清理（未配置 DATABASE_URL）'), s);
  const admin = createDb(url, { max: 1 });
  try {
    const pingErr = await admin.client.unsafe('select 1').then(() => null, errMsg);
    if (pingErr) return (console.info(`[postgres] 跳过数据库清理（PostgreSQL 不可达）: ${pingErr}`), s);
    const q = (mod: string) =>
      `select d.datname as name, (select count(*)::int from pg_stat_activity a where a.datname = d.datname) as active_conns, ${mod} as modified_at from pg_database d where not d.datistemplate order by d.datname`;
    type Row = { name: string; active_conns: number; modified_at: Date | string | null };
    let hasMod = true;
    const rows = await admin.client
      .unsafe<Row[]>(q(`(pg_stat_file('base/' || d.oid || '/PG_VERSION', true)).modification`))
      .catch(async () => {
        hasMod = false;
        console.info('[postgres] 提示: 无 pg_stat_file 权限，默认跳过无法确认时间的库（强制清理请传 --all）');
        return admin.client.unsafe<Row[]>(q('null'));
      });
    const cands = rows.filter((r) => DB_RE.test(r.name));
    s.matched = cands.length;
    const ctx = { tag: 'postgres', noun: '数据库', opts, nowMs, s };
    for (const r of cands) {
      if (!opts.all && TPL_RE.test(r.name)) {
        s.skipped += 1;
        s.preservedTemplates += 1;
        console.info(`[postgres] 保留模板库 ${r.name}`);
        continue;
      }
      const skip = opts.all
        ? null
        : (Number(r.active_conns) || 0) > 0
          ? '仍有活跃连接'
          : !hasMod
            ? '无法获取创建时间'
            : null;
      await cleanItem(ctx, r.name, parseMs(r.modified_at), skip, () =>
        admin.client.unsafe(`drop database if exists "${r.name}" with (force)`).then(() => null, errMsg),
      );
    }
  } finally {
    await admin.client.close();
  }
  return s;
}

let opts: Opts;
try {
  opts = parseArgs(process.argv.slice(2));
} catch (e) {
  console.error(`${errMsg(e)}\n${USAGE}`);
  process.exit(1);
}
if (opts.help) {
  console.info(USAGE);
  process.exit(0);
}
const envFile = loadTestEnv(Bun.fileURLToPath(new URL('..', import.meta.url)));
const nowMs = Date.now();
const scope = opts.all ? '全部测试资源 (--all)' : `早于 ${opts.maxAgeMinutes} 分钟`;
console.info(
  `[cleanup-test-infra] ${opts.dryRun ? '预览模式 (--dry-run)' : '执行模式'} | 范围: ${scope}${envFile ? ` | env: ${envFile}` : ''}`,
);
const [[d, img], p] = await Promise.all([
  cleanupDocker(opts, nowMs).then(async (dc) => [dc, await cleanupDockerImages(opts, nowMs)] as const),
  cleanupPostgres(opts, nowMs),
]);
const act = opts.dryRun ? '待清理' : '已清理';
const fmt = (s: Stats) => `匹配 ${s.matched}（${act} ${s.removed}，跳过 ${s.skipped}，失败 ${s.failed}）`;
console.info(`[cleanup-test-infra] 汇总: 容器${fmt(d)} | 镜像${fmt(img)} | 数据库${fmt(p)}`);
if (p.preservedTemplates > 0 && !opts.all)
  console.info(
    `[cleanup-test-infra] 已保留 ${p.preservedTemplates} 个模板缓存库 (backend_test_tpl_*)；如需一并清理请追加 --all。`,
  );
if (d.failed > 0 || img.failed > 0 || p.failed > 0) process.exitCode = 1;
