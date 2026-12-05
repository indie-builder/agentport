import type { ParseResult } from '@babel/parser';
import type { Binding, NodePath } from '@babel/traverse';

export type AstNode = NodePath['node'];
export type ParsedModule = { ast: ParseResult; program: NodePath<ParseResult['program']> };
export type PackageRef = { source: string; path: string[] };
type ResolvedExport = { file: string; binding?: Binding; path: NodePath };

export const nameOf = (node: AstNode): string =>
  node.type === 'Identifier' ? node.name : node.type === 'StringLiteral' ? node.value : '';

export function importedBinding(
  binding: Binding | undefined,
): { source: string; name: string } | undefined {
  const p = binding?.path;
  if (!p?.isImportSpecifier() || p.node.importKind === 'type') return undefined;
  const decl = p.parent;
  if (decl.type !== 'ImportDeclaration' || decl.importKind === 'type') return undefined;
  return { source: decl.source.value, name: nameOf(p.node.imported) };
}

const WRAPPER_TYPES = new Set([
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSNonNullExpression',
  'ParenthesizedExpression',
]);

export function unwrapExpression(node: AstNode | null | undefined): AstNode | null | undefined {
  let cur = node;
  while (cur && WRAPPER_TYPES.has(cur.type) && 'expression' in cur) cur = cur.expression as AstNode;
  return cur;
}

export function unwrapNodePath(path: NodePath<AstNode | null>): NodePath<AstNode | null> {
  let cur = path;
  while (cur.node && WRAPPER_TYPES.has(cur.node.type))
    cur = cur.get('expression') as NodePath<AstNode | null>;
  return cur;
}

export function stringLiteral(node: AstNode | null | undefined): string | undefined {
  const u = unwrapExpression(node);
  if (u?.type === 'StringLiteral') return u.value;
  if (u?.type === 'TemplateLiteral' && u.expressions.length === 0)
    return u.quasis[0]?.value.cooked ?? undefined;
  return undefined;
}

export function staticMemberName(node: AstNode | null | undefined): string | undefined {
  if (!node || (node.type !== 'MemberExpression' && node.type !== 'OptionalMemberExpression'))
    return undefined;
  if (!node.computed) return node.property.type === 'Identifier' ? node.property.name : undefined;
  return stringLiteral(node.property);
}

export const isMember = (node: AstNode | null | undefined, name: string): boolean =>
  staticMemberName(node) === name;

export function isUnboundGlobalOrMember(path: NodePath<AstNode | null>, name: string): boolean {
  const u = unwrapNodePath(path);
  if (!u.node) return false;
  if (u.isIdentifier() && u.node.name === name) return !u.scope.getBinding(name);
  if ((u.isMemberExpression() || u.isOptionalMemberExpression()) && isMember(u.node, name)) {
    const obj = unwrapNodePath(u.get('object'));
    return Boolean(
      obj.isIdentifier() && obj.node.name === 'globalThis' && !obj.scope.getBinding('globalThis'),
    );
  }
  return false;
}

export const isInTypePosition = (path: NodePath): boolean =>
  Boolean(path.findParent((p) => p.isTSType() || p.isTSTypeQuery()));

export function destructuredPropertyPath(
  pattern: AstNode | null | undefined,
  ident: AstNode,
): string[] | null {
  if (pattern === ident) return [];
  if (pattern?.type === 'AssignmentPattern') return destructuredPropertyPath(pattern.left, ident);
  if (pattern?.type !== 'ObjectPattern') return null;
  for (const prop of pattern.properties) {
    if (prop.type !== 'ObjectProperty') continue;
    const sub = destructuredPropertyPath(prop.value, ident);
    if (!sub) continue;
    const key =
      !prop.computed && prop.key.type === 'Identifier' ? prop.key.name : stringLiteral(prop.key);
    return key === undefined ? null : [key, ...sub];
  }
  return null;
}

export function resolvePackageRef(
  path: NodePath<AstNode | null>,
  seen = new Set<Binding>(),
): PackageRef | null {
  const u = unwrapNodePath(path);
  if (!u.node) return null;
  if (u.isAwaitExpression()) return resolvePackageRef(u.get('argument'), seen);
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
    const base = prop !== undefined ? resolvePackageRef(u.get('object'), seen) : null;
    return base && prop !== undefined ? { source: base.source, path: [...base.path, prop] } : null;
  }
  if (!u.isIdentifier()) return null;
  const binding = u.scope.getBinding(u.node.name);
  if (!binding) return null;
  const p = binding.path;
  if (p.parent.type === 'ImportDeclaration' && p.parent.importKind !== 'type') {
    if (p.isImportNamespaceSpecifier()) return { source: p.parent.source.value, path: [] };
    if (p.isImportDefaultSpecifier()) return { source: p.parent.source.value, path: ['default'] };
  }
  const imp = importedBinding(binding);
  if (imp) return { source: imp.source, path: [imp.name] };
  if (binding.constant && p.isVariableDeclarator() && p.node.init && !seen.has(binding)) {
    seen.add(binding);
    const init = p.get('init');
    if (p.get('id').isIdentifier()) return resolvePackageRef(init, seen);
    if (p.get('id').isObjectPattern()) {
      const prop = destructuredPropertyPath(p.node.id, binding.identifier);
      const base = prop ? resolvePackageRef(init, seen) : null;
      return base && prop ? { source: base.source, path: [...base.path, ...prop] } : null;
    }
  }
  return null;
}

export function resolveExports(
  readModule: (file: string) => ParsedModule,
  resolveModule: (file: string, spec: string) => string | undefined,
  file: string | undefined,
  name: string,
  active = new Set<string>(),
): (ResolvedExport | null)[] {
  if (!file) return [null];
  const key = `${file}:${name}`;
  if (active.has(key)) return [];
  const next = new Set(active).add(key);
  const { program } = readModule(file);
  const binding = program.scope.getOwnBinding(name);
  const stars: string[] = [];
  for (const sp of program.get('body')) {
    const st = sp.node;
    if (st.type === 'ExportAllDeclaration') {
      if (st.exportKind !== 'type') stars.push(st.source.value);
      continue;
    }
    if (st.type !== 'ExportNamedDeclaration' || st.exportKind === 'type') continue;
    if (st.declaration && binding?.path.findParent((p) => p.node === st))
      return [{ file, binding, path: binding.path }];
    const specPath = sp.isExportNamedDeclaration()
      ? sp
          .get('specifiers')
          .find(
            (e) =>
              (!e.isExportSpecifier() || e.node.exportKind !== 'type') &&
              nameOf(e.node.exported) === name,
          )
      : undefined;
    if (!specPath) continue;
    if (!specPath.isExportSpecifier()) return [{ file, path: specPath }];
    const local = nameOf(specPath.node.local);
    if (st.source)
      return resolveExports(
        readModule,
        resolveModule,
        resolveModule(file, st.source.value),
        local,
        next,
      );
    const lb = program.scope.getOwnBinding(local);
    const imp = importedBinding(lb);
    if (imp)
      return resolveExports(
        readModule,
        resolveModule,
        resolveModule(file, imp.source),
        imp.name,
        next,
      );
    return lb ? [{ file, binding: lb, path: lb.path }] : [];
  }
  const seen = new Set<string>();
  const out: (ResolvedExport | null)[] = [];
  for (const e of stars.flatMap((s) =>
    resolveExports(readModule, resolveModule, resolveModule(file, s), name, next),
  )) {
    const id = e ? `${e.file}:${e.path.node.start ?? -1}:${e.path.node.end ?? -1}` : 'null';
    if (!seen.has(id)) {
      seen.add(id);
      out.push(e);
    }
  }
  return out;
}
