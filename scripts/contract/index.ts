import { ContractContext, type RuleModule } from './context.js';
import { apiMod } from './rules-api.js';
import { boundariesMod } from './rules-boundaries.js';
import { dbMod } from './rules-db.js';
import { manifestsMod } from './rules-manifests.js';
import { webMod } from './rules-web.js';
import { workerMod } from './rules-worker.js';

const MODS: readonly RuleModule[] = [webMod, boundariesMod, apiMod, dbMod, workerMod, manifestsMod];
const IDS = MODS.flatMap((m) => m.rules).sort();
const ID_SET = new Set<string>(IDS);

export function runContractCli(argv: readonly string[]): number {
  let list = false;
  const rules: string[] = [];
  const fail = (m: string) => {
    console.error(m);
    return 1;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === undefined) continue;
    if (a === '--list-rules') list = true;
    else if (a === '--rule' || a.startsWith('--rule=')) {
      const raw = a === '--rule' ? argv[++i] : a.slice(7);
      if (raw === undefined) return fail('--rule 缺少规则 ID 参数');
      const parts = raw.split(',').map((p) => p.trim());
      if (!parts.length || parts.some((p) => !p)) return fail(`无效的 --rule 参数值: ${JSON.stringify(raw)}`);
      const bad = parts.find((id) => !ID_SET.has(id));
      if (bad) return fail(`未知契约规则 ID: ${bad}（使用 --list-rules 查看全部规则）`);
      rules.push(...parts);
    } else return fail(`未知参数: ${a}`);
  }
  if (list) {
    console.log(IDS.join('\n'));
    return 0;
  }
  const active = rules.length ? new Set(rules) : null;
  const ctx = new ContractContext(process.cwd(), active);
  for (const m of MODS) if (!active || m.rules.some((r) => active.has(r))) m.run(ctx);
  if (ctx.problems.length) return fail(ctx.problems.join('\n'));
  console.log('project contract OK');
  return 0;
}
