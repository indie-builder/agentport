import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative } from 'node:path';

import { type Comment, type Node as AstNode, parseSync, type Program, Visitor, type VisitorObject } from 'oxc-parser';

export type { AstNode };
type N = AstNode | null | undefined;
type Id = Extract<AstNode, { type: 'Identifier' }>;
export type Scope = { p: Scope | null; map: Map<string, Binding> };
export type Binding = { id: AstNode; sc: Scope; k: string; mut?: boolean; d: AstNode; src: string; imp: string };
export type PackageRef = { source: string; path: string[] };
export type ModuleImport = { specifier: string; line: number; isTypeOnly: boolean; isDynamic: boolean };
export type RuleModule = { rules: readonly string[]; run: (ctx: ContractContext) => void };
export type WalkCtx = { sc: Scope; inType: boolean; isRef: boolean; p: AstNode | null; gp: AstNode | null };
type ExpHit = { file: string; b: Binding } | null;
type ImpMatch = readonly string[] | ((s: string, i: ModuleImport, dp: string) => boolean);
type ImpOpt = { valueOnly?: boolean; named?: string; skip?: (dp: string) => boolean };
type ImportRow = readonly [string, readonly string[], ImpMatch, string, ImpOpt?];
type RegOpt = { stripped?: boolean; filter?: (dp: string, s: string) => boolean };
type RegexRow = readonly [string, readonly string[], RegExp, string | ((m: RegExpExecArray) => string), RegOpt?];

const WRAPS_RE = /^(?:TS(?:As|Satisfies|NonNull)|Parenthesized|Chain)Expression$/;
const TS_VAL_RE =
  /^TS(?:As|Satisfies|NonNull|TypeAssertion|Instantiation|ParameterProperty|Enum|Module|ImportEquals|ExportAssignment|ExternalModule)/;
const SCOPE_RE =
  /^(?:Program|BlockStatement|StaticBlock|TSModuleBlock|SwitchStatement|CatchClause|Function|ArrowFunction|Class|For)/;
const FN_RE = /^(?:Program|StaticBlock|Function|ArrowFunction)/;
const NON_REF_RE = /^(?:Import(?:Default|Namespace)?Specifier|MetaProperty|JSXAttribute)$/;
const KEY_OWN_RE = /^(?:Property|MethodDefinition|PropertyDefinition)$/;
const isNode = (v: unknown): v is AstNode =>
  typeof v === 'object' && v !== null && 'type' in v && typeof v.type === 'string';
export const lineAt = (s: string, off: number) => s.slice(0, off).split('\n').length;
export const matchesPackage = (s: string, pkg: string) => s === pkg || s.startsWith(`${pkg}/`);
export const stripCssComments = (s: string) =>
  s.replace(/("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\/\*[\s\S]*?\*\//g, (m, q) => q ?? m.replace(/[^\n]/g, ' '));
export function strText(n: AstNode) {
  if (n.type === 'Literal' && typeof n.value === 'string') return n.value;
  return n.type === 'TemplateElement' ? (n.value.cooked ?? n.value.raw) : null;
}
const stripComments = (s: string, cs: readonly Comment[]) => {
  let [o, p] = ['', 0];
  for (const c of cs) [o, p] = [o + s.slice(p, c.start) + s.slice(c.start, c.end).replace(/[^\n]/g, ' '), c.end];
  return p ? o + s.slice(p) : s;
};
export function unwrap(n: N): N {
  let c = n;
  while (c && WRAPS_RE.test(c.type) && 'expression' in c && isNode(c.expression)) c = c.expression;
  return c;
}
export function strLit(n: N): string | undefined {
  const u = unwrap(n);
  if (u?.type === 'Literal' && typeof u.value === 'string') return u.value;
  return u?.type === 'TemplateLiteral' && !u.expressions.length ? (u.quasis[0]?.value.cooked ?? undefined) : undefined;
}
export const nameOf = (n: N) =>
  n?.type === 'Identifier' ? n.name : n?.type === 'Literal' && typeof n.value === 'string' ? n.value : '';
export const propKey = (p: Extract<AstNode, { type: 'Property' }>) =>
  !p.computed && p.key.type === 'Identifier' ? p.key.name : strLit(p.key);
export function memberName(n: N) {
  if (n?.type !== 'MemberExpression') return undefined;
  return n.computed ? strLit(n.property) : n.property.type === 'Identifier' ? n.property.name : undefined;
}
export const isMember = (n: N, name: string) => memberName(n) === name;
export function lookup(sc: Scope | undefined, name: string): Binding | undefined {
  for (let c: Scope | null | undefined = sc; c; c = c.p) if (c.map.has(name)) return c.map.get(name);
  return undefined;
}
export const isUnbound = (n: N, sc: Scope | undefined, name: string) => {
  const r = resolveRef(n, sc);
  return r?.source === '' && r.path.length === 1 && r.path[0] === name;
};
function destructuredPath(pat: N, id: AstNode): string[] | null {
  if (pat === id) return [];
  if (pat?.type === 'AssignmentPattern') return destructuredPath(pat.left, id);
  if (pat?.type === 'ObjectPattern')
    for (const p of pat.properties) {
      const sub = p.type === 'Property' ? destructuredPath(p.value, id) : null;
      const k = sub && p.type === 'Property' ? propKey(p) : undefined;
      if (sub) return k === undefined ? null : [k, ...sub];
    }
  return null;
}
function patIds(p: N, out: Id[] = []): Id[] {
  if (!p) return out;
  if (p.type === 'Identifier') out.push(p);
  else if (p.type === 'ArrayPattern') p.elements.forEach((e) => patIds(e, out));
  else if (p.type === 'ObjectPattern')
    p.properties.forEach((x) => patIds(x.type === 'Property' ? x.value : x.argument, out));
  else if (p.type === 'AssignmentPattern') patIds(p.left, out);
  else if (p.type === 'RestElement') patIds(p.argument, out);
  else if (p.type === 'TSParameterProperty') patIds(p.parameter, out);
  return out;
}
const bindId = (sc: Scope, id: Id, k: string, d: AstNode, src = '', imp = '') => {
  if (!sc.map.has(id.name)) sc.map.set(id.name, { id, sc, k, d, src, imp });
};
function hoistStmt(st: AstNode, sc: Scope, fn: Scope): void {
  if (st.type === 'ImportDeclaration' && st.importKind !== 'type') {
    for (const sp of st.specifiers)
      if (sp.type !== 'ImportSpecifier' || sp.importKind !== 'type') {
        const isN = sp.type === 'ImportSpecifier';
        const k = isN ? 'named' : sp.type === 'ImportDefaultSpecifier' ? 'default' : 'ns';
        bindId(sc, sp.local, k, sp, st.source.value, isN ? nameOf(sp.imported) : '');
      }
  } else if (st.type === 'VariableDeclaration')
    st.declarations.forEach((v) => patIds(v.id).forEach((id) => bindId(st.kind === 'var' ? fn : sc, id, st.kind, v)));
  else if (st.type === 'ExportNamedDeclaration' && st.exportKind !== 'type' && st.declaration)
    hoistStmt(st.declaration, sc, fn);
  else if (st.type === 'ExportDefaultDeclaration') hoistStmt(st.declaration, sc, fn);
  else if ((st.type === 'FunctionDeclaration' || st.type === 'ClassDeclaration') && st.id)
    bindId(sc, st.id, st.type === 'ClassDeclaration' ? 'class' : 'fn', st);
}
function isIdentRef(n: AstNode, p: AstNode | null, gp: AstNode | null, k: string) {
  if (n.type !== 'Identifier' || !p || NON_REF_RE.test(p.type)) return false;
  if ((k === 'id' && /^(?:Function|Class)/.test(p.type)) || (k === 'label' && p.type.endsWith('Statement')))
    return false;
  if (k === 'property' && p.type === 'MemberExpression' && !p.computed) return false;
  if (k === 'key' && KEY_OWN_RE.test(p.type) && !('computed' in p && p.computed)) return false;
  const isReExp = gp?.type === 'ExportNamedDeclaration' && Boolean(gp.source);
  return !(p.type === 'ExportSpecifier' && (k === 'exported' || isReExp));
}

export function walkModule(prog: Program, onEnter: (n: AstNode, w: WalkCtx) => void, onExit?: (n: AstNode) => void) {
  type St = [AstNode | null, AstNode | null, string, Scope | null, Scope | null, boolean];
  const go = (n: AstNode, [p, gp, k, ps, fn, inT]: St) => {
    let cur: Scope = ps ?? { p: null, map: new Map() };
    let nf: Scope = fn ?? cur;
    const forL = 'left' in n && n.type.startsWith('For') ? n.left : null;
    if (SCOPE_RE.test(n.type)) {
      const s: Scope = { p: ps, map: new Map() };
      const f: Scope = FN_RE.test(n.type) ? s : (fn ?? s);
      [cur, nf] = [s, f];
      if ('body' in n && Array.isArray(n.body)) n.body.forEach((st) => hoistStmt(st, s, f));
      else if (n.type === 'SwitchStatement') n.cases.forEach((c) => c.consequent.forEach((st) => hoistStmt(st, s, f)));
      const fd = n.type === 'ForStatement' ? n.init : forL;
      if (fd?.type === 'VariableDeclaration') hoistStmt(fd, s, f);
      if ((n.type === 'FunctionExpression' || n.type === 'ClassExpression') && n.id)
        bindId(s, n.id, n.type === 'ClassExpression' ? 'class' : 'fn', n);
      const pars =
        n.type === 'CatchClause' && n.param ? [n.param] : 'params' in n && Array.isArray(n.params) ? n.params : [];
      pars.forEach((par) => patIds(par).forEach((id) => bindId(s, id, 'param', n)));
    }
    const nt = inT || (n.type.startsWith('TS') && !TS_VAL_RE.test(n.type));
    const mPat =
      n.type === 'AssignmentExpression'
        ? n.left
        : n.type === 'UpdateExpression'
          ? n.argument
          : forL?.type !== 'VariableDeclaration'
            ? forL
            : null;
    if (mPat && mPat.type !== 'MemberExpression')
      for (const id of patIds(mPat)) {
        const b = lookup(cur, id.name);
        if (b && b.k !== 'const') b.mut = true;
      }
    onEnter(n, { sc: cur, inType: nt, isRef: isIdentRef(n, p, gp, k), p, gp });
    for (const [ck, val] of Object.entries(n)) {
      if (!val || typeof val !== 'object') continue;
      const nxt: St = [n, p, ck, cur, nf, nt];
      if (Array.isArray(val)) {
        for (const it of val) if (isNode(it)) go(it, nxt);
      } else if (isNode(val)) go(val, nxt);
    }
    onExit?.(n);
  };
  go(prog, [null, null, '', null, null, false]);
}

export function resolveRef(n: N, sc: Scope | undefined, seen = new Set<Binding>()): PackageRef | null {
  const u = unwrap(n);
  if (!u) return null;
  if (u.type === 'AwaitExpression') return resolveRef(u.argument, sc, seen);
  if (u.type === 'ImportExpression' || (u.type === 'CallExpression' && isUnbound(u.callee, sc, 'require'))) {
    const sp = strLit(u.type === 'ImportExpression' ? u.source : u.arguments[0]);
    return sp ? { source: sp, path: [] } : null;
  }
  if (u.type === 'MemberExpression') {
    const [prop, base] = [memberName(u), resolveRef(u.object, sc, seen)];
    if (!base || prop === undefined) return null;
    const isG = base.source === '' && base.path.length === 1 && base.path[0] === 'globalThis';
    return isG ? { source: '', path: [prop] } : { source: base.source, path: [...base.path, prop] };
  }
  if (u.type !== 'Identifier') return null;
  const b = lookup(sc, u.name);
  if (!b) return { source: '', path: [u.name] };
  if (b.src) return { source: b.src, path: b.k === 'ns' ? [] : b.k === 'default' ? ['default'] : [b.imp] };
  if (b.mut || b.d.type !== 'VariableDeclarator' || !b.d.init || seen.has(b)) return null;
  seen.add(b);
  if (b.d.id.type === 'Identifier') return resolveRef(b.d.init, b.sc, seen);
  const prop = b.d.id.type === 'ObjectPattern' ? destructuredPath(b.d.id, b.id) : null;
  const base = prop ? resolveRef(b.d.init, b.sc, seen) : null;
  return base && prop ? { source: base.source, path: [...base.path, ...prop] } : null;
}
const envSrc = (sp: string): 'process' | 'Bun' | null =>
  sp === 'node:process' || sp === 'process' ? 'process' : sp === 'bun' ? 'Bun' : null;
const resolveEnvRoot = (n: N, sc: Scope | undefined): 'process' | 'Bun' | null => {
  const r = resolveRef(n, sc);
  if (!r) return null;
  if (r.source) return r.path.every((p) => p === 'default') ? envSrc(r.source) : null;
  const p0 = r.path[0];
  return (p0 === 'process' || p0 === 'Bun') && r.path.slice(1).every((p) => p === 'default') ? p0 : null;
};
export const isBunServeCall = (callee: N, sc: Scope | undefined) => {
  const r = resolveRef(callee, sc);
  const k = r?.path.join('.');
  return (r?.source === '' && k === 'Bun.serve') || (r?.source === 'bun' && (k === 'serve' || k === 'default.serve'));
};
export function walkDir(dir: string, ext: RegExp, skip?: ReadonlySet<string>): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (skip?.has(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walkDir(p, ext, skip));
    else if (e.isFile() && ext.test(e.name)) out.push(p);
  }
  return out;
}
const memo = <V>(fn: (k: string) => V) => {
  const m = new Map<string, V>();
  return (k: string): V => {
    let v = m.get(k);
    if (v === undefined) m.set(k, (v = fn(k)));
    return v;
  };
};
const isTSpec = (x: AstNode) =>
  ('importKind' in x && x.importKind === 'type') || ('exportKind' in x && x.exportKind === 'type');
const allType = (k: string | null | undefined, s: readonly AstNode[]) =>
  k === 'type' || (s.length > 0 && s.every(isTSpec));

export class ContractContext {
  readonly problems: string[] = [];
  readonly pkgNames: string[];
  readonly allSrcFiles: string[];
  constructor(
    readonly root: string,
    private readonly activeRules: ReadonlySet<string> | null,
  ) {
    const dir = join(root, 'packages');
    this.pkgNames = existsSync(dir) ? readdirSync(dir).sort() : [];
    this.allSrcFiles = this.pkgNames.flatMap((n) => this.pkgFiles(`${n}/src`));
  }
  hasRule = (r: string) => !this.activeRules || this.activeRules.has(r);
  report = (rule: string, msg: string) => {
    if (this.hasRule(rule)) this.problems.push(`[${rule}] ${msg}`);
  };
  flag = (rule: string, f: string, off: number, msg: string) =>
    this.report(rule, `${this.rel(f)}:${this.lineOf(f, off)}: ${msg}`);
  rel = (f: string) => relative(this.root, f);
  read = memo((f) => readFileSync(f, 'utf8'));
  lineOf = (f: string, off: number) => lineAt(this.read(f), off);
  parseOxc = memo((f) => parseSync(f, this.read(f), { sourceType: 'module', lang: f.endsWith('.tsx') ? 'tsx' : 'ts' }));
  readStripped = memo((f) => {
    const s = this.read(f);
    return s.includes('//') || s.includes('/*') ? stripComments(s, this.parseOxc(f).comments) : s;
  });
  visit = (f: string, v: VisitorObject) => new Visitor(v).visit(this.parseOxc(f).program);
  pkgFiles = memo((spec) => {
    const [sub = '', ext] = spec.split('|');
    return walkDir(join(this.root, 'packages', sub), ext ? new RegExp(ext) : /\.(ts|tsx)$/);
  });
  getModuleImports = memo((file): ModuleImport[] => {
    const s = this.readStripped(file);
    if (!s.includes('import') && !s.includes('export') && !s.includes('require')) return [];
    const out: ModuleImport[] = [];
    const push = (sp: string | undefined, off: number, isTypeOnly: boolean, isDynamic = false) => {
      if (sp !== undefined) out.push({ specifier: sp, line: this.lineOf(file, off), isTypeOnly, isDynamic });
    };
    this.visit(file, {
      ImportDeclaration: (n) => push(n.source.value, n.start, allType(n.importKind, n.specifiers)),
      ExportNamedDeclaration: (n) => n.source && push(n.source.value, n.start, allType(n.exportKind, n.specifiers)),
      ExportAllDeclaration: (n) => push(n.source.value, n.start, n.exportKind === 'type'),
      TSImportEqualsDeclaration: (n) =>
        n.moduleReference.type === 'TSExternalModuleReference' &&
        push(n.moduleReference.expression.value, n.start, n.importKind === 'type'),
      ImportExpression: (n) => push(strLit(n.source), n.start, false, true),
      TSImportType: (n) => push(strLit(n.source), n.start, true),
    });
    if (/\brequire\b/.test(s))
      walkModule(this.parseOxc(file).program, (n, { sc }) => {
        if (n.type === 'CallExpression' && isUnbound(n.callee, sc, 'require'))
          push(strLit(n.arguments[0]), n.start, false, true);
      });
    return out;
  });
  walkMods = (
    files: readonly string[],
    pre: (dp: string, s: string) => boolean,
    fn: (dp: string, f: string, n: AstNode, w: WalkCtx) => void,
  ) => {
    for (const f of files) {
      const dp = this.rel(f);
      if (pre(dp, this.readStripped(f))) walkModule(this.parseOxc(f).program, (n, w) => fn(dp, f, n, w));
    }
  };
  importRules = (rows: readonly ImportRow[]) => {
    for (const [rule, files, match, msg, opts] of rows) {
      if (!this.hasRule(rule)) continue;
      const pred = typeof match === 'function' ? match : (sp: string) => match.some((p) => matchesPackage(sp, p));
      for (const f of files) {
        const dp = this.rel(f);
        if (opts?.skip?.(dp)) continue;
        const imps = this.getModuleImports(f);
        if (opts?.named) {
          if (imps.some((i) => !i.isTypeOnly && pred(i.specifier, i, dp)))
            this.visit(f, {
              ImportDeclaration: (n) => {
                const mi = { specifier: n.source.value, line: 0, isTypeOnly: false, isDynamic: false };
                if (n.importKind !== 'type' && pred(n.source.value, mi, dp))
                  for (const sp of n.specifiers)
                    if (sp.type === 'ImportSpecifier' && sp.importKind !== 'type' && nameOf(sp.imported) === opts.named)
                      this.flag(rule, f, sp.start, msg);
              },
            });
          continue;
        }
        for (const i of imps)
          if ((!opts?.valueOnly || !i.isTypeOnly) && pred(i.specifier, i, dp))
            this.report(rule, `${dp}:${i.line}: 禁引 ${i.specifier}（${msg}）`);
      }
    }
  };
  regexRules = (rows: readonly RegexRow[]) => {
    for (const [rule, files, re, msg, opts] of rows) {
      if (!this.hasRule(rule)) continue;
      for (const f of files) {
        const [dp, src] = [this.rel(f), opts?.stripped ? this.readStripped(f) : this.read(f)];
        if (!opts?.filter || opts.filter(dp, src))
          for (const m of src.matchAll(re))
            if (m.index !== undefined)
              this.report(rule, `${dp}:${lineAt(src, m.index)}: ${typeof msg === 'string' ? msg : msg(m)}`);
      }
    }
  };
  checkEnv = (rule: string, files: readonly string[], exclude: string | ReadonlySet<string> | null, hint: string) => {
    if (!this.hasRule(rule)) return;
    const pre = (dp: string, s: string) =>
      !(typeof exclude === 'string' ? dp === exclude : exclude?.has(dp)) &&
      /\benv\b/.test(s) &&
      /\b(?:process|Bun)\b|['"`](?:node:)?(?:process|bun)['"`]/.test(s);
    this.walkMods(files, pre, (_, f, n, { sc, inType, isRef, p, gp }) => {
      if (inType) return;
      const emit = (off: number, src: string) => this.flag(rule, f, off, `禁直接访问 ${src}.env（${hint}）`);
      if (n.type === 'MemberExpression' && isMember(n, 'env')) {
        const src = resolveEnvRoot(n.object, sc);
        if (src) emit(n.start, src);
      } else if (n.type === 'VariableDeclarator' || n.type === 'AssignmentExpression') {
        const [pat, rhs] = n.type === 'VariableDeclarator' ? [n.id, n.init] : [n.left, n.right];
        const src = pat.type === 'ObjectPattern' && rhs ? resolveEnvRoot(rhs, sc) : null;
        if (src && pat.type === 'ObjectPattern')
          for (const pr of pat.properties) if (pr.type === 'Property' && propKey(pr) === 'env') emit(pr.start, src);
      } else if (n.type === 'ExportNamedDeclaration' && n.source && n.exportKind !== 'type') {
        const src = envSrc(n.source.value);
        if (src)
          for (const sp of n.specifiers)
            if (sp.exportKind !== 'type' && nameOf(sp.local) === 'env') emit(sp.start, src);
      } else if (isRef && n.type === 'Identifier') {
        const b = lookup(sc, n.name);
        const src = b?.k === 'named' && b.imp === 'env' && b.src ? envSrc(b.src) : null;
        const isTE =
          p?.type === 'ExportSpecifier' &&
          (p.exportKind === 'type' || (gp?.type === 'ExportNamedDeclaration' && gp.exportKind === 'type'));
        if (src && !isTE) emit(n.start, src);
      }
    });
  };
  resolveModule = (file: string, spec: string): string | undefined => {
    const ws = /^@agentport\/([^/]+)(?:\/(.+))?$/.exec(spec);
    const base = ws?.[1]
      ? join(this.root, 'packages', ws[1], 'src', ws[2] ?? 'index')
      : spec.startsWith('@/') && this.rel(file).startsWith('packages/web/src/')
        ? join(this.root, 'packages/web/src', spec.slice(2))
        : /^\.\.?\//.test(spec)
          ? join(dirname(file), spec)
          : undefined;
    if (!base) return undefined;
    const e = extname(base);
    const st = base.slice(0, -e.length);
    const cands =
      e === '.js'
        ? [`${st}.ts`, `${st}.tsx`]
        : e === '.jsx'
          ? [`${st}.tsx`, `${st}.ts`]
          : e === '.ts' || e === '.tsx'
            ? [base]
            : [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')];
    return cands.find((c) => existsSync(c) && statSync(c).isFile());
  };
  resolveExport = (file: string | undefined, name: string, seen = new Set<string>()): ExpHit => {
    if (!file || seen.has(`${file}:${name}`)) return null;
    const next = new Set(seen).add(`${file}:${name}`);
    const body = this.parseOxc(file).program.body;
    const sc: Scope = { p: null, map: new Map() };
    body.forEach((st) => hoistStmt(st, sc, sc));
    const b = sc.map.get(name);
    for (const st of body) {
      if (st.type !== 'ExportNamedDeclaration' || st.exportKind === 'type') continue;
      const d = st.declaration;
      if (d && b && (d === b.d || (d.type === 'VariableDeclaration' && d.declarations.some((v) => v === b.d))))
        return { file, b };
      const sp = st.specifiers.find((e) => e.exportKind !== 'type' && nameOf(e.exported) === name);
      if (!sp) continue;
      const local = nameOf(sp.local);
      if (st.source) return this.resolveExport(this.resolveModule(file, st.source.value), local, next);
      const lb = sc.map.get(local);
      if (lb?.k === 'named' && lb.src) return this.resolveExport(this.resolveModule(file, lb.src), lb.imp, next);
      return lb ? { file, b: lb } : null;
    }
    for (const st of body)
      if (st.type === 'ExportAllDeclaration' && st.exportKind !== 'type') {
        const r = this.resolveExport(this.resolveModule(file, st.source.value), name, next);
        if (r) return r;
      }
    return null;
  };
}
