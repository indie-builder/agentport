import { createDb } from '@agentport/db';
import { loadTestEnv } from './test-env.js';

const DEFAULT_MAX_AGE = 120;
const REDIS_NAME_RE = /^(?:backend_test|pace_visual)_redis_[0-9a-f]{16}$/;
const EPHEMERAL_LABEL = 'agentport.test.ephemeral=1';
const TEST_DB_RE = /^(?:backend_test|e2e_channel|visual|pace_visual)_[a-z0-9_]+$/;
const TEMPLATE_DB_RE = /^backend_test_tpl_[0-9a-f]+$/;
const USAGE = `用法: bun scripts/cleanup-test-infra.ts [--dry-run] [--all] [--max-age-minutes <n>] [-h|--help]`;

type Opts = { dryRun: boolean; all: boolean; maxAgeMinutes: number; help: boolean };
type Stats = {
  matched: number;
  removed: number;
  skipped: number;
  failed: number;
  preservedTemplates: number;
};
const firstLine = (s: string) => s.trim().split('\n')[0] ?? '';
const fmtAge = (ms: number, now: number) => `${Math.max(0, Math.round((now - ms) / 60_000))}m`;
const parseMs = (v: unknown) => {
  const n =
    v instanceof Date
      ? v.getTime()
      : typeof v === 'string' && v.trim()
        ? Date.parse(v)
        : Number.NaN;
  return Number.isNaN(n) ? null : n;
};

function parseArgs(argv: readonly string[]): Opts {
  const o: Opts = { dryRun: false, all: false, maxAgeMinutes: DEFAULT_MAX_AGE, help: false };
  const parseAge = (raw: string) => {
    const n = Number(raw);
    if (!raw.trim() || !Number.isFinite(n) || n < 0)
      throw new Error(`无效的 --max-age-minutes 参数: ${raw}`);
    return n;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a) continue;
    if (a === '--dry-run') o.dryRun = true;
    else if (a === '--all') o.all = true;
    else if (a === '-h' || a === '--help') o.help = true;
    else if (a === '--max-age-minutes' || a.startsWith('--max-age-minutes=')) {
      const v = a === '--max-age-minutes' ? argv[++i] : a.slice('--max-age-minutes='.length);
      if (v === undefined) throw new Error('缺少 --max-age-minutes 数值参数');
      o.maxAgeMinutes = parseAge(v);
    } else throw new Error(`未知参数: ${a}`);
  }
  return o;
}

function runDocker(args: string[]) {
  try {
    const r = Bun.spawnSync(['docker', ...args], { stdout: 'pipe', stderr: 'pipe' });
    return {
      ok: r.exitCode === 0,
      stdout: new TextDecoder().decode(r.stdout),
      stderr: new TextDecoder().decode(r.stderr),
    };
  } catch (e) {
    return { ok: false, stdout: '', stderr: e instanceof Error ? e.message : String(e) };
  }
}

function cleanupDocker(opts: Opts, nowMs: number): Stats {
  const stats: Stats = { matched: 0, removed: 0, skipped: 0, failed: 0, preservedTemplates: 0 };
  const listed = runDocker(['ps', '-a', '--format', '{{.Names}}\t{{.CreatedAt}}\t{{.Labels}}']);
  if (!listed.ok) {
    console.info(`[docker] 跳过容器清理（Docker 不可用）: ${firstLine(listed.stderr)}`);
    return stats;
  }
  const cands = listed.stdout
    .split('\n')
    .filter((l) => l.trim())
    .flatMap((l) => {
      const [name = '', , labels = ''] = l.split('\t');
      return name &&
        (REDIS_NAME_RE.test(name) || labels.split(',').some((x) => x.trim() === EPHEMERAL_LABEL))
        ? [name]
        : [];
    });
  stats.matched = cands.length;
  if (!cands.length) return stats;

  const created = new Map<string, number>();
  if (!opts.all) {
    const ins = runDocker(['inspect', '--format', '{{.Name}}\t{{.Created}}', ...cands]);
    if (ins.ok) {
      for (const l of ins.stdout.split('\n').filter((x) => x.trim())) {
        const [raw = '', iso = ''] = l.split('\t');
        const ms = parseMs(iso);
        if (raw && ms !== null) created.set(raw.replace(/^\//, ''), ms);
      }
    }
  }
  const cutoff = nowMs - opts.maxAgeMinutes * 60_000;
  for (const name of cands) {
    const ms = created.get(name) ?? null;
    if (!opts.all && (ms === null || ms > cutoff)) {
      stats.skipped += 1;
      console.info(
        `[docker] 跳过 ${name}（${ms === null ? '无法解析创建时间' : `未过期，已存在 ${fmtAge(ms, nowMs)}`}）`,
      );
      continue;
    }
    const age = ms !== null ? `，已存在 ${fmtAge(ms, nowMs)}` : '';
    if (opts.dryRun) {
      stats.removed += 1;
      console.info(`[docker][dry-run] 将删除容器 ${name}${age}`);
      continue;
    }
    const rm = runDocker(['rm', '-f', name]);
    if (rm.ok) {
      stats.removed += 1;
      console.info(`[docker] 已删除容器 ${name}${age}`);
    } else {
      stats.failed += 1;
      console.error(`[docker] 删除容器 ${name} 失败: ${firstLine(rm.stderr)}`);
    }
  }
  return stats;
}

async function cleanupPostgres(opts: Opts, nowMs: number): Promise<Stats> {
  const stats: Stats = { matched: 0, removed: 0, skipped: 0, failed: 0, preservedTemplates: 0 };
  const url = process.env.DATABASE_URL?.trim();
  if (!url) {
    console.info('[postgres] 跳过数据库清理（未配置 DATABASE_URL）');
    return stats;
  }
  const admin = createDb(url, { max: 1 });
  try {
    try {
      await admin.client.unsafe('select 1');
    } catch (e) {
      console.info(
        `[postgres] 跳过数据库清理（PostgreSQL 不可达）: ${firstLine(e instanceof Error ? e.message : String(e))}`,
      );
      return stats;
    }

    let hasMod = true;
    let rows: { name: string; active_conns: number; modified_at: Date | string | null }[];
    try {
      rows = await admin.client.unsafe(
        `select d.datname as name, (select count(*)::int from pg_stat_activity a where a.datname = d.datname) as active_conns, (pg_stat_file('base/' || d.oid || '/PG_VERSION', true)).modification as modified_at from pg_database d where not d.datistemplate order by d.datname`,
      );
    } catch {
      hasMod = false;
      rows = await admin.client.unsafe(
        `select d.datname as name, (select count(*)::int from pg_stat_activity a where a.datname = d.datname) as active_conns, null as modified_at from pg_database d where not d.datistemplate order by d.datname`,
      );
      console.info(
        '[postgres] 提示: 无 pg_stat_file 权限，默认跳过无法确认时间的库（强制清理请传 --all）',
      );
    }
    const cands = rows.filter((r) => TEST_DB_RE.test(r.name));
    stats.matched = cands.length;
    const cutoff = nowMs - opts.maxAgeMinutes * 60_000;
    for (const r of cands) {
      const ms = parseMs(r.modified_at);
      if (!opts.all) {
        if (TEMPLATE_DB_RE.test(r.name)) {
          stats.skipped += 1;
          stats.preservedTemplates += 1;
          console.info(`[postgres] 保留模板库 ${r.name}`);
          continue;
        }
        if ((Number(r.active_conns) || 0) > 0) {
          stats.skipped += 1;
          console.info(`[postgres] 跳过 ${r.name}（仍有活跃连接）`);
          continue;
        }
        if (!hasMod || ms === null || ms > cutoff) {
          stats.skipped += 1;
          console.info(
            `[postgres] 跳过 ${r.name}（${ms === null ? '无法获取创建时间' : `未过期，已存在 ${fmtAge(ms, nowMs)}`}）`,
          );
          continue;
        }
      }
      const age = ms !== null ? `，已存在 ${fmtAge(ms, nowMs)}` : '';
      if (opts.dryRun) {
        stats.removed += 1;
        console.info(`[postgres][dry-run] 将删除数据库 ${r.name}${age}`);
        continue;
      }
      try {
        await admin.client.unsafe(`drop database if exists "${r.name}" with (force)`);
        stats.removed += 1;
        console.info(`[postgres] 已删除数据库 ${r.name}${age}`);
      } catch (e) {
        stats.failed += 1;
        console.error(
          `[postgres] 删除数据库 ${r.name} 失败: ${firstLine(e instanceof Error ? e.message : String(e))}`,
        );
      }
    }
  } finally {
    await admin.client.close();
  }
  return stats;
}

let opts: Opts;
try {
  opts = parseArgs(process.argv.slice(2));
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  console.error(USAGE);
  process.exit(1);
}
if (opts.help) {
  console.info(USAGE);
  process.exit(0);
}

const loadedEnv = loadTestEnv(Bun.fileURLToPath(new URL('..', import.meta.url)));
const nowMs = Date.now();
console.info(
  `[cleanup-test-infra] ${opts.dryRun ? '预览模式 (--dry-run)' : '执行模式'} | 范围: ${opts.all ? '全部测试资源 (--all)' : `早于 ${opts.maxAgeMinutes} 分钟`}${loadedEnv ? ` | env: ${loadedEnv}` : ''}`,
);
const d = cleanupDocker(opts, nowMs);
const p = await cleanupPostgres(opts, nowMs);
const act = opts.dryRun ? '待清理' : '已清理';
console.info(
  `[cleanup-test-infra] 汇总: 容器匹配 ${d.matched}（${act} ${d.removed}，跳过 ${d.skipped}，失败 ${d.failed}）| 数据库匹配 ${p.matched}（${act} ${p.removed}，跳过 ${p.skipped}，失败 ${p.failed}）`,
);
if (p.preservedTemplates > 0 && !opts.all)
  console.info(
    `[cleanup-test-infra] 已保留 ${p.preservedTemplates} 个模板缓存库 (backend_test_tpl_*)；如需一并清理请追加 --all。`,
  );
if (d.failed > 0 || p.failed > 0) process.exitCode = 1;
