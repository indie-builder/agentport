import { securityContract } from '@agentport/contract/security';
import { fail } from '@agentport/core';
import { repo, type Transaction } from '@agentport/db';

import { requireUser } from '../../http/access.js';
import { auditedMutation } from '../../http/audit.js';
import { actorOf, type RequestContext as Ctx } from '../../http/context.js';
import { routerFor } from '../../http/orpc.js';
import { cursorOption, requireCursorPage } from '../../http/pagination.js';
import { publishUserEvent } from '../../queue/producer.js';

const [sec, os] = [repo.security, routerFor(securityContract)];
const [POL_NF, TOOL_NF] = ['内容策略不存在', '审批策略不存在'];
const T_KS = [
  'id',
  'serverId',
  'agentId',
  'toolId',
  'role',
  'httpMethod',
  'approvalMode',
  'enabled',
  'version',
] as const;
const uid = (c: Ctx) => requireUser(c).businessId;
const pg = (q: { limit: number; cursor?: string | undefined }) => ({ limit: q.limit, ...cursorOption(q.cursor) });
const must = <T>(v: T | null, m: string): T => v ?? fail('NOT_FOUND', m);
const serT = (r: repo.security.ToolApprovalPolicyRow) => JSON.stringify(Object.fromEntries(T_KS.map((k) => [k, r[k]])));
const audTTx = (tx: Transaction, c: Ctx, act: string, target: string, d: Record<string, unknown>) =>
  repo.audit.writeAuditInTx(tx, {
    actor: actorOf(c),
    action: `security.tool_policy.${act}`,
    target,
    detail: { policyId: target, ...d },
    status: 'ok',
    requestId: c.requestId,
  });
const auditPolTx = (tx: Transaction, c: Ctx, act: string, r: repo.security.ContentPolicyRow) =>
  repo.audit.writeAuditInTx(tx, {
    actor: actorOf(c),
    action: `security.${act}`,
    target: r.id,
    input: { matchType: r.matchType, direction: r.direction, action: r.action },
    status: 'ok',
    requestId: c.requestId,
  });
type Sel = Record<'serverId' | 'toolId' | 'agentId' | 'role', string | null>;
async function checkSel(c: Ctx, s: Sel) {
  const bad: (m: string, f: string) => never = (m, f) => fail('INVALID_INPUT', m, { path: `/body/${f}` });
  if (s.serverId && (await repo.servers.getServer(c.db, s.serverId))?.kind !== 'generated')
    bad('审批策略只能绑定生成的连接器', 'serverId');
  if (s.toolId !== null) {
    if (s.serverId === null) bad('指定工具时必须同时指定连接器', 'toolId');
    if ((await repo.servers.getApiTool(c.db, s.toolId))?.serverId !== s.serverId) bad('工具不属于该连接器', 'toolId');
  }
  if (s.agentId && !(await repo.agents.getAgent(c.db, s.agentId))) bad('专家不存在', 'agentId');
  if (s.role?.startsWith('platform:') && !(await repo.access.roleExists(c.db, s.role.slice(9))))
    bad('角色不存在', 'role');
}

export const securityRouter = os.router({
  policies: {
    list: os.policies.list.handler(({ context: c }) => sec.listContentPolicies(c.db)),
    create: os.policies.create.handler(async ({ input: i, context: c }) => {
      const userId = uid(c);
      return c.db.transaction(async (tx) => {
        const r = await sec.createContentPolicy(tx, i.body, userId);
        await auditPolTx(tx, c, 'policy.created', r);
        return r;
      });
    }),
    update: os.policies.update.handler(async ({ input: i, context: c }) =>
      must(
        await c.db.transaction(async (tx) => {
          const r = await sec.updateContentPolicy(tx, i.params.id, i.body);
          if (!r) return null;
          await auditPolTx(tx, c, 'policy.updated', r);
          return r;
        }),
        POL_NF,
      ),
    ),
    remove: os.policies.remove.handler(async ({ input: i, context: c }) => {
      const ok = await c.db.transaction(async (tx) => {
        if (!(await sec.deleteContentPolicy(tx, i.params.id))) return false;
        await repo.audit.writeAuditInTx(tx, {
          actor: actorOf(c),
          action: 'security.policy.deleted',
          target: i.params.id,
          status: 'ok',
          requestId: c.requestId,
        });
        return true;
      });
      if (!ok) fail('NOT_FOUND', POL_NF);
    }),
  },
  events: {
    list: os.events.list.handler(async ({ input: { query: q }, context: c }) => {
      const sk = q.sourceKind !== undefined ? { sourceKind: q.sourceKind } : {};
      const ac = q.action !== undefined ? { action: q.action } : {};
      return requireCursorPage(await sec.listPolicyEvents(c.db, { ...pg(q), ...sk, ...ac }));
    }),
  },
  approvals: {
    list: os.approvals.list.handler(async ({ input: { query: q }, context: c }) =>
      requireCursorPage(await sec.listPolicyApprovals(c.db, { status: q.status, ...pg(q) })),
    ),
    decide: os.approvals.decide.handler(async ({ input: i, context: c }) => {
      const { decision, note } = i.body;
      const req = { id: i.params.id, decision, decidedBy: uid(c), ...(note !== undefined && { note }) };
      const row = await c.db.transaction(async (tx) => {
        const a = await sec.decidePolicyApproval(tx, req);
        if (!a) return null;
        const a1 = { actor: actorOf(c), action: 'security.approval.decided', target: a.id };
        await repo.audit.writeAuditInTx(tx, { ...a1, input: { decision }, status: 'ok', requestId: c.requestId });
        return a;
      });
      if (!row) fail('CONFLICT', '审批已处理或已过期');
      const title = decision === 'approve' ? '内容外发已批准' : '内容外发已驳回';
      const n1 = { businessId: row.requestedBy, kind: 'policy_approval' as const, title };
      const n2 = { body: `策略「${row.policyName}」的审批已处理`, link: '/security?tab=approvals' };
      await repo.notifications.createNotification(c.db, {
        ...n1,
        ...n2,
        sourceId: `policy-approval-decision:${row.id}`,
      });
      void publishUserEvent(row.requestedBy, { type: 'notification_unread' });
      return row;
    }),
  },
  violations: {
    list: os.violations.list.handler(async ({ input: { query: q }, context: c }) => {
      const st = q.status !== undefined ? { status: q.status } : {};
      return requireCursorPage(await sec.listViolationCases(c.db, { ...pg(q), ...st }));
    }),
    update: os.violations.update.handler(({ input: i, context: c }) =>
      auditedMutation(
        c,
        {
          domain: 'security',
          action: 'violation.updated',
          target: (r: { id: string }) => r.id,
          input: (r: { status: string }) => ({ status: r.status }),
        },
        async (tx) => must(await sec.updateViolationCase(tx, i.params.id, i.body), '违规工单不存在'),
      ),
    ),
  },
  toolPolicies: {
    list: os.toolPolicies.list.handler(({ context: c }) => sec.listToolApprovalPolicies(c.db)),
    create: os.toolPolicies.create.handler(async ({ input: i, context: c }) => {
      const userId = uid(c);
      await checkSel(c, i.body);
      return c.db.transaction(async (tx) => {
        const r = await sec.createToolApprovalPolicy(tx, i.body, userId);
        await audTTx(tx, c, 'created', r.id, { to: serT(r) });
        return r;
      });
    }),
    update: os.toolPolicies.update.handler(async ({ input: { params, body: p }, context: c }) => {
      const userId = uid(c);
      const v = <K extends keyof Sel>(cur: Sel, k: K) => (p[k] !== undefined ? p[k] : cur[k]);
      const fn = (cur: Sel) => {
        const s = { serverId: v(cur, 'serverId'), toolId: v(cur, 'toolId') };
        return checkSel(c, { ...s, agentId: v(cur, 'agentId'), role: v(cur, 'role') });
      };
      const updated = await c.db.transaction(async (tx) => {
        const res = await sec.updateToolApprovalPolicy(tx, params.id, p, userId, fn);
        if (!res) return null;
        await audTTx(tx, c, 'updated', res.updated.id, { from: serT(res.previous), to: serT(res.updated) });
        return res.updated;
      });
      return must(updated, TOOL_NF);
    }),
    remove: os.toolPolicies.remove.handler(async ({ input: i, context: c }) => {
      const deleted = await c.db.transaction(async (tx) => {
        const r = await sec.deleteToolApprovalPolicy(tx, i.params.id);
        if (!r) return null;
        await audTTx(tx, c, 'deleted', r.id, { from: serT(r), to: null });
        return r;
      });
      must(deleted, TOOL_NF);
    }),
  },
});
