import { workflowsContract } from '@agentport/contract/workflows';
import { fail, NOT_FOUND_MESSAGES, parseWorkflowMeta } from '@agentport/core';
import { repo } from '@agentport/db';
import { agentWorkflowInputSchema, type PermissionId } from '@agentport/shared';

import { domainAudit } from '../../http/audit.js';
import type { RequestContext } from '../../http/context.js';
import { rethrowConflict } from '../../http/errors.js';
import { routerFor } from '../../http/orpc.js';
import { isoDates } from '../../lib/iso.js';
import { authorizedAgent } from '../agents/access.js';

const os = routerFor(workflowsContract);
const agents = repo.agents;
const audit = domainAudit('agent.workflow');
type Tx = Parameters<Parameters<RequestContext['db']['transaction']>[0]>[0];

async function rootAgent(c: RequestContext, id: string, perm: PermissionId) {
  const agent = await authorizedAgent(c, id, perm);
  if (agent.parentId !== null)
    fail('INVALID_INPUT', '子智能体不能拥有工作流；工作流是 project 级能力，请在主智能体上配置');
  return agent;
}

const draftTx = <T>(c: RequestContext, agentId: string, op: (tx: Tx) => Promise<T>) =>
  agents.retryOnVersionConflict(() =>
    c.db.transaction(async (tx) => {
      const res = await op(tx);
      if (res) await agents.recordDraftVersionTx(tx, agentId, null);
      return res;
    }),
  );

export const workflowsRouter = os.router({
  list: os.list.handler(async ({ context: c, input: { params } }) => {
    const a = await rootAgent(c, params.id, 'agents.workflows.read');
    return (await agents.listWorkflows(c.db, a.id)).map((r) => isoDates(r));
  }),
  create: os.create.handler(async ({ context: c, input: { params, body } }) => {
    const a = await rootAgent(c, params.id, 'agents.workflows.write');
    const data = agentWorkflowInputSchema.parse({
      slug: body.slug,
      ...parseWorkflowMeta(body.content),
      content: body.content,
    });
    try {
      const r = await draftTx(c, a.id, (tx) => agents.createWorkflow(tx, a.id, data));
      await audit(c, 'created', r.id, { agentId: a.id, slug: r.slug });
      return isoDates(r);
    } catch (err) {
      rethrowConflict(err, '该 slug 已被其他工作流占用，请换一个');
    }
  }),
  update: os.update.handler(async ({ context: c, input: { params, body } }) => {
    const a = await rootAgent(c, params.id, 'agents.workflows.write');
    const r = await draftTx(c, a.id, (tx) =>
      agents.updateWorkflow(
        tx,
        a.id,
        params.workflowId,
        { ...parseWorkflowMeta(body.content), content: body.content },
        body.expectedUpdatedAt ? new Date(body.expectedUpdatedAt) : undefined,
      ),
    );
    if (!r) fail('NOT_FOUND', NOT_FOUND_MESSAGES.workflow);
    await audit(c, 'updated', r.id, { agentId: a.id, slug: r.slug });
    return isoDates(r);
  }),
  delete: os.delete.handler(async ({ context: c, input: { params } }) => {
    const a = await rootAgent(c, params.id, 'agents.workflows.write');
    if (!(await draftTx(c, a.id, (tx) => agents.deleteWorkflow(tx, a.id, params.workflowId))))
      fail('NOT_FOUND', NOT_FOUND_MESSAGES.workflow);
    await audit(c, 'deleted', params.workflowId, { agentId: a.id });
    return undefined;
  }),
});
