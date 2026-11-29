import type { ParseResult } from '@babel/parser';
import type { Binding, NodePath } from '@babel/traverse';

export type AstNode = NodePath['node'];
export type ParsedModule = { ast: ParseResult; program: NodePath<ParseResult['program']> };
export type PackageRef = { source: string; path: string[] };

export function nameOf(node: AstNode): string {
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'StringLiteral') return node.value;
  return '';
}

export function importedBinding(
  binding: Binding | undefined,
): { source: string; name: string } | undefined {
  const path = binding?.path;
  if (!path?.isImportSpecifier() || path.node.importKind === 'type') return undefined;
  const decl = path.parent;
  if (decl.type !== 'ImportDeclaration' || decl.importKind === 'type') return undefined;
  return { source: decl.source.value, name: nameOf(path.node.imported) };
}

export function unwrapExpression(node: AstNode | null | undefined): AstNode | null | undefined {
  let cur = node;
  while (
    cur?.type === 'TSAsExpression' ||
    cur?.type === 'TSSatisfiesExpression' ||
    cur?.type === 'TSNonNullExpression' ||
    cur?.type === 'ParenthesizedExpression'
  ) {
    cur = cur.expression;
  }
  return cur;
}

export function unwrapNodePath(path: NodePath<AstNode | null>): NodePath<AstNode | null> {
  let cur = path;
  while (
    cur.isTSAsExpression() ||
    cur.isTSSatisfiesExpression() ||
    cur.isTSNonNullExpression() ||
    cur.isParenthesizedExpression()
  ) {
    cur = cur.get('expression');
  }
  return cur;
}

export function stringLiteral(node: AstNode | null | undefined): string | undefined {
  const u = unwrapExpression(node);
  if (u?.type === 'StringLiteral') return u.value;
  if (u?.type === 'TemplateLiteral' && u.expressions.length === 0) {
    return u.quasis[0]?.value.cooked ?? undefined;
  }
  return undefined;
}

export function staticMemberName(node: AstNode | null | undefined): string | undefined {
  if (!node || (node.type !== 'MemberExpression' && node.type !== 'OptionalMemberExpression')) {
    return undefined;
  }
  if (!node.computed) return node.property.type === 'Identifier' ? node.property.name : undefined;
  if (node.property.type === 'StringLiteral') return node.property.value;
  if (node.property.type === 'TemplateLiteral' && node.property.expressions.length === 0) {
    return node.property.quasis[0]?.value.cooked ?? undefined;
  }
  return undefined;
}

export const isMember = (node: AstNode | null | undefined, name: string): boolean =>
  staticMemberName(node) === name;

export function isUnboundGlobalOrMember(path: NodePath<AstNode | null>, name: string): boolean {
  const u = unwrapNodePath(path);
  if (u.node === null) return false;
  if (u.isIdentifier() && u.node.name === name) return !u.scope.getBinding(name);
  if ((u.isMemberExpression() || u.isOptionalMemberExpression()) && isMember(u.node, name)) {
    const obj = unwrapNodePath(u.get('object'));
    return (
      obj.isIdentifier() && obj.node.name === 'globalThis' && !obj.scope.getBinding('globalThis')
    );
  }
  return false;
}

export const isInTypePosition = (path: NodePath): boolean =>
  Boolean(path.findParent((p) => p.isTSType() || p.isTSTypeQuery()));

function destructuredPropertyPath(
  pattern: AstNode | null | undefined,
  identifierNode: AstNode,
): string[] | null {
  if (pattern === identifierNode) return [];
  if (pattern?.type === 'AssignmentPattern') {
    return destructuredPropertyPath(pattern.left, identifierNode);
  }
  if (pattern?.type !== 'ObjectPattern') return null;
  for (const prop of pattern.properties) {
    if (prop.type !== 'ObjectProperty') continue;
    const subPath = destructuredPropertyPath(prop.value, identifierNode);
    if (!subPath) continue;
    const key =
      !prop.computed && prop.key.type === 'Identifier' ? prop.key.name : stringLiteral(prop.key);
    return key === undefined ? null : [key, ...subPath];
  }
  return null;
}

export function resolvePackageRef(
  path: NodePath<AstNode | null>,
  seen: Set<Binding> = new Set(),
  includeGlobals = false,
): PackageRef | null {
  const u = unwrapNodePath(path);
  if (u.node === null) return null;
  if (u.isAwaitExpression()) return resolvePackageRef(u.get('argument'), seen, includeGlobals);
  if (u.isImportExpression()) {
    const spec = stringLiteral(u.node.source);
    return spec ? { source: spec, path: [] } : null;
  }
  if (
    (u.isCallExpression() || u.isOptionalCallExpression()) &&
    isUnboundGlobalOrMember(u.get('callee'), 'require')
  ) {
    const spec = stringLiteral(u.node.arguments[0]);
    return spec ? { source: spec, path: [] } : null;
  }
  if (u.isMemberExpression() || u.isOptionalMemberExpression()) {
    const prop = staticMemberName(u.node);
    if (prop === undefined) return null;
    const base = resolvePackageRef(u.get('object'), seen, includeGlobals);
    return base ? { source: base.source, path: [...base.path, prop] } : null;
  }
  if (!u.isIdentifier()) return null;
  const binding = u.scope.getBinding(u.node.name);
  if (!binding) return includeGlobals ? { source: '__global__', path: [u.node.name] } : null;
  const impPath = binding.path;
  if (
    (impPath.isImportNamespaceSpecifier() || impPath.isImportDefaultSpecifier()) &&
    impPath.parent.type === 'ImportDeclaration' &&
    impPath.parent.importKind !== 'type'
  ) {
    return {
      source: impPath.parent.source.value,
      path: impPath.isImportDefaultSpecifier() ? ['default'] : [],
    };
  }
  const imp = importedBinding(binding);
  if (imp) return { source: imp.source, path: [imp.name] };
  if (
    binding.constant &&
    impPath.isVariableDeclarator() &&
    impPath.node.init &&
    !seen.has(binding)
  ) {
    seen.add(binding);
    const initPath = impPath.get('init');
    if (impPath.get('id').isIdentifier()) return resolvePackageRef(initPath, seen, includeGlobals);
    if (impPath.get('id').isObjectPattern()) {
      const prop = destructuredPropertyPath(impPath.node.id, binding.identifier);
      if (!prop) return null;
      const base = resolvePackageRef(initPath, seen, includeGlobals);
      return base ? { source: base.source, path: [...base.path, ...prop] } : null;
    }
  }
  return null;
}

type ResolvedExport = { file: string; binding?: Binding; path: NodePath };

function resolveExports(
  readModule: (file: string) => ParsedModule,
  resolveModule: (file: string, specifier: string) => string | undefined,
  file: string | undefined,
  name: string,
  active: Set<string> = new Set(),
): (ResolvedExport | null)[] {
  if (!file) return [null];
  const key = `${file}:${name}`;
  if (active.has(key)) return [];
  const next = new Set(active).add(key);
  const { program } = readModule(file);
  const binding = program.scope.getOwnBinding(name);
  const stars: string[] = [];

  for (const stmtPath of program.get('body')) {
    const stmt = stmtPath.node;
    if (stmt.type === 'ExportAllDeclaration') {
      if (stmt.exportKind !== 'type') stars.push(stmt.source.value);
      continue;
    }
    if (stmt.type !== 'ExportNamedDeclaration' || stmt.exportKind === 'type') continue;
    if (stmt.declaration && binding?.path.findParent((p) => p.node === stmt)) {
      return [{ file, binding, path: binding.path }];
    }
    const specPath = (stmtPath.isExportNamedDeclaration() ? stmtPath.get('specifiers') : []).find(
      (entry) =>
        (!entry.isExportSpecifier() || entry.node.exportKind !== 'type') &&
        nameOf(entry.node.exported) === name,
    );
    if (!specPath) continue;
    if (!specPath.isExportSpecifier()) return [{ file, path: specPath }];
    const local = nameOf(specPath.node.local);
    if (stmt.source) {
      return resolveExports(
        readModule,
        resolveModule,
        resolveModule(file, stmt.source.value),
        local,
        next,
      );
    }
    const localBinding = program.scope.getOwnBinding(local);
    const imp = importedBinding(localBinding);
    if (imp) {
      return resolveExports(
        readModule,
        resolveModule,
        resolveModule(file, imp.source),
        imp.name,
        next,
      );
    }
    return localBinding ? [{ file, binding: localBinding, path: localBinding.path }] : [];
  }

  const seen = new Set<string>();
  const unique: (ResolvedExport | null)[] = [];
  for (const entry of stars.flatMap((src) =>
    resolveExports(readModule, resolveModule, resolveModule(file, src), name, next),
  )) {
    const id = entry
      ? `${entry.file}:${entry.path.node.start ?? -1}:${entry.path.node.end ?? -1}`
      : 'null';
    if (!seen.has(id)) {
      seen.add(id);
      unique.push(entry);
    }
  }
  return unique;
}

export function resolveSingleExport(
  loader: {
    readModule: (file: string) => ParsedModule;
    resolveModule: (file: string, specifier: string) => string | undefined;
  },
  file: string,
  specifier: string,
  name: string,
): ResolvedExport | null {
  const decls = resolveExports(
    loader.readModule,
    loader.resolveModule,
    loader.resolveModule(file, specifier),
    name,
  );
  return decls.length === 1 ? (decls[0] ?? null) : null;
}
