import { decryptSecrets, evaluateToolApproval, fail, outboundAuthDigest } from '@agentport/core';
import { type DbHandle, repo, type Transaction } from '@agentport/db';
import * as S from '@agentport/shared';

import type { RequestContext as Ctx } from '../../http/context.js';
import { isRunCancelRequested } from '../../queue/producer.js';
import { summarizeToolArguments } from './tool-arguments.js';

type ToolDef = Pick<S.ApiTool, 'id' | 'name' | 'method' | 'pathTemplate' | 'approvalMode' | 'paramsIn'>;
type ApprovalTool = ToolDef & { baseUrl: string; authDigest: string };
const runs = repo.runs;
const TKEYS = ['id', 'method', 'pathTemplate', 'approvalMode', 'paramsIn'] as const;
const sameTool = (a: ToolDef, b: ToolDef) => TKEYS.every((k) => a[k] === b[k]);

export function createApprovalEvaluator(p: { db: DbHandle; runId: string; serverId: string; secretKey: string }) {
  const { db, runId, serverId, secretKey } = p;
  return async (tool: ToolDef, baseUrl?: string, approvalId?: string) => {
    const dec = await db.transaction(async (tx) => {
      const run = await runs.lockRunForApproval(tx, runId);
      if (!run || !S.isActiveRunStatus(run.status)) return null;
      const cur = await getRunApprovalTool(tx, runId, serverId, tool.name, secretKey);
      if (!cur || (baseUrl !== undefined && cur.baseUrl !== baseUrl)) {
        const sc = { runId, serverId, toolName: tool.name, decisionHash: null };
        await runs.supersedeMismatchedApprovals(tx, sc);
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
  const bound = await runs.isRunBoundToServer(tx, runId, serverId);
  const sub = bound ? await runs.getRunApprovalSubject(tx, runId) : null;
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
  const matchedRuleIds = dec.matchedRules.map((r) => r.id);
  return { ...dec, matchedRuleIds, approved: approval?.approvedAt != null, approval };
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
  const p = [repo.servers.getServer(db, serverId), repo.servers.getApiToolByName(db, serverId, toolName)] as const;
  const [srv, cur] = await Promise.all(p);
  if (srv?.kind !== 'generated' || !cur?.enabled) return null;
  const targetSrv = snap ?? srv;
  const rawBase = targetSrv.config.baseUrl;
  const headers = targetSrv.secretsEncrypted ? await decryptSecrets(targetSrv.secretsEncrypted, secretKey) : {};
  const authDigest = outboundAuthDigest(headers);
  const method = S.toolApprovalMethodSchema.parse(cur.method);
  const approvalMode = S.apiToolApprovalModeSchema.parse(cur.approvalMode);
  const paramsIn = S.apiToolParamsInSchema.parse(cur.paramsIn);
  const baseUrl = typeof rawBase === 'string' ? rawBase : '';
  const { id, name, pathTemplate } = cur;
  const tool: ApprovalTool = { id, name, method, pathTemplate, approvalMode, paramsIn, baseUrl, authDigest };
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
  const args = a.args ? { args: summarizeToolArguments(a.args) } : {};
  const input = { toolName: a.toolName, runId: a.runId, ...args };
  const ids = a.matchedRuleIds;
  const det = ids?.length ? { detail: { matchedRuleIds: JSON.stringify(ids) } } : {};
  const b = { action: 'mcp.tool.denied', target: a.serverId, input, status: 'denied' as const };
  await repo.audit.writeAudit(c.db, c.log, { ...b, ...det });
}
