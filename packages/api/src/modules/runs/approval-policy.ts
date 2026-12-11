import { decryptSecrets, evaluateToolApproval, fail, outboundAuthDigest } from '@agentport/core';
import { type DbHandle, repo, type Transaction } from '@agentport/db';
import * as S from '@agentport/shared';

import type { RequestContext as Ctx } from '../../http/context.js';
import { isRunCancelRequested } from '../../queue/producer.js';

type ToolDef = Pick<S.ApiTool, 'id' | 'name' | 'method' | 'pathTemplate' | 'approvalMode' | 'paramsIn'>;
type ApprovalTool = ToolDef & { baseUrl: string; authDigest: string };
const runs = repo.runs;
const TKEYS = ['id', 'method', 'pathTemplate', 'approvalMode', 'paramsIn'] as const;
const sameTool = (a: ToolDef, b: ToolDef) => TKEYS.every((k) => a[k] === b[k]);

const SENSITIVE_KEY =
  /token|secret|password|passwd|passphrase|pwd|credentials?|authorization|cookie|signature|dsn|connection[-_]?string|api[-_]?key|access[-_]?key|private[-_]?key|(?<![a-z0-9])auth(?![a-z0-9])|(?<![a-z0-9])key(?![a-z0-9])/i;
const CRED_VAL =
  /\bbearer\s+\S+|(?<![a-z0-9])sk-[a-z0-9_-]+|(?<![a-z0-9])gh[pousr]_[a-z0-9_]+|(?<![a-z0-9])akia[0-9a-z]{16}(?![a-z0-9])|[a-z][a-z0-9+.-]{0,31}:\/\/[^/\s:@]+:[^/\s@]+@|-----BEGIN[^-]{0,64}PRIVATE KEY-----|(?<![a-z0-9])xox[abpsr]-[a-z0-9-]+|(?<![a-z0-9])eyj[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+/i;
const [MAX_SCAN, MAX_DEPTH, MAX_ITEMS, MAX_STR, MAX_JSON, RESERVE] = [4096, 3, 8, 200, 2048, 24];
const [REDACTED, OMITTED] = ['[已脱敏]', '[已省略]'];
type Budget = { rem: number; stop: boolean };
const take = (b: Budget, n: number) =>
  b.stop || b.rem - n < RESERVE ? ((b.stop = true), false) : ((b.rem -= n), true);
const takeJson = (b: Budget, v: unknown, ex = 1) => take(b, JSON.stringify(v).length + ex);
const more = (b: Budget, left: number) => (b.stop ? OMITTED : `[还有 ${left} 项]`);
function sumVal(v: unknown, d: number, b: Budget): unknown {
  if (typeof v === 'string') {
    const s = CRED_VAL.test(v.slice(0, MAX_SCAN)) ? REDACTED : v.length > MAX_STR ? `${v.slice(0, MAX_STR)}…` : v;
    return takeJson(b, s) ? s : OMITTED;
  }
  if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
    const s = typeof v === 'number' && !Number.isFinite(v) ? null : v;
    return take(b, String(s).length + 1) ? s : OMITTED;
  }
  if (typeof v !== 'object') return null;
  if (!Array.isArray(v)) return sumRec(v as Record<string, unknown>, d, b);
  if (d > MAX_DEPTH) return takeJson(b, OMITTED, 2) ? [OMITTED] : [];
  const out: unknown[] = [];
  for (let i = 0; i < Math.min(v.length, MAX_ITEMS) && take(b, 2); i += 1) out.push(sumVal(v[i], d + 1, b));
  if (out.length < v.length) {
    const m = more(b, v.length - out.length);
    if (takeJson(b, m, 2)) out.push(m);
  }
  return out;
}
function sumRec(v: Record<string, unknown>, d: number, b: Budget): Record<string, unknown> {
  if (d > MAX_DEPTH) return takeJson(b, OMITTED, 7) ? { '…': OMITTED } : {};
  const [out, entries]: [Record<string, unknown>, [string, unknown][]] = [{}, Object.entries(v)];
  let n = 0;
  for (const [k, item] of entries) {
    if (n >= MAX_ITEMS || !take(b, k.length + 6)) break;
    out[k] = SENSITIVE_KEY.test(k) ? (take(b, REDACTED.length + 2), REDACTED) : sumVal(item, d + 1, b);
    n += 1;
  }
  if (n < entries.length) {
    const m = more(b, entries.length - n);
    if (takeJson(b, m, 7)) out['…'] = m;
  }
  return out;
}
export const summarizeToolArguments = (args: Record<string, unknown>) =>
  Object.keys(args).length === 0 ? null : sumRec(args, 1, { rem: MAX_JSON, stop: false });

export function createApprovalEvaluator(p: { db: DbHandle; runId: string; serverId: string; secretKey: string }) {
  const { db, runId, serverId, secretKey } = p;
  return async (tool: ToolDef, baseUrl?: string, approvalId?: string) => {
    const dec = await db.transaction(async (tx) => {
      const run = await runs.lockRunForApproval(tx, runId);
      if (!run || !S.isActiveRunStatus(run.status)) return null;
      const cur = await getRunApprovalTool(tx, runId, serverId, tool.name, secretKey);
      if (!cur || (baseUrl !== undefined && cur.baseUrl !== baseUrl)) {
        await runs.supersedeMismatchedApprovals(tx, { runId, serverId, toolName: tool.name, decisionHash: null });
        return null;
      }
      const ev = await evaluateLockedApproval(tx, runId, serverId, cur, approvalId);
      return sameTool(cur, tool) ? ev : null;
    });
    return dec ?? fail('FORBIDDEN', '无法确认运行发起者的工具审批身份');
  };
}
export async function evaluateLockedApproval(
  tx: Transaction,
  runId: string,
  serverId: string,
  t: ApprovalTool,
  approvalId?: string,
) {
  const scope = { runId, serverId, toolName: t.name };
  const sub = (await runs.isRunBoundToServer(tx, runId, serverId)) ? await runs.getRunApprovalSubject(tx, runId) : null;
  if (!sub) {
    await runs.supersedeMismatchedApprovals(tx, { ...scope, decisionHash: null });
    return null;
  }
  const { id: toolId, method, pathTemplate, baseUrl, paramsIn, authDigest } = t;
  const sel = { serverId, agentId: sub.agentId, toolId, method, pathTemplate };
  const rules = await repo.security.listEnabledToolPoliciesForTool(tx, sel);
  const mode = S.apiToolApprovalModeSchema.parse(t.approvalMode);
  const dec = evaluateToolApproval(mode, rules, { ...sel, baseUrl, paramsIn, authDigest, roles: sub.roles });
  const key = { ...scope, decisionHash: dec.decisionHash };
  await runs.supersedeMismatchedApprovals(tx, key);
  const byId = async () => {
    const r = await runs.getApprovalById(tx, { ...scope, approvalId: approvalId ?? '' });
    return r && !r.supersededAt && r.decisionHash === dec.decisionHash ? r : null;
  };
  const approval =
    dec.effectiveMode !== 'ask'
      ? null
      : approvalId === undefined
        ? await runs.getCurrentApproval(tx, key)
        : await byId();
  return {
    ...dec,
    matchedRuleIds: dec.matchedRules.map((r) => r.id),
    approved: approval?.approvedAt != null,
    approval,
  };
}
export async function getRunApprovalTool(
  db: DbHandle,
  runId: string,
  serverId: string,
  toolName: string,
  secretKey: string,
): Promise<ApprovalTool | null> {
  const snap = await runs.getRunServerSnapshot(db, runId, serverId);
  if (snap && snap.kind !== 'generated') return null;
  const [srv, cur] = await Promise.all([
    repo.servers.getServer(db, serverId),
    repo.servers.getApiToolByName(db, serverId, toolName),
  ]);
  if (srv?.kind !== 'generated' || !cur?.enabled) return null;
  const targetSrv = snap ?? srv;
  const headers = targetSrv.secretsEncrypted ? await decryptSecrets(targetSrv.secretsEncrypted, secretKey) : {};
  const method = S.toolApprovalMethodSchema.parse(cur.method);
  const approvalMode = S.apiToolApprovalModeSchema.parse(cur.approvalMode);
  const paramsIn = S.apiToolParamsInSchema.parse(cur.paramsIn);
  const baseUrl = typeof targetSrv.config.baseUrl === 'string' ? targetSrv.config.baseUrl : '';
  const { id, name, pathTemplate } = cur;
  const tool: ApprovalTool = {
    id,
    name,
    method,
    pathTemplate,
    approvalMode,
    paramsIn,
    baseUrl,
    authDigest: outboundAuthDigest(headers),
  };
  if (snap?.tools === undefined) return tool;
  const st = snap.tools.find((t) => t.enabled && t.name === toolName);
  return st && sameTool(st, tool) ? tool : null;
}
export function recheckRunApproval(log: Ctx['log'], secretKey: string): repo.runs.RecheckApproval {
  return async (db, { runId, serverId, toolName }) => {
    try {
      if (await isRunCancelRequested(runId)) return null;
      const t = await getRunApprovalTool(db, runId, serverId, toolName, secretKey);
      const dec = t && (await evaluateLockedApproval(db, runId, serverId, t));
      return dec?.effectiveMode === 'ask' ? dec.decisionHash : null;
    } catch (err) {
      log.warn({ err, runId, serverId, toolName }, 'tool approval decision recheck failed');
      return null;
    }
  };
}
type DenialIn = {
  runId: string | null;
  serverId: string;
  toolName: string;
  args?: Record<string, unknown>;
  matchedRuleIds?: readonly string[];
};
export async function auditToolPolicyDenial(c: Pick<Ctx, 'db' | 'log'>, a: DenialIn) {
  const input = { toolName: a.toolName, runId: a.runId, ...(a.args && { args: summarizeToolArguments(a.args) }) };
  const det = a.matchedRuleIds?.length ? { detail: { matchedRuleIds: JSON.stringify(a.matchedRuleIds) } } : {};
  await repo.audit.writeAudit(c.db, c.log, {
    action: 'mcp.tool.denied',
    target: a.serverId,
    input,
    status: 'denied',
    ...det,
  });
}
