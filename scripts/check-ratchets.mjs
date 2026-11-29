import { join } from 'node:path';
import { listRepoFiles, parseRatchetArgs, readBaselineJson, sortRecord } from './lib/git-files.mjs';

const EXCLUDED_DIRS = [
  'packages/db/migrations/',
  'packages/core/src/generated/',
  'scripts/baselines/',
];
const EXCLUDED_FILES = [
  'packages/web/src/routeTree.gen.ts',
  'packages/web/src/lib/cn-tables.ts',
  'scripts/check-ratchets.mjs',
];
const PROD_SRC_RE = /^packages\/[^/]+\/src\//;
const DOUBLE_CAST_RE = /\bas\s+unknown\s+as\b/g;
const FORBIDDEN_RE = /(@ts-ignore\b|@ts-nocheck\b|\beslint-disable(?:-(?:next-)?line)?\b)/;
const SUPPRESSION_CHECKS = [
  [/\b(biome-ignore(?:-all)?)\b(.*)$/, (t) => /:\s*\S/.test(t)],
  [/\b(oxlint-disable(?:-next-line|-line)?)\b(.*)$/, (t) => /(?:--|:)\s*\S/.test(t)],
  [/(@ts-expect-error)\b(.*)$/, (t) => t.replace(/^[\s:-]+/, '').replace(/\s+/g, '').length >= 4],
];
const REGEX_PRE_KEYWORDS = new Set(
  'return throw case default else do typeof void delete in instanceof of await yield new export as'.split(
    ' ',
  ),
);

function trySkipRegex(src, start) {
  for (let i = start + 1, inClass = false; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '\n' || ch === '\r') return -1;
    if (ch === '\\') i += 1;
    else if (ch === '[') inClass = true;
    else if (ch === ']' && inClass) inClass = false;
    else if (ch === '/' && !inClass) {
      let end = i + 1;
      while (end < src.length && /[a-zA-Z]/.test(src[end])) end += 1;
      return end;
    }
  }
  return -1;
}

function scanSource(src) {
  const comments = [];
  let codeOut = '';
  let line = 1;
  let i = 0;
  let canStartRegex = true;
  const braceStack = [];

  const blankSpan = (start, end) => {
    const slice = src.slice(start, end);
    for (let k = 0; k < slice.length; k += 1) if (slice[k] === '\n') line += 1;
    return slice.replace(/[^\n]/g, ' ');
  };

  const scanTemplateTail = () => {
    while (i < src.length) {
      if (src[i] === '\\') {
        const end = Math.min(i + 2, src.length);
        codeOut += blankSpan(i, end);
        i = end;
      } else if (src[i] === '`') {
        codeOut += '`';
        i += 1;
        canStartRegex = false;
        return;
      } else if (src[i] === '$' && src[i + 1] === '{') {
        codeOut += '${';
        i += 2;
        braceStack.push({ depth: 1 });
        canStartRegex = true;
        return;
      } else {
        if (src[i] === '\n') {
          line += 1;
          codeOut += '\n';
        } else codeOut += ' ';
        i += 1;
      }
    }
  };

  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '\n') {
      line += 1;
      codeOut += '\n';
      i += 1;
    } else if (ch === ' ' || ch === '\t' || ch === '\r') {
      codeOut += ch;
      i += 1;
    } else if (ch === '/' && next === '/') {
      if (i >= 2 && src[i - 1] === ':' && /[a-zA-Z]/.test(src[i - 2])) {
        codeOut += '//';
        i += 2;
        canStartRegex = true;
      } else {
        const end = src.indexOf('\n', i + 2);
        const stop = end === -1 ? src.length : end;
        comments.push({ text: src.slice(i + 2, stop), startLine: line });
        codeOut += ' '.repeat(stop - i);
        i = stop;
      }
    } else if (ch === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2);
      const bodyEnd = end === -1 ? src.length : end;
      comments.push({ text: src.slice(i + 2, bodyEnd), startLine: line });
      const closeEnd = end === -1 ? src.length : end + 2;
      codeOut += blankSpan(i, closeEnd);
      i = closeEnd;
    } else if (ch === "'" && i > 0 && /[a-zA-Z0-9]/.test(src[i - 1])) {
      codeOut += ch;
      i += 1;
    } else if (ch === "'" || ch === '"') {
      let end = i + 1;
      let closed = false;
      while (end < src.length && src[end] !== '\n') {
        if (src[end] === '\\') end += 2;
        else if (src[end] === ch) {
          end += 1;
          closed = true;
          break;
        } else end += 1;
      }
      codeOut += closed ? ch + blankSpan(i + 1, end - 1) + ch : ch + blankSpan(i + 1, end);
      i = end;
      canStartRegex = false;
    } else if (ch === '`') {
      codeOut += '`';
      i += 1;
      scanTemplateTail();
    } else if (ch === '{') {
      if (braceStack.length > 0) braceStack[braceStack.length - 1].depth += 1;
      codeOut += '{';
      i += 1;
      canStartRegex = true;
    } else if (ch === '}') {
      const top = braceStack[braceStack.length - 1];
      if (top) {
        top.depth -= 1;
        if (top.depth === 0) {
          braceStack.pop();
          codeOut += '}';
          i += 1;
          scanTemplateTail();
          continue;
        }
      }
      codeOut += '}';
      i += 1;
      canStartRegex = true;
    } else if (ch === '/' && canStartRegex && trySkipRegex(src, i) !== -1) {
      const end = trySkipRegex(src, i);
      codeOut += `/${' '.repeat(Math.max(0, end - i - 2))}/`;
      i = end;
      canStartRegex = false;
    } else if (/[a-zA-Z_$]/.test(ch)) {
      let end = i + 1;
      while (end < src.length && /[a-zA-Z0-9_$]/.test(src[end])) end += 1;
      const ident = src.slice(i, end);
      codeOut += ident;
      i = end;
      canStartRegex = REGEX_PRE_KEYWORDS.has(ident);
    } else if (/[0-9]/.test(ch)) {
      let end = i + 1;
      while (end < src.length && /[0-9a-zA-Z._]/.test(src[end])) end += 1;
      codeOut += src.slice(i, end);
      i = end;
      canStartRegex = false;
    } else if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      codeOut += ch + next;
      i += 2;
      canStartRegex = false;
    } else {
      codeOut += ch;
      i += 1;
      canStartRegex = ch !== ')' && ch !== ']';
    }
  }
  return { comments, codeOut };
}

const { root, baselinePath, tighten } = parseRatchetArgs(
  process.argv.slice(2),
  'scripts/baselines/suppressions.json',
);
const { exists: baselineExists, data: baselineRaw } = await readBaselineJson(
  baselinePath,
  { suppressions: {}, doubleCasts: {} },
  'ratchets',
);
const asObj = (v) => (v && typeof v === 'object' ? v : {});
const baseSup = asObj(baselineRaw.suppressions);
const baseCast = asObj(baselineRaw.doubleCasts);
const nextSup = { ...baseSup };
const nextCast = { ...baseCast };

const files = listRepoFiles(root, {
  extensions: ['.ts', '.tsx', '.js', '.mjs'],
  excludedDirs: EXCLUDED_DIRS,
  excludedFiles: EXCLUDED_FILES,
});
const checkedSet = new Set(files);
const problems = [];
const supByFile = new Map();
const castByFile = new Map();

for (const file of files) {
  const { comments, codeOut } = scanSource(await Bun.file(join(root, file)).text());
  const supLines = [];
  for (const comment of comments) {
    comment.text.split('\n').forEach((lineText, offset) => {
      const ln = comment.startLine + offset;
      const forbidden = lineText.match(FORBIDDEN_RE);
      if (forbidden) {
        problems.push(
          `[suppression-forbidden] ${file}:${ln}: 禁止使用 ${forbidden[1]}，请修复根因或使用带说明的 @ts-expect-error / biome-ignore`,
        );
      }
      for (const [re, valid] of SUPPRESSION_CHECKS) {
        const m = lineText.match(re);
        if (!m) continue;
        supLines.push(ln);
        if (!valid(m[2]))
          problems.push(`[suppression-reason] ${file}:${ln}: ${m[1]} 必须附带具体原因说明`);
      }
    });
  }
  if (supLines.length > 0) supByFile.set(file, supLines);
  if (PROD_SRC_RE.test(file)) {
    const castLines = [...codeOut.matchAll(DOUBLE_CAST_RE)]
      .filter((m) => m.index !== undefined)
      .map((m) => codeOut.slice(0, m.index).split('\n').length);
    if (castLines.length > 0) castByFile.set(file, castLines);
  }
}

const improved = [[], []];
let tightened = false;
const specs = [
  [
    'suppression-ratchet',
    '抑制注释',
    '请修复根因而非新增抑制',
    '抑制注释已归零',
    baseSup,
    supByFile,
    nextSup,
    () => true,
  ],
  [
    'double-cast-ratchet',
    'as unknown as',
    '请改用类型收窄或 schema 校验',
    'as unknown as 已归零',
    baseCast,
    castByFile,
    nextCast,
    (f) => PROD_SRC_RE.test(f),
  ],
];
specs.forEach(([tag, kind, fixHint, zeroMsg, base, actual, next, extraValid], idx) => {
  for (const [file, lines] of actual) {
    const allowed = base[file] ?? 0;
    if (lines.length > allowed) {
      problems.push(
        `[${tag}] ${file}: 发现 ${lines.length} 处 ${kind}，超过基线允许的 ${allowed} 处（行号: ${lines.join(', ')}），${fixHint}`,
      );
    } else if (lines.length < allowed) {
      if (tighten) {
        next[file] = lines.length;
        tightened = true;
      } else improved[idx].push(file);
    }
  }
  for (const file of Object.keys(base)) {
    if (!checkedSet.has(file) || !extraValid(file) || (actual.get(file)?.length ?? 0) === 0) {
      if (tighten) {
        delete next[file];
        tightened = true;
      } else {
        const reason = !checkedSet.has(file) ? '基线中的文件已不存在' : zeroMsg;
        problems.push(`[${tag}] ${file}: ${reason}，请运行 bun run ratchet:tighten 清理僵尸条目`);
      }
    }
  }
});

if (
  tighten &&
  tightened &&
  (baselineExists || Object.keys(nextSup).length > 0 || Object.keys(nextCast).length > 0)
) {
  await Bun.write(
    baselinePath,
    `${JSON.stringify({ suppressions: sortRecord(nextSup), doubleCasts: sortRecord(nextCast) }, null, 2)}\n`,
  );
}
if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(
  tighten
    ? `ratchets tighten OK (${files.length} files checked${tightened ? ', baseline updated' : ''})`
    : `ratchets OK (${files.length} files checked)`,
);
if (!tighten && (improved[0].length > 0 || improved[1].length > 0)) {
  console.log(
    `tip: ${improved[0].length} 个文件抑制注释与 ${improved[1].length} 个文件双断言已下降，可运行 bun run ratchet:tighten 锁定收益`,
  );
}
