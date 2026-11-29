import { securityContract } from '@agentport/contract/security';
import { fail } from '@agentport/core';
import { repo } from '@agentport/db';
import { implement } from '@orpc/server';
import { requireUser } from '../../http/access.js';
import { domainAudit } from '../../http/audit.js';
import { actorOf, type RequestContext } from '../../http/context.js';
import { cursorOption } from '../../http/pagination.js';
import { mapCursorPage, serializeDates } from '../../http/route-helpers.js';

const security = repo.security;
const toolPolicies = repo.toolApprovalPolicies;
const os = implement(securityContract).$context<RequestContext>();

const audit = domainAudit('security');
const CONTENT_POLICY_NOT_FOUND = '内容策略不存在';
const TOOL_POLICY_NOT_FOUND = '审批策略不存在';

type ToolPolicyRow = repo.toolApprovalPolicies.ToolApprovalPolicyRow;

function serializeToolPolicy(row: ToolPolicyRow): string {
  return JSON.stringify({
    id: row.id,
    serverId: row.serverId,
    agentId: row.agentId,
    toolId: row.toolId,
    role: row.role,
    httpMethod: row.httpMethod,
    approvalMode: row.approvalMode,
    enabled: row.enabled,
    version: row.version,
  });
}

async function validateToolPolicySelectors(
  context: RequestContext,
  selectors: {
    serverId: string | null;
    toolId: string | null;
    agentId: string | null;
    role: string | null;
  },
): Promise<void> {
  if (selectors.serverId !== null) {
    const server = await repo.servers.getServer(context.db, selectors.serverId);
    if (server === null || server.kind !== 'generated') {
      fail('INVALID_INPUT', '审批策略只能绑定生成的连接器', { path: '/body/serverId' });
    }
  }
  if (selectors.toolId !== null) {
    if (selectors.serverId === null) {
      fail('INVALID_INPUT', '指定工具时必须同时指定连接器', { path: '/body/toolId' });
    }
    const tool = await repo.servers.getApiTool(context.db, selectors.toolId);
    if (tool === null || tool.serverId !== selectors.serverId) {
      fail('INVALID_INPUT', '工具不属于该连接器', { path: '/body/toolId' });
    }
  }
  if (selectors.agentId !== null) {
    const agent = await repo.agents.getAgent(context.db, selectors.agentId);
    if (agent === null) fail('INVALID_INPUT', '专家不存在', { path: '/body/agentId' });
  }
  if (selectors.role?.startsWith('platform:')) {
    const roleId = selectors.role.slice('platform:'.length);
    if (!(await repo.access.roleExists(context.db, roleId))) {
      fail('INVALID_INPUT', '角色不存在', { path: '/body/role' });
    }
  }
}

export const securityRouter = os.router({
  policies: {
    list: os.policies.list.handler(async ({ context }) =>
      (await security.listContentPolicies(context.db)).map(serializeDates),
    ),
    create: os.policies.create.handler(async ({ input, context }) => {
      const row = await security.createContentPolicy(
        context.db,
        input.body,
        requireUser(context).businessId,
      );
      await audit(context, 'policy.created', row.id, {
        matchType: row.matchType,
        direction: row.direction,
        action: row.action,
      });
      return serializeDates(row);
    }),
    update: os.policies.update.handler(async ({ input, context }) => {
      const row = await security.updateContentPolicy(context.db, input.params.id, input.body);
      if (row === null) fail('NOT_FOUND', CONTENT_POLICY_NOT_FOUND);
      await audit(context, 'policy.updated', row.id, {
        matchType: row.matchType,
        direction: row.direction,
        action: row.action,
      });
      return serializeDates(row);
    }),
    remove: os.policies.remove.handler(async ({ input, context }) => {
      const removed = await security.deleteContentPolicy(context.db, input.params.id);
      if (!removed) fail('NOT_FOUND', CONTENT_POLICY_NOT_FOUND);
      await audit(context, 'policy.deleted', input.params.id);
    }),
  },
  events: {
    list: os.events.list.handler(async ({ input, context }) => {
      const query = input.query;
      return mapCursorPage(
        await security.listPolicyEvents(context.db, {
          limit: query.limit,
          ...cursorOption(query.cursor),
          ...(query.sourceKind === undefined ? {} : { sourceKind: query.sourceKind }),
          ...(query.action === undefined ? {} : { action: query.action }),
        }),
        serializeDates,
      );
    }),
  },
  approvals: {
    list: os.approvals.list.handler(async ({ input, context }) => {
      const query = input.query;
      return mapCursorPage(
        await security.listPolicyApprovals(context.db, {
          status: query.status,
          limit: query.limit,
          ...cursorOption(query.cursor),
        }),
        serializeDates,
      );
    }),
    decide: os.approvals.decide.handler(async ({ input, context }) => {
      const principal = requireUser(context);
      const row = await context.db.transaction(async (tx) => {
        const approval = await security.decidePolicyApproval(tx, {
          id: input.params.id,
          decision: input.body.decision,
          decidedBy: principal.businessId,
          ...(input.body.note === undefined ? {} : { note: input.body.note }),
        });
        if (approval === null) return null;
        await repo.audit.writeAuditInTx(tx, {
          actor: actorOf(context),
          action: 'security.approval.decided',
          target: approval.id,
          input: { decision: input.body.decision },
          status: 'ok',
          requestId: context.requestId,
        });
        return approval;
      });
      if (row === null) fail('CONFLICT', '审批已处理或已过期');
      await repo.notifications.createNotification(context.db, {
        businessId: row.requestedBy,
        kind: 'policy_approval',
        title: input.body.decision === 'approve' ? '内容外发已批准' : '内容外发已驳回',
        body: `策略「${row.policyName}」的审批已处理`,
        link: '/security?tab=approvals',
        sourceId: `policy-approval-decision:${row.id}`,
      });
      return serializeDates(row);
    }),
  },
  violations: {
    list: os.violations.list.handler(async ({ input, context }) => {
      const query = input.query;
      return mapCursorPage(
        await security.listViolationCases(context.db, {
          limit: query.limit,
          ...cursorOption(query.cursor),
          ...(query.status === undefined ? {} : { status: query.status }),
        }),
        serializeDates,
      );
    }),
    update: os.violations.update.handler(async ({ input, context }) => {
      const row = await security.updateViolationCase(context.db, input.params.id, input.body);
      if (row === null) fail('NOT_FOUND', '违规工单不存在');
      await audit(context, 'violation.updated', row.id, { status: row.status });
      return serializeDates(row);
    }),
  },
  toolPolicies: {
    list: os.toolPolicies.list.handler(async ({ context }) =>
      (await toolPolicies.listToolApprovalPolicies(context.db)).map(serializeDates),
    ),
    create: os.toolPolicies.create.handler(async ({ input, context }) => {
      const actor = requireUser(context).businessId;
      await validateToolPolicySelectors(context, input.body);
      const row = await toolPolicies.create(context.db, input.body, actor);
      await repo.audit.writeAudit(context.db, context.log, {
        actor: actorOf(context),
        action: 'security.tool_policy.created',
        target: row.id,
        detail: { policyId: row.id, to: serializeToolPolicy(row) },
        status: 'ok',
        requestId: context.requestId,
      });
      return serializeDates(row);
    }),
    update: os.toolPolicies.update.handler(async ({ input, context }) => {
      const actor = requireUser(context).businessId;
      const patch = input.body;
      const result = await toolPolicies.update(
        context.db,
        input.params.id,
        patch,
        actor,
        async (current) => {
          await validateToolPolicySelectors(context, {
            serverId: patch.serverId !== undefined ? patch.serverId : current.serverId,
            toolId: patch.toolId !== undefined ? patch.toolId : current.toolId,
            agentId: patch.agentId !== undefined ? patch.agentId : current.agentId,
            role: patch.role !== undefined ? patch.role : current.role,
          });
        },
      );
      if (result === null) fail('NOT_FOUND', TOOL_POLICY_NOT_FOUND);
      await repo.audit.writeAudit(context.db, context.log, {
        actor: actorOf(context),
        action: 'security.tool_policy.updated',
        target: result.updated.id,
        detail: {
          policyId: result.updated.id,
          from: serializeToolPolicy(result.previous),
          to: serializeToolPolicy(result.updated),
        },
        status: 'ok',
        requestId: context.requestId,
      });
      return serializeDates(result.updated);
    }),
    remove: os.toolPolicies.remove.handler(async ({ input, context }) => {
      const row = await toolPolicies.delete(context.db, input.params.id);
      if (row === null) fail('NOT_FOUND', TOOL_POLICY_NOT_FOUND);
      await repo.audit.writeAudit(context.db, context.log, {
        actor: actorOf(context),
        action: 'security.tool_policy.deleted',
        target: row.id,
        detail: { policyId: row.id, from: serializeToolPolicy(row), to: null },
        status: 'ok',
        requestId: context.requestId,
      });
    }),
  },
});
