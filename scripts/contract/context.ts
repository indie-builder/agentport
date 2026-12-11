import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative } from 'node:path';

import { parse, type ParseResult } from '@babel/parser';
import traverse, { type Binding, type NodePath, type TraverseOptions, type Visitor } from '@babel/traverse';
import {
  type Comment,
  type Node as OxcNode,
  type ParseResult as OxcParseResult,
  parseSync,
  Visitor as OxcVisitor,
} from 'oxc-parser';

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

export type ModuleImport = { specifier: string; line: number; isTypeOnly: boolean; isDynamic: boolean };
export type RuleModule = { rules: readonly string[]; run: (ctx: ContractContext) => void };

type SplitKey<S extends string> = S extends `${infer L}|${infer R}` ? L | SplitKey<R> : S;
type VisitNode<N extends AstNode> =
  ((path: NodePath<N>) => void) | { enter?: (path: NodePath<N>) => void; exit?: (path: NodePath<N>) => void };
type AstVisitorOpt<K extends string> = K extends keyof TraverseOptions
  ? TraverseOptions[K]
  : K extends `${string}|${string}`
    ? VisitNode<Extract<AstNode, { type: SplitKey<K> }>>
    : K extends keyof Visitor
      ? Visitor[K]
      : never;

const OXC_WRAPPERS = new Set([
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSNonNullExpression',
  'ParenthesizedExpression',
  'ChainExpression',
]);

function unwrapOxc(node: OxcNode | null | undefined): OxcNode | null | undefined {
  let cur = node;
  while (cur && OXC_WRAPPERS.has(cur.type) && 'expression' in cur) cur = cur.expression as OxcNode;
  return cur;
}

function oxcStringLiteral(node: OxcNode | null | undefined): string | undefined {
  const u = unwrapOxc(node);
  if (u?.type === 'Literal' && typeof u.value === 'string') return u.value;
  if (u?.type === 'TemplateLiteral' && u.expressions.length === 0) return u.quasis[0]?.value.cooked ?? undefined;
  return undefined;
}

function isOxcRequireCallee(node: OxcNode): boolean {
  const u = unwrapOxc(node);
  if (!u) return false;
  if (u.type === 'Identifier') return u.name === 'require';
  if (u.type !== 'MemberExpression') return false;
  const prop = !u.computed
    ? u.property.type === 'Identifier'
      ? u.property.name
      : undefined
    : oxcStringLiteral(u.property);
  if (prop !== 'require') return false;
  const obj = unwrapOxc(u.object);
  return obj?.type === 'Identifier' && obj.name === 'globalThis';
}

function buildLineStarts(src: string): number[] {
  const starts = [0];
  for (let i = 0; i < src.length; i += 1) {
    const c = src.charCodeAt(i);
    if (c === 13) {
      if (src.charCodeAt(i + 1) === 10) i += 1;
      starts.push(i + 1);
    } else if (c === 10 || c === 0x2028 || c === 0x2029) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function lineAtOffset(starts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if ((starts[mid] ?? 0) <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return hi + 1;
}

function stripCommentsFromOxc(src: string, comments: readonly Comment[]): string {
  if (!comments.length) return src;
  let out = '';
  let copyStart = 0;
  for (const c of comments) {
    if (c.start > copyStart) out += src.slice(copyStart, c.start);
    const span = c.end - c.start;
    if (c.type === 'Block') {
      const slice = src.slice(c.start, c.end);
      out += slice.includes('\n') ? slice.replace(/[^\n]/g, ' ') : ' '.repeat(span);
    } else {
      out += ' '.repeat(span);
    }
    copyStart = c.end;
  }
  return copyStart < src.length ? out + src.slice(copyStart) : out;
}

const isTypeOnlyImportExport = (
  kind: string | null | undefined,
  specs: readonly { type: string; importKind?: string | null; exportKind?: string | null }[],
  specType: string,
) =>
  kind === 'type' ||
  (specs.length > 0 && specs.every((s) => s.type === specType && (s.importKind ?? s.exportKind) === 'type'));

export const matchesPackage = (spec: string, pkg: string): boolean => spec === pkg || spec.startsWith(`${pkg}/`);
const lineAt = (src: string, index: number): number => src.slice(0, index).split('\n').length;
const stripCssComments = (src: string): string =>
  src.replace(/("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\/\*[\s\S]*?\*\//g, (m, q) => q ?? m.replace(/[^\n]/g, ' '));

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

const envSourceOfModule = (spec: string): 'process' | 'Bun' | null =>
  spec === 'node:process' || spec === 'process' ? 'process' : spec === 'bun' ? 'Bun' : null;

function resolveEnvRootSource(path: NodePath<AstNode | null>, seen = new Set<Binding>()): 'process' | 'Bun' | null {
  const u = unwrapNodePath(path);
  if (!u.node) return null;
  if (u.isIdentifier()) {
    const name = u.node.name;
    const binding = u.scope.getBinding(name);
    if (!binding) return name === 'process' ? 'process' : name === 'Bun' ? 'Bun' : null;
    const p = binding.path;
    if (
      (p.isImportDefaultSpecifier() || p.isImportNamespaceSpecifier()) &&
      p.parent.type === 'ImportDeclaration' &&
      p.parent.importKind !== 'type'
    ) {
      return envSourceOfModule(p.parent.source.value);
    }
    const imp = importedBinding(binding);
    if (imp?.name === 'default') return envSourceOfModule(imp.source);
    if (
      binding.constant &&
      p.isVariableDeclarator() &&
      p.get('id').isIdentifier() &&
      p.node.init &&
      !seen.has(binding)
    ) {
      seen.add(binding);
      return resolveEnvRootSource(p.get('init'), seen);
    }
    return null;
  }
  if (u.isMemberExpression() || u.isOptionalMemberExpression()) {
    if (isMember(u.node, 'default')) return resolveEnvRootSource(u.get('object'), seen);
    const target = isMember(u.node, 'process') ? 'process' : isMember(u.node, 'Bun') ? 'Bun' : null;
    if (!target) return null;
    const obj = unwrapNodePath(u.get('object'));
    return obj.isIdentifier() && obj.node.name === 'globalThis' && !obj.scope.getBinding('globalThis') ? target : null;
  }
  if (u.isAwaitExpression()) return resolveEnvRootSource(u.get('argument'), seen);
  if (u.isImportExpression()) {
    const spec = stringLiteral(u.node.source);
    return spec ? envSourceOfModule(spec) : null;
  }
  if ((u.isCallExpression() || u.isOptionalCallExpression()) && isUnboundGlobalOrMember(u.get('callee'), 'require')) {
    const spec = stringLiteral(u.node.arguments[0]);
    return spec ? envSourceOfModule(spec) : null;
  }
  return null;
}

export function createContractContext(root: string, activeRules: ReadonlySet<string> | null) {
  const problems: string[] = [];
  const sources = new Map<string, string>();
  const strippedSources = new Map<string, string>();
  const oxcResults = new Map<string, OxcParseResult>();
  const asts = new Map<string, ParseResult>();
  const modules = new Map<string, ParsedModule>();
  const fileImports = new Map<string, ModuleImport[]>();

  const hasRule = (rule: string): boolean => !activeRules || activeRules.has(rule);
  const hasAnyRule = (rules: readonly string[]): boolean => !activeRules || rules.some((r) => activeRules.has(r));
  const report = (rule: string, message: string): void => {
    if (!activeRules || activeRules.has(rule)) problems.push(`[${rule}] ${message}`);
  };
  const rel = (file: string): string => relative(root, file);
  const cached = <V>(map: Map<string, V>, key: string, compute: () => V): V => {
    const hit = map.get(key);
    if (hit !== undefined) return hit;
    const val = compute();
    map.set(key, val);
    return val;
  };
  const read = (file: string): string => cached(sources, file, () => readFileSync(file, 'utf8'));
  const parseOxc = (file: string): OxcParseResult =>
    cached(oxcResults, file, () =>
      parseSync(file, read(file), { sourceType: 'module', lang: file.endsWith('.tsx') ? 'tsx' : 'ts' }),
    );
  const parseFile = (file: string): ParseResult =>
    cached(asts, file, () =>
      parse(read(file), {
        sourceFilename: file,
        sourceType: 'module',
        plugins: file.endsWith('.tsx') ? ['typescript', 'jsx'] : ['typescript'],
      }),
    );
  const traverseAst = <T extends object>(file: string, visitor: { [K in keyof T]: AstVisitorOpt<K & string> }): void =>
    traverse(parseFile(file), { noScope: true, ...(visitor as TraverseOptions & Visitor) });
  const readStripped = (file: string): string =>
    cached(strippedSources, file, () => {
      const src = read(file);
      return src.includes('//') || src.includes('/*') ? stripCommentsFromOxc(src, parseOxc(file).comments) : src;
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
  const extractImportsOxc = (file: string, stripped: string): ModuleImport[] | null => {
    if (!stripped.includes('import') && !stripped.includes('export') && !stripped.includes('require')) return [];
    const oxc = parseOxc(file);
    if (oxc.errors.length) return null;
    const src = read(file);
    let starts: number[] | undefined;
    const lineOf = (offset: number) => lineAtOffset((starts ??= buildLineStarts(src)), offset);
    const imports: ModuleImport[] = [];
    const push = (spec: string | undefined, offset: number, isTypeOnly: boolean, isDynamic = false) => {
      if (spec !== undefined) imports.push({ specifier: spec, line: lineOf(offset), isTypeOnly, isDynamic });
    };
    const needAst =
      /\bimport\s*\(/.test(stripped) ||
      /\brequire\b/.test(stripped) ||
      /\{\s*\}\s*from\b/.test(stripped) ||
      /\b(?:module|namespace)\b/.test(stripped);
    if (!needAst) {
      const sis = oxc.module.staticImports;
      const ses = oxc.module.staticExports.filter(
        (se) => se.entries[0]?.moduleRequest != null && src.startsWith('export', se.start),
      );
      let i = 0;
      let j = 0;
      while (i < sis.length || j < ses.length) {
        const si = sis[i];
        const se = ses[j];
        if (si && (!se || si.start <= se.start)) {
          i += 1;
          const isTypeOnly = si.entries.length
            ? si.entries.every((e) => e.isType)
            : /^import\s+type\b/.test(stripped.slice(si.start, si.moduleRequest.start));
          push(si.moduleRequest.value, si.start, isTypeOnly);
        } else if (se) {
          j += 1;
          const req = se.entries[0]?.moduleRequest;
          if (req)
            push(
              req.value,
              se.start,
              se.entries.every((e) => e.isType),
            );
        }
      }
      return imports;
    }
    const hasRequireKw = /\brequire\b/.test(stripped);
    let hasRequireCall = false;
    new OxcVisitor({
      ImportDeclaration(n) {
        push(n.source.value, n.start, isTypeOnlyImportExport(n.importKind, n.specifiers, 'ImportSpecifier'));
      },
      ExportNamedDeclaration(n) {
        if (n.source)
          push(n.source.value, n.start, isTypeOnlyImportExport(n.exportKind, n.specifiers, 'ExportSpecifier'));
      },
      ExportAllDeclaration(n) {
        push(n.source.value, n.start, n.exportKind === 'type');
      },
      TSImportEqualsDeclaration(n) {
        if (n.moduleReference.type === 'TSExternalModuleReference')
          push(n.moduleReference.expression.value, n.start, n.importKind === 'type');
      },
      ImportExpression(n) {
        push(oxcStringLiteral(n.source), n.start, false, true);
      },
      TSImportType(n) {
        push(oxcStringLiteral(n.source), n.start, true);
      },
      ...(hasRequireKw
        ? {
            CallExpression(n) {
              if (isOxcRequireCallee(n.callee)) hasRequireCall = true;
            },
          }
        : {}),
    }).visit(oxc.program);
    return hasRequireCall ? null : imports;
  };
  const extractImportsBabel = (file: string, stripped: string): ModuleImport[] => {
    const imports: ModuleImport[] = [];
    type Loc = { start: { line: number } } | null | undefined;
    const push = (spec: string | undefined, loc: Loc, isTypeOnly: boolean, isDynamic = false) => {
      if (spec !== undefined) imports.push({ specifier: spec, line: loc?.start.line ?? 0, isTypeOnly, isDynamic });
    };
    const needRequireScope = /\brequire\b/.test(stripped);
    const ast = needRequireScope ? readModule(file).ast : parseFile(file);
    traverse(ast, {
      noScope: !needRequireScope,
      ImportDeclaration: ({ node: n }) =>
        push(n.source.value, n.loc, isTypeOnlyImportExport(n.importKind, n.specifiers, 'ImportSpecifier')),
      ExportNamedDeclaration({ node: { exportKind, specifiers, source, loc } }) {
        if (source) push(source.value, loc, isTypeOnlyImportExport(exportKind, specifiers, 'ExportSpecifier'));
      },
      ExportAllDeclaration: ({ node: n }) => push(n.source.value, n.loc, n.exportKind === 'type'),
      TSImportEqualsDeclaration({ node: { importKind, moduleReference, loc } }) {
        if (moduleReference.type === 'TSExternalModuleReference')
          push(moduleReference.expression.value, loc, importKind === 'type');
      },
      ImportExpression: ({ node: n }) => push(stringLiteral(n.source), n.loc, false, true),
      TSImportType: ({ node: n }) => push(stringLiteral(n.source), n.loc, true),
      'CallExpression|OptionalCallExpression'(path) {
        if (needRequireScope && isUnboundGlobalOrMember(path.get('callee'), 'require')) {
          push(stringLiteral(path.node.arguments[0]), path.node.loc, false, true);
        }
      },
    });
    return imports;
  };
  const getModuleImports = (file: string): ModuleImport[] =>
    cached(fileImports, file, () => {
      const stripped = readStripped(file);
      return extractImportsOxc(file, stripped) ?? extractImportsBabel(file, stripped);
    });
  const checkForbiddenImports = (
    files: readonly string[],
    forbidden: readonly string[],
    onViolation: (file: string, imp: ModuleImport) => void,
  ): void => {
    for (const file of files)
      for (const imp of getModuleImports(file))
        if (forbidden.some((pkg) => matchesPackage(imp.specifier, pkg))) onViolation(file, imp);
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
      if (!/\benv\b/.test(stripped) || !/\b(?:process|Bun)\b|['"`](?:node:)?(?:process|bun)['"`]/.test(stripped))
        continue;
      readModule(file).program.traverse({
        'MemberExpression|OptionalMemberExpression'(path) {
          if (!isMember(path.node, 'env') || isInTypePosition(path)) return;
          const src = resolveEnvRootSource(path.get('object'));
          if (src) onViolation(displayPath, path.node.loc?.start.line ?? 0, src);
        },
        'VariableDeclarator|AssignmentExpression'(path) {
          const pattern = path.isVariableDeclarator() ? path.node.id : path.node.left;
          const rhs = path.isVariableDeclarator() ? path.get('init') : path.get('right');
          if (pattern.type !== 'ObjectPattern' || !rhs.hasNode()) return;
          const src = resolveEnvRootSource(rhs);
          if (!src) return;
          for (const p of pattern.properties) {
            if (
              p.type === 'ObjectProperty' &&
              ((!p.computed && p.key.type === 'Identifier' && p.key.name === 'env') || stringLiteral(p.key) === 'env')
            ) {
              onViolation(displayPath, p.loc?.start.line ?? 0, src);
            }
          }
        },
        ImportSpecifier(path) {
          const binding = path.scope.getBinding(path.node.local.name);
          const imp = importedBinding(binding);
          const src = imp?.name === 'env' ? envSourceOfModule(imp.source) : null;
          if (!src || !binding) return;
          for (const ref of binding.referencePaths) {
            if (isInTypePosition(ref)) continue;
            const par = ref.parentPath;
            if (
              par?.isExportSpecifier() &&
              (par.node.exportKind === 'type' ||
                (par.parent.type === 'ExportNamedDeclaration' && par.parent.exportKind === 'type'))
            )
              continue;
            onViolation(displayPath, ref.node.loc?.start.line ?? 0, src);
          }
        },
        ExportNamedDeclaration(path) {
          const { exportKind, specifiers, source } = path.node;
          const src = source && exportKind !== 'type' ? envSourceOfModule(source.value) : null;
          if (!src) return;
          for (const s of specifiers) {
            if (s.type === 'ExportSpecifier' && s.exportKind !== 'type' && nameOf(s.local) === 'env')
              onViolation(displayPath, s.loc?.start.line ?? 0, src);
          }
        },
      });
    }
  };
  const resolveSourceTarget = (base: string): string | undefined => {
    const ext = extname(base);
    const cands =
      ext === '.js'
        ? [`${base.slice(0, -3)}.ts`, `${base.slice(0, -3)}.tsx`]
        : ext === '.jsx'
          ? [`${base.slice(0, -4)}.tsx`, `${base.slice(0, -4)}.ts`]
          : ext === '.ts' || ext === '.tsx'
            ? [base]
            : [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')];
    return cands.find((c) => existsSync(c) && statSync(c).isFile());
  };
  const resolveModule = (file: string, spec: string): string | undefined => {
    const ws = /^@agentport\/([^/]+)(?:\/(.+))?$/.exec(spec);
    if (ws?.[1]) return resolveSourceTarget(join(root, 'packages', ws[1], 'src', ws[2] ?? 'index'));
    if (spec.startsWith('@/') && rel(file).startsWith('packages/web/src/')) {
      return resolveSourceTarget(join(root, 'packages/web/src', spec.slice(2)));
    }
    return spec.startsWith('./') || spec.startsWith('../') ? resolveSourceTarget(join(dirname(file), spec)) : undefined;
  };

  const packagesDir = join(root, 'packages');
  const pkgSrc = (sub: string, ext = /\.(ts|tsx)$/) => walkDir(join(packagesDir, sub), ext);
  const allSrcFiles = existsSync(packagesDir)
    ? readdirSync(packagesDir)
        .sort()
        .flatMap((n) => pkgSrc(join(n, 'src')))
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
    traverseAst,
    getModuleImports,
    lineAt,
    stripCssComments,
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
    allSrcFiles,
    webFiles: pkgSrc('web/src'),
    apiFiles: pkgSrc('api/src'),
    workerFiles: pkgSrc('worker/src'),
    coreFiles: pkgSrc('core/src', /\.ts$/),
    sharedFiles: pkgSrc('shared/src', /\.ts$/),
    contractFiles: pkgSrc('contract/src', /\.ts$/),
    dbFiles: pkgSrc('db/src', /\.ts$/),
    dbSchemaFiles: pkgSrc('db/src/schema', /\.ts$/),
    sandboxFiles: pkgSrc('sandbox/src'),
    sdkFiles: pkgSrc('sdk/src', /\.ts$/),
    cliFiles: pkgSrc('cli/src', /\.ts$/),
  };
}

export type ContractContext = ReturnType<typeof createContractContext>;
