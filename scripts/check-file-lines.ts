import { join } from 'node:path';

import { finishRatchet, listRepoFiles, loadBaseline, parseRatchetArgs, sortRec } from './check-utils.js';

const TEST_RE = /(?:^|\/)tests\/|\.e2e\.(?:[jt]sx?|mjs)$/;
const EXCL_D = ['packages/db/migrations/meta/', 'packages/core/src/generated/', 'scripts/baselines/'];
const EXCL_F = ['packages/web/src/routeTree.gen.ts', 'packages/web/src/lib/cn-tables.ts'];

const { root, baselinePath, tighten } = parseRatchetArgs(process.argv.slice(2), 'scripts/baselines/file-lines.json');
const { exists, data: baseline } = await loadBaseline<Record<string, number>>(baselinePath, 'file-lines', {});
const next: Record<string, number> = { ...baseline };
const problems: string[] = [];
const improved: string[] = [];
let tightened = false;
const files = listRepoFiles(root, ['.ts', '.tsx', '.js', '.mjs', '.json'], EXCL_D, EXCL_F);
const checked = new Set(files);
const err = (f: string, m: string) => problems.push(`[file-lines] ${f}: ${m}`);
const bump = (f: string, n: number) => {
  if (n) next[f] = n;
  else delete next[f];
  tightened = true;
};

const texts = await Promise.all(files.map((f) => Bun.file(join(root, f)).text()));
for (const [i, f] of files.entries()) {
  const t = texts[i] ?? '';
  const n = t === '' ? 0 : t.split('\n').length - (t.endsWith('\n') ? 1 : 0);
  if (n > 3000) err(f, `${n} 行，超过 3000 行硬上限，请按领域/业务边界重构`);
  else if (!f.endsWith('.json')) {
    const [def, base] = [TEST_RE.test(f) ? 1500 : 800, baseline[f]];
    if (base !== undefined) {
      if (n > base) err(f, `${n} 行，超过棘轮基线 ${base} 行（默认上限 ${def} 行）`);
      else if (n <= def) {
        if (tighten) bump(f, 0);
        else err(f, `已降至 ${n} 行（<= 默认上限 ${def} 行），请运行 bun run ratchet:tighten 从基线移除`);
      } else if (n < base) {
        if (tighten) bump(f, n);
        else improved.push(f);
      }
    } else if (n > def) err(f, `${n} 行，超过默认上限 ${def} 行，请按领域/业务边界拆分`);
  }
}
for (const f of Object.keys(baseline)) {
  if (!checked.has(f)) {
    if (tighten) bump(f, 0);
    else err(f, '基线中的文件已不存在，请运行 bun run ratchet:tighten 清理僵尸条目');
  }
}

const tip = improved.length ? `tip: ${improved.length} 个文件行数已下降，可运行 bun run ratchet:tighten 锁定收益` : '';
const state = {
  tighten,
  tightened,
  path: baselinePath,
  write: exists || Object.keys(next).length > 0,
  payload: sortRec(next),
  tip,
};
await finishRatchet('file lines', files.length, problems, state);
