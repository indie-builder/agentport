import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative } from 'node:path';
import { parse } from '@babel/parser';
import traverse, { type Binding, type NodePath } from '@babel/traverse';
import {
  type AstNode,
  importedBinding,
  isInTypePosition,
  isMember,
  isUnboundGlobalOrMember,
  nameOf,
  type ParsedModule,
  stringLiteral,
  unwrapExpression,
  unwrapNodePath,
} from './ast-utils.js';
import { findCycles } from './cycles.js';
import {
  lineAt,
  scanTemplateLiteral,
  skipBalancedBraces,
  skipBalancedParens,
  skipQuoted,
  stripComments,
  stripCssComments,
} from './scanner.js';

type ModuleImport = {
  specifier: string;
  line: number;
  isTypeOnly: boolean;
  isDynamic: boolean;
};

export type ContractContext = {
  root: string;
  problems: string[];
  hasRule: (rule: string) => boolean;
  hasAnyRule: (rules: readonly string[]) => boolean;
  report: (rule: string, message: string) => void;
  walk: (dir: string, ext: RegExp) => string[];
  rel: (file: string) => string;
  read: (file: string) => string;
  readStripped: (file: string) => string;
  readModule: (file: string) => ParsedModule;
  getModuleImports: (file: string) => ModuleImport[];
  extractModuleImports: (file: string) => ModuleImport[];
  lineAt: (src: string, index: number) => number;
  stripComments: (src: string) => string;
  stripCssComments: (src: string) => string;
  scanTemplateLiteral: typeof scanTemplateLiteral;
  skipBalancedBraces: typeof skipBalancedBraces;
  skipBalancedParens: typeof skipBalancedParens;
  skipQuoted: typeof skipQuoted;
  importedBinding: typeof importedBinding;
  unwrapExpression: typeof unwrapExpression;
  unwrapNodePath: typeof unwrapNodePath;
  stringLiteral: typeof stringLiteral;
  isMember: typeof isMember;
  isUnboundGlobalOrMember: typeof isUnboundGlobalOrMember;
  matchesPackage: (spec: string, pkg: string) => boolean;
  checkForbiddenImports: (
    files: readonly string[],
    forbiddenPackages: readonly string[],
    onViolation: (file: string, imp: ModuleImport) => void,
  ) => void;
  checkEnvAccess: (
    files: readonly string[],
    excludeRelPath: string | null,
    onViolation: (displayPath: string, line: number, source: string) => void,
  ) => void;
  resolveModule: (file: string, specifier: string) => string | undefined;
  findCycles: typeof findCycles;
  packagesDir: string;
  webFiles: string[];
  apiFiles: string[];
  workerFiles: string[];
  coreFiles: string[];
  sharedFiles: string[];
  contractFiles: string[];
  dbFiles: string[];
  dbSchemaFiles: string[];
  sandboxFiles: string[];
  allSrcFiles: string[];
};

export type RuleModule = {
  rules: readonly string[];
  run: (ctx: ContractContext) => void;
};

export function matchesPackage(spec: string, pkg: string): boolean {
  return spec === pkg || spec.startsWith(`${pkg}/`);
}

function walkDir(dir: string, ext: RegExp): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walkDir(full, ext));
    else if (ext.test(name)) out.push(full);
  }
  return out;
}

function envSourceOfModule(specifier: string): 'process' | 'Bun' | null {
  if (specifier === 'node:process' || specifier === 'process') return 'process';
  if (specifier === 'bun') return 'Bun';
  return null;
}

function resolveEnvRootSource(
  path: NodePath<AstNode | null>,
  seen: Set<Binding> = new Set(),
): 'process' | 'Bun' | null {
  const unwrapped = unwrapNodePath(path);
  if (unwrapped.node === null) return null;
  if (unwrapped.isIdentifier()) {
    const name = unwrapped.node.name;
    const binding = unwrapped.scope.getBinding(name);
    if (!binding) return name === 'process' ? 'process' : name === 'Bun' ? 'Bun' : null;
    const impPath = binding.path;
    if (
      (impPath.isImportDefaultSpecifier() || impPath.isImportNamespaceSpecifier()) &&
      impPath.parent.type === 'ImportDeclaration' &&
      impPath.parent.importKind !== 'type'
    ) {
      return envSourceOfModule(impPath.parent.source.value);
    }
    const imp = importedBinding(binding);
    if (imp?.name === 'default') return envSourceOfModule(imp.source);
    if (
      binding.constant &&
      impPath.isVariableDeclarator() &&
      impPath.get('id').isIdentifier() &&
      impPath.node.init &&
      !seen.has(binding)
    ) {
      seen.add(binding);
      return resolveEnvRootSource(impPath.get('init'), seen);
    }
    return null;
  }
  if (unwrapped.isMemberExpression() || unwrapped.isOptionalMemberExpression()) {
    if (isMember(unwrapped.node, 'default')) {
      return resolveEnvRootSource(unwrapped.get('object'), seen);
    }
    const target = isMember(unwrapped.node, 'process')
      ? 'process'
      : isMember(unwrapped.node, 'Bun')
        ? 'Bun'
        : null;
    if (!target) return null;
    const obj = unwrapNodePath(unwrapped.get('object'));
    if (obj.node === null) return null;
    return obj.isIdentifier() &&
      obj.node.name === 'globalThis' &&
      !obj.scope.getBinding('globalThis')
      ? target
      : null;
  }
  if (unwrapped.isAwaitExpression()) {
    const arg = unwrapNodePath(unwrapped.get('argument'));
    if (arg.isImportExpression()) {
      const spec = stringLiteral(arg.node.source);
      return spec ? envSourceOfModule(spec) : null;
    }
  }
  if (unwrapped.isImportExpression()) {
    const spec = stringLiteral(unwrapped.node.source);
    return spec ? envSourceOfModule(spec) : null;
  }
  if (
    (unwrapped.isCallExpression() || unwrapped.isOptionalCallExpression()) &&
    isUnboundGlobalOrMember(unwrapped.get('callee'), 'require')
  ) {
    const spec = stringLiteral(unwrapped.node.arguments[0]);
    return spec ? envSourceOfModule(spec) : null;
  }
  return null;
}

function isEnvObjectProperty(prop: AstNode): boolean {
  if (prop.type !== 'ObjectProperty') return false;
  if (!prop.computed && prop.key.type === 'Identifier') return prop.key.name === 'env';
  return stringLiteral(prop.key) === 'env';
}

const IMPORT_FALLBACK_RE =
  /\brequire\s*(?:\?\.\s*)?\(|(?<![.\w$])import\s*\(|=\s*require\s*\(|\bimport\s+(?:type\s+)?[a-zA-Z_$][\w$]*\s*=/;
const TAIL_IMPORT_RE =
  /(?<![.\w$])import(?:\s*['"{*]|\s+(?!\d)[\w$])|\bexport\s*(?:type\b\s*)?(?:\*(?:\s*as\s+(?:[a-zA-Z_$][\w$]*|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")\s+|\s*)from|\{(?:[^}'"]|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")*\}\s*from)\s*['"]/g;
const REGEX_PREFIX_KEYWORDS = new Set(
  'return throw case default else do in instanceof typeof void delete await yield of new'.split(
    ' ',
  ),
);
const COND_PARENS_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

const isIdentStart = (c: number): boolean =>
  (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c >= 128;
const isIdentPart = (c: number): boolean => isIdentStart(c) || (c >= 48 && c <= 57);

function countNewlines(src: string, from: number, to: number): number {
  let count = 0;
  let idx = src.indexOf('\n', from);
  while (idx !== -1 && idx < to) {
    count += 1;
    idx = src.indexOf('\n', idx + 1);
  }
  return count;
}

const stripCommentsFast = (src: string): string =>
  src.includes('//') || src.includes('/*') ? stripComments(src) : src;

function areAllNamedSpecsTypeOnly(body: string): boolean {
  let count = 0;
  for (const raw of body.split(',')) {
    const item = raw.trim();
    if (!item) continue;
    count += 1;
    if (!/^type\s+(?!as\s+\S)\S/.test(item)) return false;
  }
  return count > 0;
}

const ST_SIDE_IMPORT = /import\s*(['"])([^'"\\\n\r]+)\1/y;
const ST_IMPORT =
  /import\s*(?:(type)\b\s*)?(?:[a-zA-Z_$][\w$]*(?:\s*,\s*(?:\*\s*as\s+[a-zA-Z_$][\w$]*\s+|\{([^}]*)\}\s*)|\s+)|(?:\*\s*as\s+[a-zA-Z_$][\w$]*\s+|\{([^}]*)\}\s*))from\s*(['"])([^'"\\\n\r]+)\4/y;
const ST_EXPORT_ALL =
  /export\s*(?:(type)\b\s*)?\*(?:\s*as\s+[a-zA-Z_$][\w$]*\s+|\s*)from\s*(['"])([^'"\\\n\r]+)\2/y;
const ST_EXPORT_NAMED =
  /export\s*(?:(type)\b\s*)?\{([^}]*)\}(?:\s*from\s*(['"])([^'"\\\n\r]+)\3)?/y;
const ST_DECLARE_MOD = /\s+module\s*(['"])[^'"\\\n\r]+\1\s*\{/y;
const ST_DOT = /\s*\./y;
const ST_FROM = /\s*from\b/y;
const ST_EXP_HEAD = /\s*(?:\*|\{|type\b\s*(?:\*|\{))/y;

function matchSticky(re: RegExp, src: string, pos: number): RegExpExecArray | null {
  re.lastIndex = pos;
  return re.exec(src);
}

function skipQuotedStrict(src: string, start: number, quote: number): number {
  for (let i = start + 1; i < src.length; i += 1) {
    const qc = src.charCodeAt(i);
    if (qc === quote) return i + 1;
    if (qc === 92) i += src.charCodeAt(i + 1) === 13 && src.charCodeAt(i + 2) === 10 ? 2 : 1;
    else if (qc === 10 || qc === 13) return -1;
  }
  return -1;
}

function skipRegexLiteral(src: string, start: number): number | null {
  let inClass = false;
  for (let j = start + 1; j < src.length; j += 1) {
    const c = src.charCodeAt(j);
    if (c === 92) j += 1;
    else if (c === 10 || c === 13) return null;
    else if (inClass) inClass = c !== 93;
    else if (c === 91) inClass = true;
    else if (c === 47) {
      for (j += 1; j < src.length && isIdentPart(src.charCodeAt(j)); j += 1) {}
      return j;
    }
  }
  return null;
}

export function scanJs(
  src: string,
  start: number,
  opts: {
    isTsx?: boolean;
    onPrologue?: (word: string, start: number, line: number, pos: number) => number | undefined;
    onChar?: (i: number, ch: string) => 'stop' | number | undefined;
    onCallHit?: (i: number, ch: string, wasDot: boolean) => 'stop' | number | undefined;
  },
): number {
  const len = src.length;
  const { isTsx, onPrologue, onChar, onCallHit } = opts;
  let i = start;
  let l = 1;
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  const tplBraces: number[] = [];
  const parenCond: boolean[] = [];
  let canRegex = true;
  let prevWasDot = false;
  let lastWord = '';

  const scanTpl = (pos: number): boolean => {
    for (let j = pos; j < len; ) {
      const c = src.charCodeAt(j);
      if (c === 92) {
        if (onPrologue && src.charCodeAt(j + 1) === 10) l += 1;
        j += 2;
      } else if (c === 10) {
        if (onPrologue) l += 1;
        j += 1;
      } else if (c === 96) {
        i = j + 1;
        canRegex = false;
        return true;
      } else if (c === 36 && src.charCodeAt(j + 1) === 123) {
        tplBraces.push(brace);
        brace += 1;
        i = j + 2;
        canRegex = true;
        return true;
      } else j += 1;
    }
    return false;
  };

  while (i < len) {
    const ch = src.charCodeAt(i);
    if (ch === 10 || ch === 32 || ch === 9 || ch === 13) {
      if (onPrologue && ch === 10) l += 1;
      i += 1;
      continue;
    }
    if (ch === 46) {
      const res = onCallHit?.(i, '.', prevWasDot);
      if (res === 'stop') return -1;
      if (res !== undefined) {
        i = res;
        prevWasDot = false;
        lastWord = '';
        canRegex = true;
        continue;
      }
      i += 1;
      prevWasDot = true;
      canRegex = false;
      lastWord = '';
      continue;
    }
    const wasDot = prevWasDot;
    const prevWord = lastWord;
    prevWasDot = false;
    lastWord = '';
    const d0 = brace === 0 && paren === 0 && bracket === 0;
    if (isTsx && onPrologue && d0 && '{([<`'.includes(src[i] ?? '')) {
      const res = onPrologue('', i, l, i);
      if (res === -2) return i;
      if (res === -1) return -1;
    }
    if (ch === 39 || ch === 34) {
      const end = skipQuotedStrict(src, i, ch);
      if (end < 0) return -1;
      if (onPrologue) l += countNewlines(src, i, end);
      i = end;
      canRegex = false;
    } else if (ch === 96) {
      if (!scanTpl(i + 1)) return -1;
    } else if (ch === 47) {
      const next = src.charCodeAt(i + 1);
      if (next === 47 || next === 42) return -1;
      const prev = src.charCodeAt(i - 1);
      if (canRegex && (!isTsx || (prev !== 60 && prev !== 62 && next !== 62))) {
        const nextPos = skipRegexLiteral(src, i);
        if (nextPos === null) return -1;
        i = nextPos;
        canRegex = false;
      } else {
        i += 1;
        canRegex = true;
      }
    } else if (ch === 40 || ch === 123 || ch === 91) {
      if (ch === 40) {
        parenCond.push(!wasDot && COND_PARENS_KEYWORDS.has(prevWord));
        paren += 1;
      } else if (ch === 123) brace += 1;
      else bracket += 1;
      i += 1;
      canRegex = true;
    } else if (ch === 41 || ch === 125 || ch === 93) {
      if (onChar && d0 && onChar(i, src[i] ?? '') === 'stop') return i;
      if (ch === 41) {
        if (--paren < 0) return -1;
        canRegex = parenCond.pop() ?? false;
      } else if (ch === 125) {
        if (--brace < 0) return -1;
        if (tplBraces.at(-1) === brace) {
          tplBraces.pop();
          if (!scanTpl(i + 1)) return -1;
          continue;
        }
        canRegex = true;
      } else {
        if (--bracket < 0) return -1;
        canRegex = false;
      }
      i += 1;
    } else if (isIdentStart(ch)) {
      const hit = onCallHit?.(i, src[i] ?? '', wasDot);
      if (hit === 'stop') return -1;
      if (hit !== undefined) {
        i = hit;
        canRegex = true;
        continue;
      }
      const ws = i;
      const wl = l;
      for (i += 1; i < len && isIdentPart(src.charCodeAt(i)); i += 1) {}
      const word = src.slice(ws, i);
      if (onPrologue && d0 && !wasDot) {
        const res = onPrologue(word, ws, wl, i);
        if (res === -2) return i;
        if (res === -1) return -1;
        if (res !== undefined) {
          l += countNewlines(src, i, res);
          i = res;
          canRegex = true;
          continue;
        }
      }
      canRegex = REGEX_PREFIX_KEYWORDS.has(word);
      lastWord = wasDot ? '' : word;
    } else if (ch >= 48 && ch <= 57) {
      while (++i < len && (isIdentPart(src.charCodeAt(i)) || src.charCodeAt(i) === 46)) {}
      canRegex = false;
    } else if (ch === 43 || ch === 45) {
      canRegex = src.charCodeAt(i + 1) !== ch;
      i += canRegex ? 1 : 2;
    } else {
      if (onChar && d0) {
        const res = onChar(i, src[i] ?? '');
        if (res === 'stop') return i;
        if (res !== undefined) {
          i = res;
          canRegex = true;
          continue;
        }
      }
      i += 1;
      canRegex = true;
    }
  }
  return brace !== 0 || paren !== 0 || bracket !== 0 || tplBraces.length > 0 ? -1 : len;
}

function scanStaticImports(src: string, isTsx: boolean): ModuleImport[] | null {
  const imports: ModuleImport[] = [];
  let tailChecked = false;
  const emit = (specifier: string, line: number, isTypeOnly: boolean, end: number) => {
    imports.push({ specifier, line, isTypeOnly, isDynamic: false });
    return end;
  };
  const tryTopStmt = (word: string, start: number, sLine: number, pos: number) => {
    if (word === 'import') {
      const s = matchSticky(ST_SIDE_IMPORT, src, start);
      if (s?.[2] !== undefined) return emit(s[2], sLine, false, ST_SIDE_IMPORT.lastIndex);
      const m = matchSticky(ST_IMPORT, src, start);
      if (m?.[5] !== undefined) {
        const named = m[3] ?? m[2] ?? '';
        if (named.includes('{') || named.includes("'") || named.includes('"')) return -1;
        const typeOnly = m[1] === 'type' || (m[3] !== undefined && areAllNamedSpecsTypeOnly(m[3]));
        return emit(m[5], sLine, typeOnly, ST_IMPORT.lastIndex);
      }
      return matchSticky(ST_DOT, src, pos) ? undefined : -1;
    }
    if (word === 'export') {
      const ea = matchSticky(ST_EXPORT_ALL, src, start);
      if (ea?.[3] !== undefined)
        return emit(ea[3], sLine, ea[1] === 'type', ST_EXPORT_ALL.lastIndex);
      const en = matchSticky(ST_EXPORT_NAMED, src, start);
      if (en) {
        const body = en[2] ?? '';
        if (body.includes('{') || body.includes("'") || body.includes('"')) return -1;
        if (en[4] !== undefined) {
          const typeOnly = en[1] === 'type' || areAllNamedSpecsTypeOnly(body);
          return emit(en[4], sLine, typeOnly, ST_EXPORT_NAMED.lastIndex);
        }
        return matchSticky(ST_FROM, src, ST_EXPORT_NAMED.lastIndex)
          ? -1
          : ST_EXPORT_NAMED.lastIndex;
      }
      return matchSticky(ST_EXP_HEAD, src, pos) ? -1 : undefined;
    }
    if (!matchSticky(ST_DECLARE_MOD, src, pos)) return undefined;
    const bodyEnd = skipBalancedBraces(src, ST_DECLARE_MOD.lastIndex);
    if (bodyEnd > src.length || src.charCodeAt(bodyEnd - 1) !== 125) return -1;
    if (/\b(?:import|export)\b/.test(src.slice(ST_DECLARE_MOD.lastIndex, bodyEnd - 1))) return -1;
    return bodyEnd;
  };
  const end = scanJs(src, 0, {
    isTsx,
    onPrologue(word, wordStart, wordLine, pos) {
      if (word === 'import' || word === 'export' || word === 'declare') {
        const res = tryTopStmt(word, wordStart, wordLine, pos);
        if (res !== undefined) return res;
      }
      if (tailChecked) return undefined;
      tailChecked = true;
      TAIL_IMPORT_RE.lastIndex = pos;
      if (!TAIL_IMPORT_RE.test(src)) return -2;
      return isTsx ? -1 : undefined;
    },
  });
  return end < 0 ? null : imports;
}

export function createContractContext(
  root: string,
  activeRules: ReadonlySet<string> | null,
): ContractContext {
  const problems: string[] = [];
  const fileSources = new Map<string, string>();
  const strippedSources = new Map<string, string>();
  const modules = new Map<string, ParsedModule>();
  const fileImports = new Map<string, ModuleImport[]>();

  const hasRule = (rule: string): boolean => !activeRules || activeRules.has(rule);
  const hasAnyRule = (rules: readonly string[]): boolean =>
    !activeRules || rules.some((rule) => activeRules.has(rule));

  const report = (rule: string, message: string): void => {
    if (activeRules && !activeRules.has(rule)) return;
    problems.push(`[${rule}] ${message}`);
  };

  const rel = (file: string): string => relative(root, file);

  const read = (file: string): string => {
    const cached = fileSources.get(file);
    if (cached !== undefined) return cached;
    const text = readFileSync(file, 'utf8');
    fileSources.set(file, text);
    return text;
  };

  const readStripped = (file: string): string => {
    const cached = strippedSources.get(file);
    if (cached !== undefined) return cached;
    const stripped = stripCommentsFast(read(file));
    strippedSources.set(file, stripped);
    return stripped;
  };

  const parseFile = (file: string) =>
    parse(read(file), {
      sourceFilename: file,
      sourceType: 'module',
      plugins: file.endsWith('.tsx') ? ['typescript', 'jsx'] : ['typescript'],
    });

  const readModule = (file: string): ParsedModule => {
    const cached = modules.get(file);
    if (cached) return cached;
    const ast = parseFile(file);
    let parsed: ParsedModule | undefined;
    traverse(ast, {
      Program(path) {
        parsed = { ast, program: path };
        modules.set(file, parsed);
        path.stop();
      },
    });
    if (!parsed) throw new Error(`Failed to traverse program: ${file}`);
    return parsed;
  };

  const extractModuleImportsAst = (file: string): ModuleImport[] => {
    const imports: ModuleImport[] = [];
    const push = (
      specifier: string | undefined,
      loc: { start: { line: number } } | null | undefined,
      isTypeOnly: boolean,
      isDynamic = false,
    ) => {
      if (specifier !== undefined) {
        imports.push({ specifier, line: loc?.start.line ?? 0, isTypeOnly, isDynamic });
      }
    };
    const needRequireScope = /\brequire\b/.test(readStripped(file));
    const ast = needRequireScope ? readModule(file).ast : parseFile(file);
    const hasType = (
      kind: string | null | undefined,
      specs: { type: string; importKind?: string | null; exportKind?: string | null }[],
      targetType: 'ImportSpecifier' | 'ExportSpecifier',
    ): boolean =>
      kind === 'type' ||
      (specs.length > 0 &&
        specs.every((s) => s.type === targetType && (s.importKind ?? s.exportKind) === 'type'));
    traverse(ast, {
      noScope: !needRequireScope,
      ImportDeclaration({ node: { importKind, specifiers, source, loc } }) {
        push(source.value, loc, hasType(importKind, specifiers, 'ImportSpecifier'));
      },
      ExportNamedDeclaration({ node: { exportKind, specifiers, source, loc } }) {
        if (source) push(source.value, loc, hasType(exportKind, specifiers, 'ExportSpecifier'));
      },
      ExportAllDeclaration({ node: { exportKind, source, loc } }) {
        push(source.value, loc, exportKind === 'type');
      },
      TSImportEqualsDeclaration({ node: { importKind, moduleReference, loc } }) {
        if (moduleReference.type === 'TSExternalModuleReference')
          push(moduleReference.expression.value, loc, importKind === 'type');
      },
      ImportExpression({ node: { source, loc } }) {
        push(stringLiteral(source), loc, false, true);
      },
      TSImportType({ node: { source, loc } }) {
        push(stringLiteral(source), loc, true);
      },
      'CallExpression|OptionalCallExpression'(path) {
        if (!needRequireScope || !isUnboundGlobalOrMember(path.get('callee'), 'require')) return;
        push(stringLiteral(path.node.arguments[0]), path.node.loc, false, true);
      },
    });
    return imports;
  };

  const extractModuleImports = (file: string): ModuleImport[] => {
    const stripped = readStripped(file);
    if (!IMPORT_FALLBACK_RE.test(stripped)) {
      const fast = scanStaticImports(stripped, file.endsWith('.tsx'));
      if (fast !== null) return fast;
    }
    return extractModuleImportsAst(file);
  };

  const getModuleImports = (file: string): ModuleImport[] => {
    const cached = fileImports.get(file);
    if (cached) return cached;
    const computed = extractModuleImports(file);
    fileImports.set(file, computed);
    return computed;
  };

  const checkForbiddenImports = (
    files: readonly string[],
    forbiddenPackages: readonly string[],
    onViolation: (file: string, imp: ModuleImport) => void,
  ): void => {
    for (const file of files) {
      for (const imp of getModuleImports(file)) {
        if (forbiddenPackages.some((pkg) => matchesPackage(imp.specifier, pkg))) {
          onViolation(file, imp);
        }
      }
    }
  };

  const checkEnvAccess = (
    files: readonly string[],
    excludeRelPath: string | null,
    onViolation: (displayPath: string, line: number, source: string) => void,
  ): void => {
    for (const file of files) {
      const displayPath = rel(file);
      if (excludeRelPath && displayPath === excludeRelPath) continue;
      const stripped = readStripped(file);
      if (
        !/\benv\b/.test(stripped) ||
        !/\b(?:process|Bun)\b|['"`](?:node:)?(?:process|bun)['"`]/.test(stripped)
      ) {
        continue;
      }
      readModule(file).program.traverse({
        'MemberExpression|OptionalMemberExpression'(path) {
          if (!isMember(path.node, 'env') || isInTypePosition(path)) return;
          const source = resolveEnvRootSource(path.get('object'));
          if (source) onViolation(displayPath, path.node.loc?.start.line ?? 0, source);
        },
        'VariableDeclarator|AssignmentExpression'(path) {
          const pattern = path.isVariableDeclarator() ? path.node.id : path.node.left;
          const rhsPath = path.isVariableDeclarator() ? path.get('init') : path.get('right');
          if (pattern.type !== 'ObjectPattern' || !rhsPath.hasNode()) return;
          const source = resolveEnvRootSource(rhsPath);
          if (!source) return;
          for (const prop of pattern.properties) {
            if (isEnvObjectProperty(prop)) {
              onViolation(displayPath, prop.loc?.start.line ?? 0, source);
            }
          }
        },
        ImportSpecifier(path) {
          const binding = path.scope.getBinding(path.node.local.name);
          const imp = importedBinding(binding);
          const source = imp?.name === 'env' ? envSourceOfModule(imp.source) : null;
          if (!source || !binding) return;
          for (const refPath of binding.referencePaths) {
            if (isInTypePosition(refPath)) continue;
            const parent = refPath.parentPath;
            if (
              parent?.isExportSpecifier() &&
              (parent.node.exportKind === 'type' ||
                (parent.parent.type === 'ExportNamedDeclaration' &&
                  parent.parent.exportKind === 'type'))
            ) {
              continue;
            }
            onViolation(displayPath, refPath.node.loc?.start.line ?? 0, source);
          }
        },
        ExportNamedDeclaration(path) {
          const { exportKind, specifiers, source } = path.node;
          if (!source || exportKind === 'type') return;
          const envSource = envSourceOfModule(source.value);
          if (!envSource) return;
          for (const spec of specifiers) {
            if (
              spec.type === 'ExportSpecifier' &&
              spec.exportKind !== 'type' &&
              nameOf(spec.local) === 'env'
            ) {
              onViolation(displayPath, spec.loc?.start.line ?? 0, envSource);
            }
          }
        },
      });
    }
  };

  const resolveSourceTarget = (base: string): string | undefined => {
    const extension = extname(base);
    const candidates =
      extension === '.js'
        ? [`${base.slice(0, -3)}.ts`, `${base.slice(0, -3)}.tsx`]
        : extension === '.jsx'
          ? [`${base.slice(0, -4)}.tsx`, `${base.slice(0, -4)}.ts`]
          : extension === '.ts' || extension === '.tsx'
            ? [base]
            : [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')];
    return candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
  };

  const resolveModule = (file: string, specifier: string): string | undefined => {
    const workspace = /^@agentport\/([^/]+)(?:\/(.+))?$/.exec(specifier);
    if (workspace?.[1]) {
      return resolveSourceTarget(
        join(root, 'packages', workspace[1], 'src', workspace[2] ?? 'index'),
      );
    }
    if (specifier.startsWith('@/') && rel(file).startsWith('packages/web/src/')) {
      return resolveSourceTarget(join(root, 'packages/web/src', specifier.slice(2)));
    }
    if (!specifier.startsWith('./') && !specifier.startsWith('../')) return undefined;
    return resolveSourceTarget(join(dirname(file), specifier));
  };

  const packagesDir = join(root, 'packages');
  const pkgSrc = (sub: string, ext = /\.(ts|tsx)$/): string[] =>
    walkDir(join(packagesDir, sub), ext);
  const allSrcFiles = existsSync(packagesDir)
    ? readdirSync(packagesDir)
        .sort()
        .flatMap((name) => pkgSrc(join(name, 'src')))
    : [];

  return {
    root,
    problems,
    hasRule,
    hasAnyRule,
    report,
    walk: walkDir,
    rel,
    read,
    readStripped,
    readModule,
    getModuleImports,
    extractModuleImports,
    lineAt,
    stripComments: stripCommentsFast,
    stripCssComments,
    scanTemplateLiteral,
    skipBalancedBraces,
    skipBalancedParens,
    skipQuoted,
    importedBinding,
    unwrapExpression,
    unwrapNodePath,
    stringLiteral,
    isMember,
    isUnboundGlobalOrMember,
    matchesPackage,
    checkForbiddenImports,
    checkEnvAccess,
    resolveModule,
    findCycles,
    packagesDir,
    webFiles: pkgSrc('web/src'),
    apiFiles: pkgSrc('api/src'),
    workerFiles: pkgSrc('worker/src'),
    coreFiles: pkgSrc('core/src', /\.ts$/),
    sharedFiles: pkgSrc('shared/src', /\.ts$/),
    contractFiles: pkgSrc('contract/src', /\.ts$/),
    dbFiles: pkgSrc('db/src', /\.ts$/),
    dbSchemaFiles: pkgSrc('db/src/schema', /\.ts$/),
    sandboxFiles: pkgSrc('sandbox/src'),
    allSrcFiles,
  };
}
