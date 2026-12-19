import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { type Node as AstNode, parseSync, Visitor } from 'oxc-parser';

const DIRECT = new Set(['report', 'flag', 'checkEnv']);
const TABLES = new Set(['importRules', 'regexRules']);
const propOf = (n: AstNode | null | undefined) =>
  n?.type === 'MemberExpression' && !n.computed && n.property.type === 'Identifier' ? n.property.name : undefined;

if (process.argv[2] === '--rule-ids') {
  const ids = new Set<string>();
  const dir = join(dirname(import.meta.path), 'contract');
  const files = existsSync(dir)
    ? readdirSync(dir).flatMap((f) => (/^rules-.*\.ts$/.test(f) ? [join(dir, f)] : []))
    : [];
  for (const file of [import.meta.path, ...files]) {
    const src = readFileSync(file, 'utf8');
    function fail(msg: string, off: number): never {
      throw new Error(`${msg}（第 ${src.slice(0, off).split('\n').length} 行）`);
    }
    const addId = (node: AstNode | null | undefined, label: string, off: number) => {
      if (node?.type !== 'Literal' || typeof node.value !== 'string') fail(`${label} 缺少静态规则 ID`, off);
      ids.add(node.value);
    };
    new Visitor({
      CallExpression(n) {
        const [c, prop] = [n.callee, propOf(n.callee)];
        const name = c.type === 'Identifier' ? c.name : prop;
        if (name && DIRECT.has(name)) addId(n.arguments[0], name, n.start);
        else if (name && TABLES.has(name)) {
          const arr = n.arguments[0];
          if (arr?.type !== 'ArrayExpression') fail(`${name} 缺少静态规则表`, n.start);
          for (const el of arr.elements) {
            if (el?.type !== 'ArrayExpression') fail(`${name} 规则项须为静态元组`, n.start);
            addId(el.elements[0], name, el.start);
          }
        } else if (
          prop === 'push' &&
          c.type === 'MemberExpression' &&
          ((c.object.type === 'Identifier' && c.object.name === 'problems') || propOf(c.object) === 'problems')
        )
          fail('请通过 report 添加诊断', n.start);
      },
    }).visit(parseSync(file, src, { sourceType: 'module', lang: file.endsWith('.ts') ? 'ts' : 'js' }).program);
  }
  console.log(JSON.stringify([...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))));
  process.exit(0);
}
const { runContractCli } = await import('./contract/index.js');
process.exit(runContractCli(process.argv.slice(2)));
