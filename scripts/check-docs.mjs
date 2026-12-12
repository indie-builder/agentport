import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const glob = (pat) => [...new Bun.Glob(pat).scanSync({ cwd: root })].sort();
const [pkgAgents, docsFiles] = [glob('packages/*/AGENTS.md'), glob('docs/*.md')];
const playbooks = existsSync(resolve(root, '.agents/playbooks')) ? glob('.agents/playbooks/*.md') : [];
const notLink = (p) => !lstatSync(dirname(resolve(root, p))).isSymbolicLink();
const skills = existsSync(resolve(root, '.claude/skills')) ? glob('.claude/skills/*/SKILL.md').filter(notLink) : [];
const docSources = ['AGENTS.md', 'README.md', ...docsFiles, ...pkgAgents, ...skills, ...playbooks];
const sources = docSources.filter((s) => s !== 'docs/PITFALLS.md');
const load = async (s) => [resolve(root, s), await Bun.file(resolve(root, s)).text()];
const texts = new Map(await Promise.all(docSources.map(load)));
const readText = (f) => texts.get(f) ?? readFileSync(f, 'utf8');
const slug = (t) => t.toLowerCase().replace(/[^\p{L}\p{N}\s_-]|\s/gu, (c) => (/\s/.test(c) ? '-' : ''));
const decode = (v) => {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
};
const inside = (p, r = relative(root, p).replaceAll('\\', '/')) => !/^\.\.(?:\/|$)/.test(r) && !isAbsolute(r);
const anchorCache = new Map();
function anchorsOf(file) {
  if (anchorCache.has(file)) return anchorCache.get(file);
  const [text, out, seen] = [readText(file), [], new Map()];
  const heading = (c) => {
    const [b, n] = [slug(c), seen.get(slug(c)) ?? 0];
    return (seen.set(b, n + 1), out.push(n ? `${b}-${n}` : b), c);
  };
  Bun.markdown.render(text, { heading });
  for (const m of text.matchAll(/\b(?:id|name)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out.push(m[1] ?? m[2]);
  return anchorCache.set(file, out).get(file);
}

const [failures, cnt, readmeLinked, agentsLinked] = [[], { l: 0, a: 0, p: 0, c: 0 }, new Set(), new Set()];
const fail = (src, msg) => failures.push(`[docs-check] ${src}: ${msg}`);
const agentFiles = ['AGENTS.md', ...pkgAgents];
for (const src of agentFiles) {
  const [bytes, limit] = [Buffer.byteLength(readText(resolve(root, src)), 'utf8'), src === 'AGENTS.md' ? 16384 : 12288];
  if (bytes > limit) fail(src, `${bytes} bytes 超过上限 ${limit} bytes -> 请将详细参考下沉到 docs/`);
  const [claude, abs] = [
    src.replace(/AGENTS\.md$/, 'CLAUDE.md'),
    resolve(root, src.replace(/AGENTS\.md$/, 'CLAUDE.md')),
  ];
  if (!lstatSync(abs, { throwIfNoEntry: false })?.isSymbolicLink() || readlinkSync(abs) !== 'AGENTS.md')
    fail(claude, '必须是指向 AGENTS.md 的符号链接');
}

function checkLink(src, file, href) {
  if (!href || href === '#' || href.startsWith('//') || /^[a-z][a-z\d+.-]*:/i.test(href)) return;
  const [before = '', rawFrag = ''] = href.split('#');
  const [pathPart, frag] = [decode(before.split('?')[0]), decode(rawFrag)];
  cnt.l += 1;
  if (isAbsolute(pathPart)) return fail(src, `${href} -> 绝对路径`);
  const target = pathPart ? resolve(dirname(file), pathPart) : file;
  if (pathPart) {
    if (!inside(target) || (existsSync(target) && !inside(realpathSync(target))))
      return fail(src, `${href} -> 超出仓库范围`);
    if (!existsSync(target)) return fail(src, `${href} -> 目标不存在 ${relative(root, target) || '.'}`);
    if (src === 'docs/README.md') readmeLinked.add(target);
    if (src === 'AGENTS.md') agentsLinked.add(target);
  }
  if (frag && (++cnt.a, (pathPart && !statSync(target).isFile()) || !anchorsOf(target).includes(frag)))
    fail(src, `${href} -> 锚点不存在 #${frag}`);
}
for (const src of sources) {
  const [file, found] = [resolve(root, src), []];
  Bun.markdown.render(readText(file), { link: (ch, { href }) => (found.push(href), ch) });
  for (const href of found) checkLink(src, file, href);
}
for (const d of docsFiles)
  if (d !== 'docs/README.md' && !readmeLinked.has(resolve(root, d)))
    fail('docs/README.md', `未链接 ${d} -> docs/ 下所有文档须从 docs/README.md 可达`);
for (const p of pkgAgents)
  if (!agentsLinked.has(resolve(root, p)))
    fail('AGENTS.md', `未链接 ${p} -> 模块规则表须覆盖所有 packages/*/AGENTS.md`);

const [SHELL, sections, rows] = [new Set(['bash', 'sh', 'zsh', 'shell', 'console']), [], []];
let idxDone = false;
const banNpm = (loc, c) =>
  /^(?:pnpm|npm)\s+\S/.test(c) ? ((cnt.c += 1), fail(loc, `${c} -> 禁止 pnpm/npm 运行命令`)) : 0;
for (const src of docSources) {
  const isPit = src === 'docs/PITFALLS.md';
  let [closeRe, lang, secSeen] = [null, '', false];
  for (const [i, line] of readText(resolve(root, src)).split(/\r?\n/).entries()) {
    if (rows.length && !idxDone && !line.startsWith('|')) idxDone = true;
    const fm = !closeRe && line.match(/^( {0,3})(`{3,}|~{3,})(.*)$/);
    if (closeRe) {
      if (closeRe.test(line)) [closeRe, lang] = [null, ''];
      else if (!isPit && SHELL.has(lang)) banNpm(`${src}:${i + 1}`, line.trimStart().replace(/^\$\s+/, ''));
    } else if (fm && (fm[2][0] !== '`' || !fm[3].includes('`'))) {
      const fRe = new RegExp(`^ {0,3}${fm[2][0]}{${fm[2].length},}[ \\t]*$`);
      [closeRe, lang] = [fRe, fm[3].trim().split(/\s+/)[0] ?? ''];
    } else if (isPit) {
      if (line.startsWith('## ')) [secSeen] = [true, sections.push(line.slice(3).trim())];
      else if (!secSeen && !idxDone && line.startsWith('|')) rows.push({ line, number: i + 1 });
    } else {
      for (const m of line.matchAll(/`([^`]+)`/g)) {
        const cand = m[1];
        if (/^(?:packages|scripts|tests|docs|formal)\/\S+$/.test(cand) && !/[*?[\]{}<>]/.test(cand)) {
          const ctx = line.slice(Math.max(0, m.index - 80), m.index + m[0].length + 80);
          const bare = cand.replace(/#.*$/, '').replace(/:\d+(?:-\d+)?$/, '');
          if (!/已删除|旧版|删除重复|不指向/.test(ctx) && !/(?:^|\/)(?:dist|node_modules)(?:\/|$)/.test(bare)) {
            cnt.p += 1;
            if (!existsSync(resolve(root, bare))) fail(`${src}:${i + 1}`, `${cand} -> 行内路径不存在`);
          }
        }
        if (!/复跑|历史/.test(line)) banNpm(`${src}:${i + 1}`, cand);
      }
    }
  }
}

const trimAll = (xs) => xs.map((x) => x.trim());
const cells = (r) => trimAll(r.replace(/^\s*\||\|\s*$/g, '').split(/(?<!\\)\|/));
function checkPitfalls() {
  const pit = 'docs/PITFALLS.md';
  if (!rows.length) return fail(pit, '缺少索引表');
  const [hdr, sep] = [cells(rows[0].line), rows[1] ? cells(rows[1].line) : []];
  const hdrOk = rows.length >= 2 && rows[1].number === rows[0].number + 1;
  const colsOk = hdr.join('\0') === '症状或任务类别\0相关条目（`##` 节名）' && sep.length === 2;
  if (!hdrOk || !colsOk || !sep.every((c) => /^:?-{3,}:?$/.test(c)))
    return fail(`${pit}:${rows[0].number}`, '索引表格式不符合预期');
  const data = rows.slice(2);
  const bad = data.filter(({ line }) => cells(line).length !== 2 || !cells(line)[1]);
  if (bad.length) return bad.forEach(({ number }) => fail(`${pit}:${number}`, '索引表格式不符合预期'));
  const rawIdx = data.flatMap(({ line }) => cells(line)[1].split('；'));
  const indexed = rawIdx.map((s) => s.trim().replace(/\\\|/g, '|')).filter(Boolean);
  const tally = (xs) => xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map());
  const [tc, ic] = [tally(sections), tally(indexed)];
  for (const [t, n] of tc) if (n > (ic.get(t) ?? 0)) fail(pit, `索引缺少 ## ${t}`);
  for (const [x, n] of ic) if (n > (tc.get(x) ?? 0)) fail(pit, `索引多出 ${x}`);
  for (const k of new Set([...tc.keys(), ...ic.keys()]))
    if ((tc.get(k) ?? 0) > 1 || (ic.get(k) ?? 0) > 1) fail(pit, `重复条目 ${k}`);
}
checkPitfalls();

if (failures.length) {
  console.error(failures.join('\n'));
  process.exit(1);
}
const summary = `${cnt.l} links, ${cnt.a} anchors in ${sources.length} files; ${agentFiles.length} AGENTS byte caps; ${cnt.p} inline paths, ${cnt.c} npm/pnpm commands, ${sections.length} pitfall sections indexed`;
console.log(`docs navigation OK (${summary})`);
