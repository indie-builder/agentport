import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative } from 'node:path';
import { type ParseResult, parse } from '@babel/parser';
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

export type ModuleImport = {
  specifier: string;
  line: number;
  isTypeOnly: boolean;
  isDynamic: boolean;
};
export type RuleModule = { rules: readonly string[]; run: (ctx: ContractContext) => void };

export const matchesPackage = (spec: string, pkg: string): boolean =>
  spec === pkg || spec.startsWith(`${pkg}/`);
const lineAt = (src: string, index: number): number => src.slice(0, index).split('\n').length;
const stripCssComments = (src: string): string =>
  src.replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\/\*[\s\S]*?\*\//g,
    (m, q) => q ?? m.replace(/[^\n]/g, ' '),
  );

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

function resolveEnvRootSource(
  path: NodePath<AstNode | null>,
  seen = new Set<Binding>(),
): 'process' | 'Bun' | null {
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
    return obj.isIdentifier() &&
      obj.node.name === 'globalThis' &&
      !obj.scope.getBinding('globalThis')
      ? target
      : null;
  }
  if (u.isAwaitExpression()) return resolveEnvRootSource(u.get('argument'), seen);
  if (u.isImportExpression()) {
    const spec = stringLiteral(u.node.source);
    return spec ? envSourceOfModule(spec) : null;
  }
  if (
    (u.isCallExpression() || u.isOptionalCallExpression()) &&
    isUnboundGlobalOrMember(u.get('callee'), 'require')
  ) {
    const spec = stringLiteral(u.node.arguments[0]);
    return spec ? envSourceOfModule(spec) : null;
  }
  return null;
}

export function createContractContext(root: string, activeRules: ReadonlySet<string> | null) {
  const problems: string[] = [];
  const sources = new Map<string, string>();
  const strippedSources = new Map<string, string>();
  const asts = new Map<string, ParseResult>();
  const modules = new Map<string, ParsedModule>();
  const fileImports = new Map<string, ModuleImport[]>();

  const hasRule = (rule: string): boolean => !activeRules || activeRules.has(rule);
  const hasAnyRule = (rules: readonly string[]): boolean =>
    !activeRules || rules.some((r) => activeRules.has(r));
  const report = (rule: string, message: string): void => {
    if (!activeRules || activeRules.has(rule)) problems.push(`[${rule}] ${message}`);
  };
  const rel = (file: string): string => relative(root, file);

  const read = (file: string): string => {
    let text = sources.get(file);
    if (text === undefined) {
      text = readFileSync(file, 'utf8');
      sources.set(file, text);
    }
    return text;
  };

  const parseFile = (file: string): ParseResult => {
    let ast = asts.get(file);
    if (!ast) {
      ast = parse(read(file), {
        sourceFilename: file,
        sourceType: 'module',
        plugins: file.endsWith('.tsx') ? ['typescript', 'jsx'] : ['typescript'],
      });
      asts.set(file, ast);
    }
    return ast;
  };

  const readStripped = (file: string): string => {
    let stripped = strippedSources.get(file);
    if (stripped !== undefined) return stripped;
    const src = read(file);
    if (!src.includes('//') && !src.includes('/*')) {
      strippedSources.set(file, src);
      return src;
    }
    const comments = parseFile(file).comments ?? [];
    if (comments.length === 0) {
      strippedSources.set(file, src);
      return src;
    }
    let out = '';
    let pos = 0;
    for (const c of comments) {
      const start = c.start ?? pos;
      const end = c.end ?? start;
      if (start > pos) out += src.slice(pos, start);
      out += src.slice(start, end).replace(/[^\n]/g, ' ');
      pos = Math.max(pos, end);
    }
    stripped = out + src.slice(pos);
    strippedSources.set(file, stripped);
    return stripped;
  };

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

  const getModuleImports = (file: string): ModuleImport[] => {
    const cached = fileImports.get(file);
    if (cached) return cached;
    const imports: ModuleImport[] = [];
    const push = (
      specifier: string | undefined,
      loc: { start: { line: number } } | null | undefined,
      isTypeOnly: boolean,
      isDynamic = false,
    ) => {
      if (specifier !== undefined)
        imports.push({ specifier, line: loc?.start.line ?? 0, isTypeOnly, isDynamic });
    };
    const needRequireScope = /\brequire\b/.test(readStripped(file));
    const ast = needRequireScope ? readModule(file).ast : parseFile(file);
    const hasType = (
      kind: string | null | undefined,
      specs: { type: string; importKind?: string | null; exportKind?: string | null }[],
      t: string,
    ) =>
      kind === 'type' ||
      (specs.length > 0 &&
        specs.every((s) => s.type === t && (s.importKind ?? s.exportKind) === 'type'));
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
        if (needRequireScope && isUnboundGlobalOrMember(path.get('callee'), 'require')) {
          push(stringLiteral(path.node.arguments[0]), path.node.loc, false, true);
        }
      },
    });
    fileImports.set(file, imports);
    return imports;
  };

  const checkForbiddenImports = (
    files: readonly string[],
    forbidden: readonly string[],
    onViolation: (file: string, imp: ModuleImport) => void,
  ): void => {
    for (const file of files) {
      for (const imp of getModuleImports(file)) {
        if (forbidden.some((pkg) => matchesPackage(imp.specifier, pkg))) onViolation(file, imp);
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
      )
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
              ((!p.computed && p.key.type === 'Identifier' && p.key.name === 'env') ||
                stringLiteral(p.key) === 'env')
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
            if (
              s.type === 'ExportSpecifier' &&
              s.exportKind !== 'type' &&
              nameOf(s.local) === 'env'
            ) {
              onViolation(displayPath, s.loc?.start.line ?? 0, src);
            }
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
    return spec.startsWith('./') || spec.startsWith('../')
      ? resolveSourceTarget(join(dirname(file), spec))
      : undefined;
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
  };
}

export type ContractContext = ReturnType<typeof createContractContext>;
