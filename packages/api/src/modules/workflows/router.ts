import { workflowsContract } from '@agentport/contract/workflows';
import { fail, notFound, parseWorkflowMeta } from '@agentport/core';
import { repo } from '@agentport/db';
import { agentWorkflowInputSchema, type PermissionId } from '@agentport/shared';

import { auditedMutation, domainAudit } from '../../http/audit.js';
import type { RequestContext } from '../../http/context.js';
import { requireFound, routerFor } from '../../http/orpc.js';
import { authorizedAgent, draftTx } from '../agents/access.js';

const os = routerFor(workflowsContract);
const agents = repo.agents;
const audit = domainAudit('agent.workflow');

async function rootAgent(c: RequestContext, id: string, perm: PermissionId) {
  const agent = await authorizedAgent(c, id, perm);
  if (agent.parentId !== null)
    fail('INVALID_INPUT', '子智能体不能拥有工作流；工作流是 project 级能力，请在主智能体上配置');
  return agent;
}

export const workflowsRouter = os.router({
  list: os.list.handler(async ({ context: c, input: { params } }) =>
    agents.listWorkflows(c.db, (await rootAgent(c, params.id, 'agents.workflows.read')).id),
  ),
  create: os.create.handler(async ({ context: c, input: { params, body } }) => {
    const a = await rootAgent(c, params.id, 'agents.workflows.write');
    const data = agentWorkflowInputSchema.parse({
      slug: body.slug,
      ...parseWorkflowMeta(body.content),
      content: body.content,
    });
    return auditedMutation(
      c,
      {
        domain: 'agent.workflow',
        action: 'created',
        target: (r) => r.id,
        input: (r: { slug: string }) => ({ agentId: a.id, slug: r.slug }),
        conflict: { unique: '该 slug 已被其他工作流占用，请换一个' },
      },
      () => draftTx(c, a.id, (tx) => agents.createWorkflow(tx, a.id, data)),
    );
  }),
  update: os.update.handler(async ({ context: c, input: { params, body } }) => {
    const a = await rootAgent(c, params.id, 'agents.workflows.write');
    const r = requireFound(
      await draftTx(c, a.id, (tx) =>
        agents.updateWorkflow(
          tx,
          a.id,
          params.workflowId,
          { ...parseWorkflowMeta(body.content), content: body.content },
          body.expectedUpdatedAt ? new Date(body.expectedUpdatedAt) : undefined,
        ),
      ),
      'workflow',
    );
    await audit(c, 'updated', r.id, { agentId: a.id, slug: r.slug });
    return r;
  }),
  delete: os.delete.handler(async ({ context: c, input: { params } }) => {
    const a = await rootAgent(c, params.id, 'agents.workflows.write');
    if (!(await draftTx(c, a.id, (tx) => agents.deleteWorkflow(tx, a.id, params.workflowId)))) notFound('workflow');
    await audit(c, 'deleted', params.workflowId, { agentId: a.id });
  }),
});
