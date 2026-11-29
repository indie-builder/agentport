import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative } from 'node:path';
import { parse } from '@babel/parser';
import traverse from '@babel/traverse';
import {
  importedBinding,
  isInTypePosition,
  isMember,
  isUnboundGlobalOrMember,
  nameOf,
  type PackageRef,
  type ParsedModule,
  resolvePackageRef,
  stringLiteral,
} from './ast-utils.js';
import { lineAt, stripComments } from './scanner.js';

type ModuleImport = { specifier: string; line: number; isTypeOnly: boolean; isDynamic: boolean };
type ImportRule = {
  rule: string;
  files: readonly string[];
  forbidden?: readonly string[];
  match?: (imp: ModuleImport, file: string) => boolean;
  emit: (file: string, imp: ModuleImport) => void;
};
type RegexRule = {
  rule: string;
  files: readonly string[];
  pattern: RegExp;
  stripped?: boolean;
  filter?: (file: string, rel: string) => boolean;
  emit: (rel: string, line: number, match: RegExpMatchArray) => void;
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
  checkImportRules: (rules: readonly ImportRule[]) => void;
  checkRegexRules: (rules: readonly RegexRule[]) => void;
  checkEnvAccess: (
    files: readonly string[],
    excludeRelPath: string | null,
    onViolation: (rel: string, line: number, source: string) => void,
  ) => void;
  resolveModule: (file: string, specifier: string) => string | undefined;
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

export type RuleModule = { rules: readonly string[]; run: (ctx: ContractContext) => void };
export const matchesPackage = (spec: string, pkg: string): boolean =>
  spec === pkg || spec.startsWith(`${pkg}/`);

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

const envSourceOfModule = (s: string): 'process' | 'Bun' | null =>
  s === 'node:process' || s === 'process' ? 'process' : s === 'bun' ? 'Bun' : null;

function envSourceFromRef(ref: PackageRef | null): 'process' | 'Bun' | null {
  if (!ref) return null;
  if (ref.source === '__global__') {
    const p = ref.path;
    const name = p.length === 1 ? p[0] : p.length === 2 && p[0] === 'globalThis' ? p[1] : null;
    return name === 'process' || name === 'Bun' ? name : null;
  }
  return ref.path.every((p) => p === 'default') ? envSourceOfModule(ref.source) : null;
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

  const hasRule = (rule: string) => !activeRules || activeRules.has(rule);
  const hasAnyRule = (rules: readonly string[]) =>
    !activeRules || rules.some((rule) => activeRules.has(rule));
  const report = (rule: string, message: string) => {
    if (!activeRules || activeRules.has(rule)) problems.push(`[${rule}] ${message}`);
  };
  const rel = (file: string) => relative(root, file);
  const read = (file: string) => {
    const cached = fileSources.get(file);
    if (cached !== undefined) return cached;
    const text = readFileSync(file, 'utf8');
    fileSources.set(file, text);
    return text;
  };
  const readStripped = (file: string) => {
    const cached = strippedSources.get(file);
    if (cached !== undefined) return cached;
    const stripped = stripComments(read(file));
    strippedSources.set(file, stripped);
    return stripped;
  };
  const readModule = (file: string): ParsedModule => {
    const cached = modules.get(file);
    if (cached) return cached;
    const ast = parse(read(file), {
      sourceFilename: file,
      sourceType: 'module',
      plugins: file.endsWith('.tsx') ? ['typescript', 'jsx'] : ['typescript'],
    });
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
    const push = (s: string | undefined, line: number, isTypeOnly: boolean, isDynamic: boolean) => {
      if (s !== undefined) imports.push({ specifier: s, line, isTypeOnly, isDynamic });
    };
    const isTypeOnlyDecl = (kind: string | null | undefined, specs: readonly { type: string }[]) =>
      kind === 'type' ||
      (specs.length > 0 &&
        specs.every(
          (s) =>
            ('importKind' in s && s.importKind === 'type') ||
            ('exportKind' in s && s.exportKind === 'type'),
        ));
    traverse(readModule(file).ast, {
      ImportDeclaration({ node: { importKind, specifiers, source, loc } }) {
        push(source.value, loc?.start.line ?? 0, isTypeOnlyDecl(importKind, specifiers), false);
      },
      ExportNamedDeclaration({ node: { exportKind, specifiers, source, loc } }) {
        if (source)
          push(source.value, loc?.start.line ?? 0, isTypeOnlyDecl(exportKind, specifiers), false);
      },
      ExportAllDeclaration({ node: { exportKind, source, loc } }) {
        push(source.value, loc?.start.line ?? 0, exportKind === 'type', false);
      },
      TSImportEqualsDeclaration({ node: { importKind, moduleReference, loc } }) {
        if (moduleReference.type === 'TSExternalModuleReference')
          push(
            moduleReference.expression.value,
            loc?.start.line ?? 0,
            importKind === 'type',
            false,
          );
      },
      ImportExpression({ node }) {
        push(stringLiteral(node.source), node.loc?.start.line ?? 0, false, true);
      },
      TSImportType({ node }) {
        push(stringLiteral(node.source), node.loc?.start.line ?? 0, true, false);
      },
      'CallExpression|OptionalCallExpression'(path) {
        if (isUnboundGlobalOrMember(path.get('callee'), 'require'))
          push(stringLiteral(path.node.arguments[0]), path.node.loc?.start.line ?? 0, false, true);
      },
    });
    fileImports.set(file, imports);
    return imports;
  };

  const checkImportRules = (rules: readonly ImportRule[]) => {
    for (const r of rules) {
      if (!hasRule(r.rule)) continue;
      for (const file of r.files) {
        for (const imp of getModuleImports(file)) {
          if (
            r.match
              ? r.match(imp, file)
              : r.forbidden?.some((p) => matchesPackage(imp.specifier, p))
          )
            r.emit(file, imp);
        }
      }
    }
  };

  const checkRegexRules = (rules: readonly RegexRule[]) => {
    for (const r of rules) {
      if (!hasRule(r.rule)) continue;
      for (const file of r.files) {
        const displayPath = rel(file);
        if (r.filter && !r.filter(file, displayPath)) continue;
        const text = r.stripped ? readStripped(file) : read(file);
        for (const m of text.matchAll(r.pattern))
          if (m.index !== undefined) r.emit(displayPath, lineAt(text, m.index), m);
      }
    }
  };

  const checkEnvAccess = (
    files: readonly string[],
    excludeRelPath: string | null,
    onViolation: (rel: string, line: number, source: string) => void,
  ) => {
    for (const file of files) {
      const displayPath = rel(file);
      if (excludeRelPath && displayPath === excludeRelPath) continue;
      traverse(readModule(file).ast, {
        'MemberExpression|OptionalMemberExpression'(path) {
          if (!isMember(path.node, 'env') || isInTypePosition(path)) return;
          const src = envSourceFromRef(resolvePackageRef(path.get('object'), new Set(), true));
          if (src) onViolation(displayPath, path.node.loc?.start.line ?? 0, src);
        },
        'VariableDeclarator|AssignmentExpression'(path) {
          const pattern = path.isVariableDeclarator() ? path.node.id : path.node.left;
          const rhsPath = path.isVariableDeclarator() ? path.get('init') : path.get('right');
          if (pattern.type !== 'ObjectPattern' || !rhsPath.hasNode()) return;
          const src = envSourceFromRef(resolvePackageRef(rhsPath, new Set(), true));
          if (!src) return;
          for (const prop of pattern.properties) {
            if (
              prop.type === 'ObjectProperty' &&
              ((!prop.computed && prop.key.type === 'Identifier' && prop.key.name === 'env') ||
                stringLiteral(prop.key) === 'env')
            ) {
              onViolation(displayPath, prop.loc?.start.line ?? 0, src);
            }
          }
        },
        ImportSpecifier(path) {
          const binding = path.scope.getBinding(path.node.local.name);
          const imp = importedBinding(binding);
          const src = imp?.name === 'env' ? envSourceOfModule(imp.source) : null;
          if (!src || !binding) return;
          for (const refPath of binding.referencePaths) {
            if (isInTypePosition(refPath)) continue;
            const p = refPath.parentPath;
            if (
              p?.isExportSpecifier() &&
              (p.node.exportKind === 'type' ||
                (p.parent.type === 'ExportNamedDeclaration' && p.parent.exportKind === 'type'))
            )
              continue;
            onViolation(displayPath, refPath.node.loc?.start.line ?? 0, src);
          }
        },
        ExportNamedDeclaration({ node: { exportKind, specifiers, source } }) {
          const envSrc = source && exportKind !== 'type' ? envSourceOfModule(source.value) : null;
          if (!envSrc) return;
          for (const spec of specifiers) {
            if (
              spec.type === 'ExportSpecifier' &&
              spec.exportKind !== 'type' &&
              nameOf(spec.local) === 'env'
            ) {
              onViolation(displayPath, spec.loc?.start.line ?? 0, envSrc);
            }
          }
        },
      });
    }
  };

  const resolveSourceTarget = (base: string): string | undefined => {
    const ext = extname(base);
    const candidates =
      ext === '.js'
        ? [`${base.slice(0, -3)}.ts`, `${base.slice(0, -3)}.tsx`]
        : ext === '.jsx'
          ? [`${base.slice(0, -4)}.tsx`, `${base.slice(0, -4)}.ts`]
          : ext === '.ts' || ext === '.tsx'
            ? [base]
            : [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')];
    return candidates.find((c) => existsSync(c) && statSync(c).isFile());
  };

  const resolveModule = (file: string, specifier: string): string | undefined => {
    const ws = /^@agentport\/([^/]+)(?:\/(.+))?$/.exec(specifier);
    if (ws?.[1]) return resolveSourceTarget(join(root, 'packages', ws[1], 'src', ws[2] ?? 'index'));
    if (specifier.startsWith('@/') && rel(file).startsWith('packages/web/src/')) {
      return resolveSourceTarget(join(root, 'packages/web/src', specifier.slice(2)));
    }
    return specifier.startsWith('./') || specifier.startsWith('../')
      ? resolveSourceTarget(join(dirname(file), specifier))
      : undefined;
  };

  const packagesDir = join(root, 'packages');
  const pkgSrc = (pkg: string, ext: RegExp) => walkDir(join(packagesDir, pkg, 'src'), ext);
  const allSrcFiles = existsSync(packagesDir)
    ? readdirSync(packagesDir)
        .sort()
        .flatMap((name) => pkgSrc(name, /\.(ts|tsx)$/))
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
    checkImportRules,
    checkRegexRules,
    checkEnvAccess,
    resolveModule,
    packagesDir,
    webFiles: pkgSrc('web', /\.(ts|tsx)$/),
    apiFiles: pkgSrc('api', /\.(ts|tsx)$/),
    workerFiles: pkgSrc('worker', /\.(ts|tsx)$/),
    coreFiles: pkgSrc('core', /\.ts$/),
    sharedFiles: pkgSrc('shared', /\.ts$/),
    contractFiles: pkgSrc('contract', /\.ts$/),
    dbFiles: pkgSrc('db', /\.ts$/),
    dbSchemaFiles: walkDir(join(packagesDir, 'db/src/schema'), /\.ts$/),
    sandboxFiles: pkgSrc('sandbox', /\.(ts|tsx)$/),
    allSrcFiles,
  };
}
