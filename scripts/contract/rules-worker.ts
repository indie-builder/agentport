import type { Binding, NodePath } from '@babel/traverse';

import { type AstNode, destructuredPropertyPath, resolvePackageRef, staticMemberName } from './ast-utils.js';
import type { ContractContext, RuleModule } from './context.js';

const WORKER_RULES = [
  'worker-single-composition-root',
  'worker-scheduler-setinterval',
  'worker-handrolled-single-flight',
  'worker-no-process-env',
  'worker-bun-serve-only-model-proxy',
] as const;

const envExemptFiles = new Set(['packages/worker/src/config.ts', 'packages/worker/src/tmp.ts']);

const compositionRoots = new Set(['packages/worker/src/index.ts', 'packages/worker/src/maintenance.ts']);
const schedulerExact = new Set([
  'packages/worker/src/data-domains/build.ts',
  'packages/worker/src/data-domains/enrich.ts',
  'packages/worker/src/integrations/deliver.ts',
]);
const isSchedulerFile = (dp: string) =>
  dp.startsWith('packages/worker/src/') &&
  (dp.endsWith('scheduler.ts') || dp.endsWith('reconcile.ts') || schedulerExact.has(dp));

function receiverIdentity(
  ctx: ContractContext,
  path: NodePath<AstNode | null>,
): { root: Binding | string; pathKey: string } {
  const segs: string[] = [];
  let node = ctx.unwrapExpression(path.node);
  while (node?.type === 'MemberExpression' || node?.type === 'OptionalMemberExpression') {
    const name = staticMemberName(node);
    if (name === undefined) return { root: `expr:${path.toString()}`, pathKey: '' };
    segs.unshift(name);
    node = ctx.unwrapExpression(node.object);
  }
  if (node?.type !== 'Identifier') return { root: `expr:${path.toString()}`, pathKey: '' };
  return {
    root: path.scope.getBinding(node.name) ?? `id:${node.name}`,
    pathKey: JSON.stringify(segs),
  };
}

function isModuleNs(ctx: ContractContext, path: NodePath<AstNode | null>, seen = new Set<Binding>()): boolean {
  const u = ctx.unwrapNodePath(path);
  if (!u.node) return false;
  if (u.isImportExpression()) return true;
  if (u.isAwaitExpression()) return isModuleNs(ctx, u.get('argument'), seen);
  if ((u.isCallExpression() || u.isOptionalCallExpression()) && ctx.isUnboundGlobalOrMember(u.get('callee'), 'require'))
    return true;
  if (!u.isIdentifier()) return false;
  const b = u.scope.getBinding(u.node.name);
  if (!b) return false;
  if (
    b.path.isImportNamespaceSpecifier() &&
    b.path.parent.type === 'ImportDeclaration' &&
    b.path.parent.importKind !== 'type'
  )
    return true;
  if (
    b.constant &&
    b.path.isVariableDeclarator() &&
    b.path.get('id').isIdentifier() &&
    b.path.node.init &&
    !seen.has(b)
  ) {
    seen.add(b);
    return isModuleNs(ctx, b.path.get('init'), seen);
  }
  return false;
}

function matchesTarget(
  ctx: ContractContext,
  path: NodePath<AstNode | null>,
  target: string,
  seen = new Set<Binding>(),
): boolean {
  const u = ctx.unwrapNodePath(path);
  if (!u.node) return false;
  if (ctx.isMember(u.node, target)) return true;
  if (!u.isIdentifier()) return false;
  const b = u.scope.getBinding(u.node.name);
  if (!b) return u.node.name === target;
  if (ctx.importedBinding(b)?.name === target || (b.path.isImportDefaultSpecifier() && u.node.name === target))
    return true;
  if (b.constant && b.path.isVariableDeclarator() && b.path.node.init) {
    const init = b.path.get('init');
    if (b.path.get('id').isIdentifier() && !seen.has(b)) {
      seen.add(b);
      return matchesTarget(ctx, init, target, seen);
    }
    if (b.path.get('id').isObjectPattern()) {
      const prop = destructuredPropertyPath(b.path.node.id, b.identifier);
      return prop?.length === 1 && prop[0] === target && isModuleNs(ctx, init);
    }
  }
  return false;
}

function isBunServeCall(ctx: ContractContext, callee: NodePath<AstNode | null>): boolean {
  const calleePath = ctx.unwrapNodePath(callee);
  if (
    (calleePath.isMemberExpression() || calleePath.isOptionalMemberExpression()) &&
    ctx.isMember(calleePath.node, 'serve') &&
    ctx.isUnboundGlobalOrMember(calleePath.get('object'), 'Bun')
  ) {
    return true;
  }
  const ref = resolvePackageRef(calleePath);
  return Boolean(
    ref &&
    ref.source === 'bun' &&
    ((ref.path.length === 1 && ref.path[0] === 'serve') ||
      (ref.path.length === 2 && ref.path[0] === 'default' && ref.path[1] === 'serve')),
  );
}

export const workerRulesModule: RuleModule = {
  rules: WORKER_RULES,
  run(ctx) {
    if (ctx.hasRule('worker-no-process-env')) {
      const files = ctx.workerFiles.filter((f) => !envExemptFiles.has(ctx.rel(f)));
      ctx.checkEnvAccess(files, null, (dp, line, src) =>
        ctx.report(
          'worker-no-process-env',
          `${dp}:${line}: 禁止在 config.ts / tmp.ts 之外直接访问 ${src}.env（通过 packages/worker/src/config.ts 的 Config 注入依赖）`,
        ),
      );
    }
    const [chkComp, chkInt, chkSf, , chkServe] = WORKER_RULES.map((r) => ctx.hasRule(r));
    for (const file of ctx.workerFiles) {
      const dp = ctx.rel(file);
      const needComp = chkComp && !compositionRoots.has(dp);
      const needSched = isSchedulerFile(dp) && (chkInt || chkSf);
      const needServe = chkServe && dp !== 'packages/worker/src/model-proxy.ts';
      if (!needComp && !needSched && !needServe) continue;

      const stripped = ctx.readStripped(file);
      const runComp =
        needComp &&
        (/\bcreateDb\b/.test(stripped.replace(/\btype(?:of)?\s+createDb\b/g, '')) ||
          (/\bnew\b/.test(stripped) && /\bDockerSandboxProvider\b/.test(stripped)));
      const runInt = needSched && chkInt && /\bsetInterval\b/.test(stripped);
      const runSf = needSched && chkSf && /\binFlight\b/.test(stripped);
      const runServe =
        needServe && (/\bBun\b/.test(stripped) || /['"`]bun['"`]/.test(stripped)) && /\bserve\b/.test(stripped);
      if (!runComp && !runInt && !runSf && !runServe) continue;

      const inFlight = new Map<Binding | string, Map<string, { hasNull: boolean; nonNullLine?: number }>>();
      const note = (root: Binding | string, pathKey: string, rhs: AstNode, line: number) => {
        const byPath = inFlight.get(root) ?? new Map();
        const entry = byPath.get(pathKey) ?? { hasNull: false };
        const t = ctx.unwrapExpression(rhs)?.type;
        if (t === 'NullLiteral') entry.hasNull = true;
        else if (t === 'CallExpression' || t === 'OptionalCallExpression' || t === 'NewExpression') {
          entry.nonNullLine = entry.nonNullLine === undefined ? line : Math.min(entry.nonNullLine, line);
        }
        byPath.set(pathKey, entry);
        inFlight.set(root, byPath);
      };

      ctx.readModule(file).program.traverse({
        'VariableDeclarator|AssignmentExpression'(path) {
          if (!runSf) return;
          if (path.isVariableDeclarator()) {
            const id = path.node.id;
            if (id.type !== 'Identifier' || id.name !== 'inFlight') return;
            const b = path.scope.getBinding('inFlight');
            if (!b) return;
            if (path.node.init) note(b, '', path.node.init, id.loc?.start.line ?? 0);
            for (const v of b.constantViolations) {
              if (v.isAssignmentExpression() && v.node.left.type === 'Identifier' && v.node.left.name === 'inFlight') {
                note(b, '', v.node.right, v.node.left.loc?.start.line ?? 0);
              }
            }
            return;
          }
          if (!ctx.isMember(path.node.left, 'inFlight')) return;
          const leftObj = path.get('left.object');
          if (!leftObj || Array.isArray(leftObj)) return;
          const { root, pathKey } = receiverIdentity(ctx, leftObj);
          note(root, pathKey, path.node.right, path.node.left.loc?.start.line ?? 0);
        },
        'CallExpression|OptionalCallExpression'(path) {
          const line = path.node.loc?.start.line ?? 0;
          if (runComp && matchesTarget(ctx, path.get('callee'), 'createDb')) {
            ctx.report(
              'worker-single-composition-root',
              `${dp}:${line}: 禁止在组合根（index.ts / maintenance.ts）之外调用 createDb()（通过依赖注入传入 db）`,
            );
          }
          if (runInt && ctx.isUnboundGlobalOrMember(path.get('callee'), 'setInterval')) {
            ctx.report(
              'worker-scheduler-setinterval',
              `${dp}:${line}: 调度器直接调用 setInterval（改用 packages/worker/src/interval-ticker.ts 的 startIntervalTicker 管理定时与关停，双入口 sync 通过 packages/worker/src/scheduling/single-flight.ts 的 startSingleFlight 共用单飞守卫）`,
            );
          }
          if (runServe && isBunServeCall(ctx, path.get('callee'))) {
            ctx.report(
              'worker-bun-serve-only-model-proxy',
              `${dp}:${line}: worker 禁止在 model-proxy.ts 之外调用 Bun.serve()（仅 packages/worker/src/model-proxy.ts 允许起本地模型代理服务）`,
            );
          }
        },
        NewExpression(path) {
          if (runComp && matchesTarget(ctx, path.get('callee'), 'DockerSandboxProvider')) {
            ctx.report(
              'worker-single-composition-root',
              `${dp}:${path.node.loc?.start.line ?? 0}: 禁止在组合根（index.ts / maintenance.ts）之外实例化 new DockerSandboxProvider()（通过依赖注入传入 sandbox provider）`,
            );
          }
        },
      });

      if (runSf) {
        for (const byPath of inFlight.values()) {
          for (const { hasNull, nonNullLine } of byPath.values()) {
            if (hasNull && nonNullLine !== undefined) {
              ctx.report(
                'worker-handrolled-single-flight',
                `${dp}:${nonNullLine}: 调度器手写 inFlight（改用 packages/worker/src/scheduling/single-flight.ts 的 startSingleFlight，对应 formal/scheduler-sync/SchedulerSync.tla 的单飞守卫 InFlight = {}）`,
              );
            }
          }
        }
      }
    }
  },
};
