import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

const root = resolve(import.meta.dir, '..');
const pkgAgents = [...new Bun.Glob('packages/*/AGENTS.md').scanSync({ cwd: root })].sort();
const docsFiles = [...new Bun.Glob('docs/*.md').scanSync({ cwd: root })].sort();
const playbooksRoot = resolve(root, '.agents/playbooks');
const playbookFiles = existsSync(playbooksRoot)
  ? [...new Bun.Glob('.agents/playbooks/*.md').scanSync({ cwd: root })].sort()
  : [];
const skillsRoot = resolve(root, '.claude/skills');
const projectSkills = existsSync(skillsRoot)
  ? readdirSync(skillsRoot)
      .filter((name) => {
        const dir = resolve(skillsRoot, name);
        return !lstatSync(dir).isSymbolicLink() && statSync(dir).isDirectory() && existsSync(resolve(dir, 'SKILL.md'));
      })
      .sort()
      .map((name) => `.claude/skills/${name}/SKILL.md`)
  : [];
const docSources = ['AGENTS.md', 'README.md', ...docsFiles, ...pkgAgents, ...projectSkills, ...playbookFiles];
const historical = /^docs\/PITFALLS\.md$/;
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
  if (!anchorCache.has(file)) {
    const text = await Bun.file(file).text();
    const out = [],
      seen = new Map();
    Bun.markdown.render(text, {
      heading: (c) => {
        const b = slug(c),
          n = seen.get(b) ?? 0;
        seen.set(b, n + 1);
        out.push(n ? `${b}-${n}` : b);
        return c;
      },
    });
    for (const m of text.matchAll(/\b(?:id|name)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out.push(m[1] ?? m[2]);
    anchorCache.set(file, out);
  }
  return anchorCache.get(file);
}

const failures = [];
let links = 0,
  anchors = 0,
  paths = 0,
  commands = 0;

const agentsLimits = [['AGENTS.md', 16 * 1024], ...pkgAgents.map((s) => [s, 12 * 1024])];
for (const [src, limit] of agentsLimits) {
  const bytes = Buffer.byteLength(await Bun.file(resolve(root, src)).text(), 'utf8');
  if (bytes > limit)
    failures.push(`[docs-check] ${src}: ${bytes} bytes 超过上限 ${limit} bytes -> 请将详细参考下沉到 docs/`);
}

for (const claudeRel of ['CLAUDE.md', ...pkgAgents.map((s) => s.replace(/AGENTS\.md$/, 'CLAUDE.md'))]) {
  const abs = resolve(root, claudeRel);
  const st = lstatSync(abs, { throwIfNoEntry: false });
  if (!st || !st.isSymbolicLink() || readlinkSync(abs) !== 'AGENTS.md') {
    failures.push(`[docs-check] ${claudeRel}: 必须是指向 AGENTS.md 的符号链接`);
  }
}

const readmeLinkedTargets = new Set();
const agentsLinkedTargets = new Set();
for (const source of sources) {
  const file = resolve(root, source);
  const found = [];
  Bun.markdown.render(await Bun.file(file).text(), {
    link: (ch, { href }) => {
      found.push(href);
      return ch;
    },
  });
  for (const href of found) {
    if (!href || href === '#' || href.startsWith('//') || /^[a-z][a-z\d+.-]*:/i.test(href)) continue;
    const hash = href.indexOf('#');
    const before = hash === -1 ? href : href.slice(0, hash);
    const q = before.indexOf('?');
    const pathPart = decode(q === -1 ? before : before.slice(0, q));
    const frag = decode(hash === -1 ? '' : href.slice(hash + 1));
    const fail = (r) => failures.push(`[docs-check] ${source}: ${href} -> ${r}`);
    links += 1;
    if (isAbsolute(pathPart)) {
      fail('绝对路径');
      continue;
    }
    if (!pathPart) {
      if (frag) {
        anchors += 1;
        if (!(await anchorsOf(file)).includes(frag)) fail(`锚点不存在 #${frag}`);
      }
      continue;
    }
    const target = resolve(dirname(file), pathPart);
    if (!inside(target) || (existsSync(target) && !inside(realpathSync(target)))) {
      fail('超出仓库范围');
      continue;
    }
    if (!existsSync(target)) {
      fail(`目标不存在 ${relative(root, target) || '.'}`);
      continue;
    }
    if (source === 'docs/README.md') readmeLinkedTargets.add(target);
    if (source === 'AGENTS.md') agentsLinkedTargets.add(target);
    if (frag) {
      anchors += 1;
      if (!statSync(target).isFile() || !(await anchorsOf(target)).includes(frag)) fail(`锚点不存在 #${frag}`);
    }
  }
}

for (const doc of docsFiles) {
  if (doc !== 'docs/README.md' && !readmeLinkedTargets.has(resolve(root, doc))) {
    failures.push(`[docs-check] docs/README.md: 未链接 ${doc} -> docs/ 下所有文档须从 docs/README.md 可达`);
  }
}
for (const pkgAgent of pkgAgents) {
  if (!agentsLinkedTargets.has(resolve(root, pkgAgent))) {
    failures.push(`[docs-check] AGENTS.md: 未链接 ${pkgAgent} -> 模块规则表须覆盖所有 packages/*/AGENTS.md`);
  }
}

const INLINE_PATH_RE = /^(?:packages|scripts|tests|docs|formal)\/\S+$/;
const shellLangs = new Set(['bash', 'sh', 'zsh', 'shell', 'console']);
const sectionTitles = [],
  indexRows = [];
let indexDone = false;

for (const source of docSources) {
  const lines = (await Bun.file(resolve(root, source)).text()).split(/\r?\n/);
  const isHist = historical.test(source);
  let fenceClose = null,
    fenceLang = '',
    sectionSeen = false;
  for (const [i, line] of lines.entries()) {
    if (indexRows.length && !indexDone && !line.startsWith('|')) indexDone = true;
    if (fenceClose) {
      if (fenceClose.test(line)) {
        fenceClose = null;
        fenceLang = '';
        continue;
      }
      if (isHist || !shellLangs.has(fenceLang)) continue;
      const cand = line.trimStart().replace(/^\$\s+/, '');
      if (/^(?:pnpm|npm)\s+\S/.test(cand)) {
        commands += 1;
        failures.push(`[docs-check] ${source}:${i + 1}: ${cand} -> 禁止 pnpm/npm 运行命令`);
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
      } else if (!sectionSeen && !indexDone && line.startsWith('|')) indexRows.push({ line, number: i + 1 });
      continue;
    }
    for (const m of line.matchAll(/`([^`]+)`/g)) {
      const cand = m[1];
      if (INLINE_PATH_RE.test(cand) && !/[*?[\]{}<>]/.test(cand)) {
        const ctx = line.slice(Math.max(0, m.index - 80), m.index + m[0].length + 80);
        const bare = cand.replace(/#.*$/, '').replace(/:\d+(?:-\d+)?$/, '');
        if (
          !/已删除|旧版|删除重复|不指向/.test(ctx) &&
          !bare.split('/').some((s) => s === 'dist' || s === 'node_modules')
        ) {
          paths += 1;
          if (!existsSync(resolve(root, bare)))
            failures.push(`[docs-check] ${source}:${i + 1}: ${cand} -> 行内路径不存在`);
        }
      }
      if (!/复跑|历史/.test(line) && /^(?:pnpm|npm)\s+\S/.test(cand)) {
        commands += 1;
        failures.push(`[docs-check] ${source}:${i + 1}: ${cand} -> 禁止 pnpm/npm 运行命令`);
      }
    }
  }
}

const rowCells = (row) => {
  const c = row.split(/(?<!\\)\|/);
  if (c.length && !c[0].trim()) c.shift();
  if (c.length && !c.at(-1).trim()) c.pop();
  return c.map((x) => x.trim());
};
const indexed = [];
let validTable = false;
if (!indexRows.length) failures.push('[docs-check] docs/PITFALLS.md: 缺少索引表');
else if (indexRows.length < 2 || indexRows[1].number !== indexRows[0].number + 1)
  failures.push(`[docs-check] docs/PITFALLS.md:${indexRows[0].number}: 索引表格式不符合预期`);
else {
  const hdr = rowCells(indexRows[0].line),
    sepRow = rowCells(indexRows[1].line),
    data = indexRows.slice(2);
  const badRows = data.filter(({ line }) => {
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
    failures.push(`[docs-check] docs/PITFALLS.md:${indexRows[0].number}: 索引表格式不符合预期`);
  } else if (badRows.length) {
    for (const { number } of badRows) failures.push(`[docs-check] docs/PITFALLS.md:${number}: 索引表格式不符合预期`);
  } else {
    validTable = true;
    for (const { line } of data)
      indexed.push(
        ...rowCells(line)[1]
          .split('；')
          .map((s) => s.trim().replace(/\\\|/g, '|'))
          .filter(Boolean),
      );
  }
}
if (validTable) {
  const tally = (xs) => xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map());
  const tc = tally(sectionTitles),
    ic = tally(indexed);
  for (const [t, n] of tc) if (n > (ic.get(t) ?? 0)) failures.push(`[docs-check] docs/PITFALLS.md: 索引缺少 ## ${t}`);
  for (const [x, n] of ic) if (n > (tc.get(x) ?? 0)) failures.push(`[docs-check] docs/PITFALLS.md: 索引多出 ${x}`);
  for (const k of new Set([...tc.keys(), ...ic.keys()]))
    if ((tc.get(k) ?? 0) > 1 || (ic.get(k) ?? 0) > 1) failures.push(`[docs-check] docs/PITFALLS.md: 重复条目 ${k}`);
}

if (failures.length) {
  console.error(failures.join('\n'));
  process.exit(1);
}
console.log(
  `docs navigation OK (${links} links, ${anchors} anchors in ${sources.length} files; ${agentsLimits.length} AGENTS byte caps; ${paths} inline paths, ${commands} npm/pnpm commands, ${sectionTitles.length} pitfall sections indexed)`,
);
