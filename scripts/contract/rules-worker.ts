import traverse, { type Binding, type NodePath } from '@babel/traverse';
import {
  type AstNode,
  importedBinding,
  isMember,
  isUnboundGlobalOrMember,
  resolvePackageRef,
  staticMemberName,
  unwrapExpression,
  unwrapNodePath,
} from './ast-utils.js';
import type { RuleModule } from './context.js';

const WORKER_RULES = [
  'worker-single-composition-root',
  'worker-scheduler-setinterval',
  'worker-handrolled-single-flight',
] as const;

const workerCompositionRoots = new Set([
  'packages/worker/src/index.ts',
  'packages/worker/src/maintenance.ts',
]);

const isSchedulerFile = (displayPath: string): boolean =>
  displayPath.startsWith('packages/worker/src/') &&
  (displayPath.endsWith('scheduler.ts') ||
    displayPath.endsWith('reconcile.ts') ||
    displayPath === 'packages/worker/src/data-domains/build.ts' ||
    displayPath === 'packages/worker/src/data-domains/enrich.ts' ||
    displayPath === 'packages/worker/src/integrations/deliver.ts');

function receiverIdentity(path: NodePath<AstNode | null>): {
  root: Binding | string;
  pathKey: string;
} {
  const segments: string[] = [];
  let node = unwrapExpression(path.node);
  while (node?.type === 'MemberExpression' || node?.type === 'OptionalMemberExpression') {
    const name = staticMemberName(node);
    if (name === undefined) return { root: `expr:${path.toString()}`, pathKey: '' };
    segments.unshift(name);
    node = unwrapExpression(node.object);
  }
  if (node?.type !== 'Identifier') return { root: `expr:${path.toString()}`, pathKey: '' };
  return {
    root: path.scope.getBinding(node.name) ?? `id:${node.name}`,
    pathKey: JSON.stringify(segments),
  };
}

function matchesCompositionTarget(
  path: NodePath<AstNode | null>,
  targetName: string,
  seen: Set<Binding> = new Set(),
): boolean {
  const u = unwrapNodePath(path);
  if (u.node === null) return false;
  if (isMember(u.node, targetName)) return true;
  if (resolvePackageRef(u)?.path.at(-1) === targetName) return true;
  if (!u.isIdentifier()) return false;
  const binding = u.scope.getBinding(u.node.name);
  if (!binding) return u.node.name === targetName;
  if (importedBinding(binding)?.name === targetName) return true;
  if (binding.path.isImportDefaultSpecifier() && u.node.name === targetName) return true;
  if (
    binding.constant &&
    binding.path.isVariableDeclarator() &&
    binding.path.get('id').isIdentifier() &&
    binding.path.node.init &&
    !seen.has(binding)
  ) {
    seen.add(binding);
    return matchesCompositionTarget(binding.path.get('init'), targetName, seen);
  }
  return false;
}

export const workerRulesModule: RuleModule = {
  rules: WORKER_RULES,
  run(ctx) {
    const checkComposition = ctx.hasRule('worker-single-composition-root');
    const checkSetInterval = ctx.hasRule('worker-scheduler-setinterval');
    const checkSingleFlight = ctx.hasRule('worker-handrolled-single-flight');

    for (const file of ctx.workerFiles) {
      const displayPath = ctx.rel(file);
      const needComposition = checkComposition && !workerCompositionRoots.has(displayPath);
      const needScheduler = isSchedulerFile(displayPath) && (checkSetInterval || checkSingleFlight);
      if (!needComposition && !needScheduler) continue;

      const inFlight = new Map<
        Binding | string,
        Map<string, { hasNull: boolean; nonNullLine: number | undefined }>
      >();
      const noteInFlight = (
        root: Binding | string,
        pathKey: string,
        rhs: AstNode,
        line: number,
      ) => {
        const byPath = inFlight.get(root) ?? new Map();
        const entry = byPath.get(pathKey) ?? { hasNull: false, nonNullLine: undefined };
        const rhsType = unwrapExpression(rhs)?.type;
        if (rhsType === 'NullLiteral') entry.hasNull = true;
        else if (
          rhsType === 'CallExpression' ||
          rhsType === 'OptionalCallExpression' ||
          rhsType === 'NewExpression'
        ) {
          entry.nonNullLine =
            entry.nonNullLine === undefined ? line : Math.min(entry.nonNullLine, line);
        }
        byPath.set(pathKey, entry);
        inFlight.set(root, byPath);
      };

      traverse(ctx.readModule(file).ast, {
        'VariableDeclarator|AssignmentExpression'(path) {
          if (!needScheduler || !checkSingleFlight) return;
          if (path.isVariableDeclarator()) {
            const id = path.node.id;
            if (id.type !== 'Identifier' || id.name !== 'inFlight') return;
            const binding = path.scope.getBinding('inFlight');
            if (!binding) return;
            if (path.node.init) noteInFlight(binding, '', path.node.init, id.loc?.start.line ?? 0);
            for (const v of binding.constantViolations) {
              if (
                v.isAssignmentExpression() &&
                v.node.left.type === 'Identifier' &&
                v.node.left.name === 'inFlight'
              ) {
                noteInFlight(binding, '', v.node.right, v.node.left.loc?.start.line ?? 0);
              }
            }
            return;
          }
          if (!isMember(path.node.left, 'inFlight')) return;
          const leftObj = path.get('left.object');
          if (!leftObj || Array.isArray(leftObj)) return;
          const { root, pathKey } = receiverIdentity(leftObj);
          noteInFlight(root, pathKey, path.node.right, path.node.left.loc?.start.line ?? 0);
        },
        'CallExpression|OptionalCallExpression'(path) {
          const line = path.node.loc?.start.line ?? 0;
          if (needComposition && matchesCompositionTarget(path.get('callee'), 'createDb')) {
            ctx.report(
              'worker-single-composition-root',
              `${displayPath}:${line}: 禁止在组合根（index.ts / maintenance.ts）之外调用 createDb()（通过依赖注入传入 db）`,
            );
          }
          if (
            needScheduler &&
            checkSetInterval &&
            isUnboundGlobalOrMember(path.get('callee'), 'setInterval')
          ) {
            ctx.report(
              'worker-scheduler-setinterval',
              `${displayPath}:${line}: 调度器直接调用 setInterval（改用 packages/worker/src/interval-ticker.ts 的 startIntervalTicker 管理定时与关停，双入口 sync 通过 packages/worker/src/scheduling/single-flight.ts 的 startSingleFlight 共用单飞守卫）`,
            );
          }
        },
        NewExpression(path) {
          if (
            needComposition &&
            matchesCompositionTarget(path.get('callee'), 'DockerSandboxProvider')
          ) {
            ctx.report(
              'worker-single-composition-root',
              `${displayPath}:${path.node.loc?.start.line ?? 0}: 禁止在组合根（index.ts / maintenance.ts）之外实例化 new DockerSandboxProvider()（通过依赖注入传入 sandbox provider）`,
            );
          }
        },
      });

      if (needScheduler && checkSingleFlight) {
        for (const byPath of inFlight.values()) {
          for (const { hasNull, nonNullLine } of byPath.values()) {
            if (!hasNull || nonNullLine === undefined) continue;
            ctx.report(
              'worker-handrolled-single-flight',
              `${displayPath}:${nonNullLine}: 调度器手写 inFlight（改用 packages/worker/src/scheduling/single-flight.ts 的 startSingleFlight，对应 formal/scheduler-sync/SchedulerSync.tla 的单飞守卫 InFlight = {}）`,
            );
          }
        }
      }
    }
  },
};
