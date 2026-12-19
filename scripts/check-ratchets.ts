import { join } from 'node:path';

import { parseSync, Visitor } from 'oxc-parser';

import { finishRatchet, listRepoFiles, loadBaseline, parseRatchetArgs, sortRec } from './check-utils.js';

const EXCL_D = ['packages/db/migrations/', 'packages/core/src/generated/', 'scripts/baselines/'];
const EXCL_F = ['packages/web/src/routeTree.gen.ts', 'packages/web/src/lib/cn-tables.ts', 'scripts/check-ratchets.ts'];
const PROD_RE = /^packages\/[^/]+\/src\//;
const SUP_RE = /@ts-(?:ignore|nocheck|expect-error)\b|\b(?:eslint-disable|biome-ignore|oxlint-disable)\b/;
const FORBID_RE = /(@ts-ignore\b|@ts-nocheck\b|\beslint-disable(?:-(?:next-)?line)?\b|\bbiome-ignore(?:-all)?\b)/;
const CAST_RE =
  /\bas(?:\s|\(|\/\*[\s\S]*?\*\/|\/\/[^\r\n\u2028\u2029]*(?:\r\n?|\n|\u2028|\u2029))+unknown(?:\s|\)|\/\*[\s\S]*?\*\/|\/\/[^\r\n\u2028\u2029]*(?:\r\n?|\n|\u2028|\u2029))+as\b/;
const RULES: readonly (readonly [RegExp, (s: string) => boolean])[] = [
  [/\b(oxlint-disable(?:-next-line|-line)?)\b(.*)$/, (s) => /(?:--|:)\s*\S/.test(s)],
  [/(@ts-expect-error)\b(.*)$/, (s) => s.replace(/^[\s:-]+/, '').replace(/\s+/g, '').length >= 4],
];

const lineAt = (s: string, off: number) => s.slice(0, off).split('\n').length;

function inspectFile(file: string, src: string, checkCast: boolean) {
  const lang = file.endsWith('.tsx') ? 'tsx' : file.endsWith('.ts') ? 'ts' : 'js';
  const ast = parseSync(file, src, { sourceType: 'unambiguous', lang });
  const problems: string[] = [];
  const supLines: number[] = [];
  const castLines: number[] = [];
  for (const c of ast.comments) {
    const start = lineAt(src, c.start);
    for (const [off, text] of c.value.split('\n').entries()) {
      const [ln, at, bad] = [start + off, `${file}:${start + off}`, text.match(FORBID_RE)];
      if (bad) {
        const tip = '请修复根因或使用带说明的 @ts-expect-error / oxlint-disable-next-line';
        problems.push(`[suppression-forbidden] ${at}: 禁止使用 ${bad[1]}，${tip}`);
      }
      for (const [re, ok] of RULES) {
        const m = text.match(re);
        if (!m) continue;
        supLines.push(ln);
        if (!ok(m[2] ?? '')) problems.push(`[suppression-reason] ${at}: ${m[1]} 必须附带具体原因说明`);
      }
    }
  }
  if (checkCast) {
    new Visitor({
      TSAsExpression(node) {
        let inner = node.expression;
        while (inner.type === 'ParenthesizedExpression') inner = inner.expression;
        if (inner.type === 'TSAsExpression' && inner.typeAnnotation.type === 'TSUnknownKeyword')
          castLines.push(lineAt(src, node.start));
      },
    }).visit(ast.program);
  }
  return { problems, supLines, castLines };
}

type RatchetBaseline = { suppressions?: Record<string, number>; doubleCasts?: Record<string, number> };

const { root, baselinePath, tighten } = parseRatchetArgs(process.argv.slice(2), 'scripts/baselines/suppressions.json');
const { exists, data: raw } = await loadBaseline<RatchetBaseline>(baselinePath, 'ratchets', {
  suppressions: {},
  doubleCasts: {},
});
const objOr = (v: unknown): Record<string, number> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, number>) : {};
const [baseSup, baseCast] = [objOr(raw.suppressions), objOr(raw.doubleCasts)];
const [nextSup, nextCast] = [{ ...baseSup }, { ...baseCast }];
let tightened = false;

const files = listRepoFiles(root, ['.ts', '.tsx', '.js', '.mjs'], EXCL_D, EXCL_F);
const checked = new Set(files);
const problems: string[] = [];
const supMap = new Map<string, number[]>();
const castMap = new Map<string, number[]>();
const results = await Promise.all(
  files.map(async (f) => {
    const src = await Bun.file(join(root, f)).text();
    const needCast = PROD_RE.test(f) && CAST_RE.test(src);
    return SUP_RE.test(src) || needCast ? inspectFile(f, src, needCast) : null;
  }),
);
for (const [i, f] of files.entries()) {
  const r = results[i];
  if (!r) continue;
  problems.push(...r.problems);
  if (r.supLines.length) supMap.set(f, r.supLines);
  if (r.castLines.length) castMap.set(f, r.castLines);
}

function checkBucket(
  tag: string,
  curMap: Map<string, number[]>,
  base: Record<string, number>,
  next: Record<string, number>,
  label: string,
  fix: string,
  extraZombie?: (f: string) => boolean,
) {
  const improved: string[] = [];
  const bump = (f: string, n: number) => {
    if (n) next[f] = n;
    else delete next[f];
    tightened = true;
  };
  for (const [f, lines] of curMap) {
    const allowed = base[f] ?? 0;
    if (lines.length > allowed) {
      const loc = `发现 ${lines.length} 处${label}，超过基线允许的 ${allowed} 处（行号: ${lines.join(', ')}）`;
      problems.push(`[${tag}] ${f}: ${loc}，${fix}`);
    } else if (lines.length < allowed) {
      if (tighten) bump(f, lines.length);
      else improved.push(f);
    }
  }
  for (const f of Object.keys(base)) {
    if (!checked.has(f) || extraZombie?.(f) || !(curMap.get(f)?.length ?? 0)) {
      if (tighten) bump(f, 0);
      else {
        const why = checked.has(f) ? `${label}已归零` : '基线中的文件已不存在';
        problems.push(`[${tag}] ${f}: ${why}，请运行 bun run ratchet:tighten 清理僵尸条目`);
      }
    }
  }
  return improved;
}

const impSup = checkBucket('suppression-ratchet', supMap, baseSup, nextSup, '抑制注释', '请修复根因而非新增抑制');
const nonProd = (f: string) => !PROD_RE.test(f);
const impCast = checkBucket(
  'double-cast-ratchet',
  castMap,
  baseCast,
  nextCast,
  'as unknown as',
  '请改用类型收窄或 schema 校验',
  nonProd,
);
const write = exists || Object.keys(nextSup).length > 0 || Object.keys(nextCast).length > 0;
const tip =
  impSup.length || impCast.length
    ? `tip: ${impSup.length} 个文件抑制注释与 ${impCast.length} 个文件双断言已下降，可运行 bun run ratchet:tighten 锁定收益`
    : '';
const payload = { suppressions: sortRec(nextSup), doubleCasts: sortRec(nextCast) };
const state = { tighten, tightened, path: baselinePath, write, payload, tip };
await finishRatchet('ratchets', files.length, problems, state);
