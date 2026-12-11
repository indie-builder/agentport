import * as A from './context.js';
import type { AstNode, Binding, RuleModule, Scope } from './context.js';

const WORKER_RULES =
  'worker-single-composition-root worker-scheduler-setinterval worker-handrolled-single-flight worker-no-process-env worker-bun-serve-only-model-proxy'.split(
    ' ',
  );
const pfx = (s: string) => `packages/worker/src/${s}`;
const envExempt = new Set(['config.ts', 'tmp.ts'].map(pfx));
const compRoots = new Set(['index.ts', 'maintenance.ts'].map(pfx));
const schedExact = new Set(['data-domains/build.ts', 'data-domains/enrich.ts', 'integrations/deliver.ts'].map(pfx));
const isSched = (dp: string) =>
  dp.startsWith('packages/worker/src/') &&
  (dp.endsWith('scheduler.ts') || dp.endsWith('reconcile.ts') || schedExact.has(dp));

function receiverId(node: AstNode, sc: Scope, src: string): { root: Binding | string; key: string } {
  const segs: string[] = [];
  let cur = A.unwrap(node);
  while (cur?.type === 'MemberExpression') {
    const name = A.memberName(cur);
    if (name === undefined) return { root: `expr:${src.slice(node.start, node.end)}`, key: '' };
    segs.unshift(name);
    cur = A.unwrap(cur.object);
  }
  return cur?.type === 'Identifier'
    ? { root: A.lookup(sc, cur.name) ?? `id:${cur.name}`, key: JSON.stringify(segs) }
    : { root: `expr:${src.slice(node.start, node.end)}`, key: '' };
}
const matchesTarget = (node: AstNode | null | undefined, sc: Scope, target: string) => {
  const u = A.unwrap(node);
  if (!u) return false;
  if (A.isMember(u, target) || (u.type === 'Identifier' && A.lookup(sc, u.name)?.k === 'default' && u.name === target))
    return true;
  return A.resolveRef(u, sc)?.path.at(-1) === target;
};

export const workerMod: RuleModule = {
  rules: WORKER_RULES,
  run(ctx) {
    const { flag, report } = ctx;
    const workerFiles = ctx.pkgFiles('worker/src');
    ctx.checkEnv('worker-no-process-env', workerFiles, envExempt, 'worker 仅限 config.ts / tmp.ts');
    const [chkComp, chkInt, chkSf, , chkServe] = WORKER_RULES.map(ctx.hasRule);
    for (const file of workerFiles) {
      const [dp, s] = [ctx.rel(file), ctx.readStripped(file)];
      const sched = isSched(dp);
      const runComp =
        chkComp &&
        !compRoots.has(dp) &&
        (/\bcreateDb\b/.test(s.replace(/\btype(?:of)?\s+createDb\b/g, '')) ||
          (/\bnew\b/.test(s) && /\bDockerSandboxProvider\b/.test(s)));
      const [runInt, runSf] = [sched && chkInt && /\bsetInterval\b/.test(s), sched && chkSf && /\binFlight\b/.test(s)];
      const runServe =
        chkServe &&
        dp !== pfx('model-proxy.ts') &&
        (/\bBun\b/.test(s) || /['"`]bun['"`]/.test(s)) &&
        /\bserve\b/.test(s);
      if (!runComp && !runInt && !runSf && !runServe) continue;
      const src = ctx.read(file);
      const inFlight = new Map<Binding | string, Map<string, { hasNull: boolean; line?: number }>>();
      const note = (root: Binding | string, key: string, rhs: AstNode, line: number) => {
        const byPath = inFlight.get(root) ?? new Map();
        const e = byPath.get(key) ?? { hasNull: false };
        const u = A.unwrap(rhs);
        if (u?.type === 'Literal' && u.value === null && u.raw === 'null') e.hasNull = true;
        else if (u?.type === 'CallExpression' || u?.type === 'NewExpression')
          e.line = e.line === undefined ? line : Math.min(e.line, line);
        byPath.set(key, e);
        inFlight.set(root, byPath);
      };
      A.walkModule(ctx.parseOxc(file).program, (n, { sc }) => {
        if (runSf && (n.type === 'VariableDeclarator' || n.type === 'AssignmentExpression')) {
          const [lhs, rhs] = n.type === 'VariableDeclarator' ? [n.id, n.init] : [n.left, n.right];
          if (!rhs) return;
          if (lhs.type === 'Identifier' && lhs.name === 'inFlight') {
            const b = A.lookup(sc, 'inFlight');
            if (b) note(b, '', rhs, ctx.lineOf(file, lhs.start));
          } else if (lhs.type === 'MemberExpression' && A.isMember(lhs, 'inFlight')) {
            const { root, key } = receiverId(lhs.object, sc, src);
            note(root, key, rhs, ctx.lineOf(file, lhs.start));
          }
        } else if (n.type === 'CallExpression') {
          if (runComp && matchesTarget(n.callee, sc, 'createDb'))
            flag('worker-single-composition-root', file, n.start, '禁在组合根外调 createDb()');
          if (runInt && A.isUnbound(n.callee, sc, 'setInterval'))
            flag('worker-scheduler-setinterval', file, n.start, '调度器禁调 setInterval');
          if (runServe && A.isBunServeCall(n.callee, sc))
            flag('worker-bun-serve-only-model-proxy', file, n.start, '仅 model-proxy.ts 可调 Bun.serve()');
        } else if (n.type === 'NewExpression' && runComp && matchesTarget(n.callee, sc, 'DockerSandboxProvider'))
          flag('worker-single-composition-root', file, n.start, '禁在组合根外实例化 DockerSandboxProvider');
      });
      if (runSf)
        for (const byPath of inFlight.values())
          for (const { hasNull, line } of byPath.values())
            if (hasNull && line !== undefined)
              report('worker-handrolled-single-flight', `${dp}:${line}: 调度器禁手写 inFlight`);
    }
  },
};
