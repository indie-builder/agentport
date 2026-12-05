import { securityContract } from '@agentport/contract/security';
import { fail } from '@agentport/core';
import { repo } from '@agentport/db';
import { requireUser } from '../../http/access.js';
import { domainAudit } from '../../http/audit.js';
import { actorOf, type RequestContext as Ctx } from '../../http/context.js';
import { routerFor } from '../../http/orpc.js';
import { cursorOption, isoPage, mapPage } from '../../http/pagination.js';
import { isoDates, omitIso, pickIso } from '../../lib/iso.js';

const sec = repo.security;
const os = routerFor(securityContract);
const audit = domainAudit('security');
const POL_NF = '内容策略不存在';
const TOOL_NF = '审批策略不存在';
const T1 = ['id', 'serverId', 'agentId', 'toolId', 'role', 'httpMethod'] as const;
const T_KS = [...T1, 'approvalMode', 'enabled', 'version'] as const;
const M_KS = ['matchType', 'direction', 'action'] as const;
const uid = (c: Ctx) => requireUser(c).businessId;
const must = <T>(v: T | null, m: string): T => v ?? fail('NOT_FOUND', m);
type PgQ = { limit: number; cursor?: string | undefined };
const pg = (q: PgQ) => ({ limit: q.limit, ...cursorOption(q.cursor) });
const toPol = (r: repo.security.ContentPolicyRow) => omitIso(r, ['createdBy']);
const toEvt = (r: repo.security.PolicyEventRow) => omitIso(r, ['matchDigest']);
const serT = (r: repo.security.ToolApprovalPolicyRow) => JSON.stringify(pickIso(r, T_KS));
const audT = (c: Ctx, act: string, target: string, d: Record<string, unknown>) => {
  const a1 = { actor: actorOf(c), action: `security.tool_policy.${act}`, target };
  const a2 = { detail: { policyId: target, ...d }, status: 'ok' as const, requestId: c.requestId };
  return repo.audit.writeAudit(c.db, c.log, { ...a1, ...a2 });
};
const savePol = async (c: Ctx, act: string, r: repo.security.ContentPolicyRow) => {
  await audit(c, act, r.id, pickIso(r, M_KS));
  return toPol(r);
};
type Sel = Record<'serverId' | 'toolId' | 'agentId' | 'role', string | null>;
async function checkSel(c: Ctx, s: Sel) {
  const bad: (m: string, f: string) => never = (m, f) =>
    fail('INVALID_INPUT', m, { path: `/body/${f}` });
  if (s.serverId && (await repo.servers.getServer(c.db, s.serverId))?.kind !== 'generated')
    bad('审批策略只能绑定生成的连接器', 'serverId');
  if (s.toolId !== null) {
    if (s.serverId === null) bad('指定工具时必须同时指定连接器', 'toolId');
    if ((await repo.servers.getApiTool(c.db, s.toolId))?.serverId !== s.serverId)
      bad('工具不属于该连接器', 'toolId');
  }
  if (s.agentId && !(await repo.agents.getAgent(c.db, s.agentId))) bad('专家不存在', 'agentId');
  if (s.role?.startsWith('platform:') && !(await repo.access.roleExists(c.db, s.role.slice(9))))
    bad('角色不存在', 'role');
}

export const securityRouter = os.router({
  policies: {
    list: os.policies.list.handler(async ({ context: c }) =>
      (await sec.listContentPolicies(c.db)).map(toPol),
    ),
    create: os.policies.create.handler(async ({ input: i, context: c }) =>
      savePol(c, 'policy.created', await sec.createContentPolicy(c.db, i.body, uid(c))),
    ),
    update: os.policies.update.handler(async ({ input: i, context: c }) => {
      const r = must(await sec.updateContentPolicy(c.db, i.params.id, i.body), POL_NF);
      return savePol(c, 'policy.updated', r);
    }),
    remove: os.policies.remove.handler(async ({ input: i, context: c }) => {
      if (!(await sec.deleteContentPolicy(c.db, i.params.id))) fail('NOT_FOUND', POL_NF);
      await audit(c, 'policy.deleted', i.params.id);
    }),
  },
  events: {
    list: os.events.list.handler(async ({ input: { query: q }, context: c }) => {
      const sk = q.sourceKind !== undefined ? { sourceKind: q.sourceKind } : {};
      const ac = q.action !== undefined ? { action: q.action } : {};
      return mapPage(await sec.listPolicyEvents(c.db, { ...pg(q), ...sk, ...ac }), toEvt);
    }),
  },
  approvals: {
    list: os.approvals.list.handler(async ({ input: { query: q }, context: c }) =>
      isoPage(await sec.listPolicyApprovals(c.db, { status: q.status, ...pg(q) })),
    ),
    decide: os.approvals.decide.handler(async ({ input: i, context: c }) => {
      const { decision, note } = i.body;
      const nO = note !== undefined ? { note } : {};
      const req = { id: i.params.id, decision, decidedBy: uid(c), ...nO };
      const row = await c.db.transaction(async (tx) => {
        const a = await sec.decidePolicyApproval(tx, req);
        if (!a) return null;
        const a1 = { actor: actorOf(c), action: 'security.approval.decided', target: a.id };
        const a2 = { input: { decision }, status: 'ok' as const, requestId: c.requestId };
        await repo.audit.writeAuditInTx(tx, { ...a1, ...a2 });
        return a;
      });
      if (!row) fail('CONFLICT', '审批已处理或已过期');
      const title = decision === 'approve' ? '内容外发已批准' : '内容外发已驳回';
      const body = `策略「${row.policyName}」的审批已处理`;
      const n1 = { businessId: row.requestedBy, kind: 'policy_approval' as const, title, body };
      const sourceId = `policy-approval-decision:${row.id}`;
      const n2 = { link: '/security?tab=approvals', sourceId };
      await repo.notifications.createNotification(c.db, { ...n1, ...n2 });
      return isoDates(row);
    }),
  },
  violations: {
    list: os.violations.list.handler(async ({ input: { query: q }, context: c }) => {
      const st = q.status !== undefined ? { status: q.status } : {};
      return isoPage(await sec.listViolationCases(c.db, { ...pg(q), ...st }));
    }),
    update: os.violations.update.handler(async ({ input: i, context: c }) => {
      const r = must(await sec.updateViolationCase(c.db, i.params.id, i.body), '违规工单不存在');
      await audit(c, 'violation.updated', r.id, { status: r.status });
      return isoDates(r);
    }),
  },
  toolPolicies: {
    list: os.toolPolicies.list.handler(async ({ context: c }) =>
      (await sec.listToolApprovalPolicies(c.db)).map((r) => isoDates(r)),
    ),
    create: os.toolPolicies.create.handler(async ({ input: i, context: c }) => {
      const actor = uid(c);
      await checkSel(c, i.body);
      const r = await sec.createToolApprovalPolicy(c.db, i.body, actor);
      await audT(c, 'created', r.id, { to: serT(r) });
      return isoDates(r);
    }),
    update: os.toolPolicies.update.handler(async ({ input: i, context: c }) => {
      const p = i.body;
      const v = <K extends keyof Sel>(cur: Sel, k: K) => (p[k] !== undefined ? p[k] : cur[k]);
      const fn = (cur: Sel) => {
        const s = { serverId: v(cur, 'serverId'), toolId: v(cur, 'toolId') };
        return checkSel(c, { ...s, agentId: v(cur, 'agentId'), role: v(cur, 'role') });
      };
      const u = await sec.updateToolApprovalPolicy(c.db, i.params.id, p, uid(c), fn);
      const res = must(u, TOOL_NF);
      await audT(c, 'updated', res.updated.id, { from: serT(res.previous), to: serT(res.updated) });
      return isoDates(res.updated);
    }),
    remove: os.toolPolicies.remove.handler(async ({ input: i, context: c }) => {
      const r = must(await sec.deleteToolApprovalPolicy(c.db, i.params.id), TOOL_NF);
      await audT(c, 'deleted', r.id, { from: serT(r), to: null });
    }),
  },
});
