import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

const root = resolve(import.meta.dir, '..');
const packageAgents = [...new Bun.Glob('packages/*/AGENTS.md').scanSync({ cwd: root })].sort();
const docSources = [
  'AGENTS.md',
  'README.md',
  ...[...new Bun.Glob('docs/*.md').scanSync({ cwd: root })].sort(),
  ...packageAgents,
];
const historical = /^docs\/(?:PITFALLS|CAPABILITY-GAP)\.md$/;
const sources = docSources.filter((s) => !historical.test(s));

const slug = (t) =>
  t
    .toLowerCase()
    .replace(/[`*]/g, '')
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
const decode = (v) => {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
};
const inside = (p) => {
  const r = relative(root, p);
  return r === '' || (r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r));
};

const anchorCache = new Map();
async function anchorsOf(file) {
  let cached = anchorCache.get(file);
  if (!cached) {
    const text = await Bun.file(file).text();
    const seen = new Map();
    cached = [];
    Bun.markdown.render(text, {
      heading: (c) => {
        const base = slug(c);
        const n = seen.get(base) ?? 0;
        seen.set(base, n + 1);
        cached.push(n === 0 ? base : `${base}-${n}`);
        return c;
      },
    });
    for (const m of text.matchAll(/\b(?:id|name)\s*=\s*(?:"([^"]*)"|'([^']*)')/g))
      cached.push(m[1] ?? m[2]);
    anchorCache.set(file, cached);
  }
  return cached;
}

const failures = [];
let links = 0;
let anchors = 0;
const agentsLimits = [['AGENTS.md', 16 * 1024], ...packageAgents.map((s) => [s, 12 * 1024])];
for (const [source, limit] of agentsLimits) {
  const bytes = Buffer.byteLength(await Bun.file(resolve(root, source)).text(), 'utf8');
  if (bytes > limit) {
    failures.push(
      `[docs-check] ${source}: ${bytes} bytes 超过上限 ${limit} bytes -> 请将详细参考/总表下沉到 docs/ 并保留上下文指针，避免规则注入被截断`,
    );
  }
}

for (const source of sources) {
  const file = resolve(root, source);
  const found = [];
  Bun.markdown.render(await Bun.file(file).text(), {
    link: (children, { href }) => {
      found.push(href);
      return children;
    },
  });
  for (const href of found) {
    if (!href || href === '#' || href.startsWith('//') || /^[a-z][a-z\d+.-]*:/i.test(href))
      continue;
    const hash = href.indexOf('#');
    const before = hash === -1 ? href : href.slice(0, hash);
    const q = before.indexOf('?');
    const pathPart = decode(q === -1 ? before : before.slice(0, q));
    const fragment = decode(hash === -1 ? '' : href.slice(hash + 1));
    links += 1;
    if (isAbsolute(pathPart)) {
      failures.push(`[docs-check] ${source}: ${href} -> 绝对路径`);
      continue;
    }
    const target = pathPart ? resolve(dirname(file), pathPart) : file;
    if (pathPart && (!inside(target) || (existsSync(target) && !inside(realpathSync(target))))) {
      failures.push(`[docs-check] ${source}: ${href} -> 超出仓库范围`);
      continue;
    }
    if (pathPart && !existsSync(target)) {
      failures.push(
        `[docs-check] ${source}: ${href} -> 目标不存在 ${relative(root, target) || '.'}`,
      );
      continue;
    }
    if (fragment) {
      anchors += 1;
      if (
        (pathPart && !statSync(target).isFile()) ||
        !(await anchorsOf(target)).includes(fragment)
      ) {
        failures.push(`[docs-check] ${source}: ${href} -> 锚点不存在 #${fragment}`);
      }
    }
  }
}

const shellLangs = new Set(['bash', 'sh', 'zsh', 'shell', 'console']);
let paths = 0;
let commands = 0;
const sectionTitles = [];
const indexRows = [];
let indexDone = false;

for (const source of docSources) {
  const lines = (await Bun.file(resolve(root, source)).text()).split(/\r?\n/);
  const isHist = historical.test(source);
  let fenceClose = null;
  let fenceLang = '';
  let sectionSeen = false;
  for (const [idx, line] of lines.entries()) {
    if (indexRows.length && !indexDone && !line.startsWith('|')) indexDone = true;
    if (fenceClose) {
      if (fenceClose.test(line)) {
        fenceClose = null;
        fenceLang = '';
        continue;
      }
      const cmd = line.trimStart().replace(/^\$\s+/, '');
      if (!isHist && shellLangs.has(fenceLang) && /^(?:pnpm|npm)\s+\S/.test(cmd)) {
        commands += 1;
        failures.push(`[docs-check] ${source}:${idx + 1}: ${cmd} -> 禁止 pnpm/npm 运行命令`);
      }
      continue;
    }
    const fm = line.match(/^( {0,3})(`{3,}|~{3,})(.*)$/);
    if (fm && (fm[2][0] !== '`' || !fm[3].includes('`'))) {
      fenceClose = new RegExp(`^ {0,3}${fm[2][0]}{${fm[2].length},}[ \\t]*$`);
      fenceLang = fm[3].trim().split(/\s+/)[0] ?? '';
      continue;
    }
    if (isHist) {
      if (source !== 'docs/PITFALLS.md') continue;
      if (line.startsWith('## ')) {
        sectionSeen = true;
        sectionTitles.push(line.slice(3).trim());
      } else if (!sectionSeen && !indexDone && line.startsWith('|'))
        indexRows.push({ line, number: idx + 1 });
      continue;
    }
    for (const m of line.matchAll(/`([^`]+)`/g)) {
      const c = m[1];
      if (
        /^(?:packages|scripts|tests)\/\S+$/.test(c) &&
        !/[*?[\]{}<>]/.test(c) &&
        !/已删除|旧版|删除重复/.test(
          line.slice(Math.max(0, m.index - 80), m.index + m[0].length + 80),
        )
      ) {
        const bare = c.replace(/:\d+(?:-\d+)?$/, '');
        if (!bare.split('/').some((seg) => /^(?:dist|node_modules)$/.test(seg))) {
          paths += 1;
          if (!existsSync(resolve(root, bare)))
            failures.push(`[docs-check] ${source}:${idx + 1}: ${c} -> 行内路径不存在`);
        }
      }
      if (!/复跑|历史/.test(line) && /^(?:pnpm|npm)\s+\S/.test(c)) {
        commands += 1;
        failures.push(`[docs-check] ${source}:${idx + 1}: ${c} -> 禁止 pnpm/npm 运行命令`);
      }
    }
  }
}

const rowCells = (row) => {
  const cells = row.split(/(?<!\\)\|/);
  if (cells[0]?.trim() === '') cells.shift();
  if (cells.at(-1)?.trim() === '') cells.pop();
  return cells.map((c) => c.trim());
};
const idxErr = (n) => `[docs-check] docs/PITFALLS.md:${n}: 索引表格式不符合预期`;
const indexed = [];
let indexValid = false;
if (!indexRows.length) failures.push('[docs-check] docs/PITFALLS.md: 缺少索引表');
else if (indexRows.length < 2 || indexRows[1].number !== indexRows[0].number + 1)
  failures.push(idxErr(indexRows[0].number));
else {
  const hdr = rowCells(indexRows[0].line);
  const sepRow = rowCells(indexRows[1].line);
  const dataRows = indexRows.slice(2);
  const bad = dataRows.filter(({ line }) => {
    const c = rowCells(line);
    return c.length !== 2 || !c[1];
  });
  if (
    hdr.length !== 2 ||
    hdr[0] !== '症状或任务类别' ||
    hdr[1] !== '相关条目（`##` 节名）' ||
    sepRow.length !== 2 ||
    !sepRow.every((c) => /^:?-{3,}:?$/.test(c))
  ) {
    failures.push(idxErr(indexRows[0].number));
  } else if (bad.length) {
    for (const { number } of bad) failures.push(idxErr(number));
  } else {
    indexValid = true;
    for (const { line } of dataRows)
      indexed.push(
        ...rowCells(line)[1]
          .split('；')
          .map((s) => s.trim().replace(/\\\|/g, '|'))
          .filter(Boolean),
      );
  }
}
if (indexValid) {
  const tally = (xs) => xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map());
  const tc = tally(sectionTitles);
  const ic = tally(indexed);
  for (const [t, n] of tc)
    if (n > (ic.get(t) ?? 0)) failures.push(`[docs-check] docs/PITFALLS.md: 索引缺少 ## ${t}`);
  for (const [i, n] of ic)
    if (n > (tc.get(i) ?? 0)) failures.push(`[docs-check] docs/PITFALLS.md: 索引多出 ${i}`);
  for (const k of new Set([...tc.keys(), ...ic.keys()]))
    if ((tc.get(k) ?? 0) > 1 || (ic.get(k) ?? 0) > 1)
      failures.push(`[docs-check] docs/PITFALLS.md: 重复条目 ${k}`);
}

if (failures.length) {
  console.error(failures.join('\n'));
  console.error(
    '提示：路径只检查行内单行片段中的 `packages|scripts|tests` 引用；命令检查覆盖行内命令与 bash/sh/zsh/shell/console 围栏内的命令；代码片段前后 80 字符内含「已删除」「旧版」或「删除重复」的说明性路径引用已豁免；行内含「复跑」或「历史」的行内命令记录已豁免；docs/PITFALLS.md 与 docs/CAPABILITY-GAP.md 不检查路径与命令。',
  );
  process.exit(1);
}
console.log(
  `docs navigation OK (${links} links, ${anchors} anchors in ${sources.length} files; ${agentsLimits.length} AGENTS byte caps; ${paths} inline paths, ${commands} npm/pnpm commands, ${sectionTitles.length} pitfall sections indexed)`,
);
