import { createContractContext, type RuleModule } from './context.js';
import { apiRulesModule } from './rules-api.js';
import { boundariesRulesModule } from './rules-boundaries.js';
import { dbRulesModule } from './rules-db.js';
import { manifestsRulesModule } from './rules-manifests.js';
import { webRulesModule } from './rules-web.js';
import { workerRulesModule } from './rules-worker.js';

const RULE_MODULES: readonly RuleModule[] = [
  webRulesModule,
  boundariesRulesModule,
  apiRulesModule,
  dbRulesModule,
  workerRulesModule,
  manifestsRulesModule,
];
const CONTRACT_RULE_IDS = RULE_MODULES.flatMap((m) => m.rules).sort();
const CONTRACT_RULE_SET = new Set<string>(CONTRACT_RULE_IDS);

function parseRuleList(raw: string): { ok: true; ids: string[] } | { ok: false; error: string } {
  const parts = raw.split(',').map((p) => p.trim());
  if (!parts.length || parts.some((p) => !p))
    return { ok: false, error: `无效的 --rule 参数值: ${JSON.stringify(raw)}` };
  for (const id of parts) {
    if (!CONTRACT_RULE_SET.has(id))
      return { ok: false, error: `未知契约规则 ID: ${id}（使用 --list-rules 查看全部规则）` };
  }
  return { ok: true, ids: parts };
}

export function runContractCli(argv: readonly string[]): number {
  let listRules = false;
  const rules: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '--list-rules') listRules = true;
    else if (arg === '--rule' || arg.startsWith('--rule=')) {
      const val = arg === '--rule' ? argv[++i] : arg.slice('--rule='.length);
      if (val === undefined) {
        console.error('--rule 缺少规则 ID 参数');
        return 1;
      }
      const parsed = parseRuleList(val);
      if (!parsed.ok) {
        console.error(parsed.error);
        return 1;
      }
      rules.push(...parsed.ids);
    } else {
      console.error(`未知参数: ${arg}`);
      return 1;
    }
  }
  if (listRules) {
    console.log(CONTRACT_RULE_IDS.join('\n'));
    return 0;
  }
  const active = rules.length ? new Set(rules) : null;
  const ctx = createContractContext(process.cwd(), active);
  for (const mod of RULE_MODULES) {
    if (!active || mod.rules.some((r) => active.has(r))) mod.run(ctx);
  }
  if (ctx.problems.length) {
    console.error(ctx.problems.join('\n'));
    return 1;
  }
  console.log('project contract OK');
  return 0;
}
