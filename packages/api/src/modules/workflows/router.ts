import { workflowsContract } from '@agentport/contract/workflows';
import { fail, NOT_FOUND_MESSAGES, parseWorkflowMeta } from '@agentport/core';
import { repo as allRepo, type Database } from '@agentport/db';
import { agentWorkflowInputSchema } from '@agentport/shared';
import { implement } from '@orpc/server';
import { auditOk } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { rethrowConflict } from '../../http/errors.js';
import { serializeDates } from '../../http/route-helpers.js';
import { authorizedAgent } from '../agents/shared.js';

const repo = allRepo.workflows;
type WorkflowTx = Parameters<Parameters<Database['transaction']>[0]>[0];

function assertRootAgent(agent: { parentId: string | null }) {
  if (agent.parentId !== null)
    fail('INVALID_INPUT', '子智能体不能拥有工作流；工作流是 project 级能力，请在主智能体上配置');
}

async function withWorkflowDraft<T>(
  context: RequestContext,
  agentId: string,
  action: string,
  fn: (tx: WorkflowTx) => Promise<T | null | false>,
  targetOf: (result: T) => string,
  inputOf: (result: T) => unknown,
): Promise<T> {
  const agent = await authorizedAgent(context, agentId, 'agents.workflows.write');
  assertRootAgent(agent);
  const result = await allRepo.agentVersions.retryOnVersionConflict(() =>
    context.db.transaction(async (tx) => {
      const value = await fn(tx);
      if (value === null || value === false) return value;
      await allRepo.agentDefinitions.recordDraftVersionTx(tx, agent.id, null);
      return value;
    }),
  );
  if (result === null || result === false) return fail('NOT_FOUND', NOT_FOUND_MESSAGES.workflow);
  await auditOk(context, action, targetOf(result), inputOf(result));
  return result;
}

const os = implement(workflowsContract).$context<RequestContext>();
export const workflowsRouter = os.router({
  list: os.list.handler(async ({ context, input }) => {
    const agent = await authorizedAgent(context, input.params.id, 'agents.workflows.read');
    assertRootAgent(agent);
    return (await repo.listWorkflows(context.db, agent.id)).map(serializeDates);
  }),
  create: os.create.handler(async ({ context, input }) => {
    const data = agentWorkflowInputSchema.parse({
      slug: input.body.slug,
      ...parseWorkflowMeta(input.body.content),
      content: input.body.content,
    });
    try {
      return serializeDates(
        await withWorkflowDraft(
          context,
          input.params.id,
          'agent.workflow.created',
          (tx) => repo.createWorkflow(tx, input.params.id, data),
          (r) => r.id,
          (r) => ({ agentId: input.params.id, slug: r.slug }),
        ),
      );
    } catch (err) {
      rethrowConflict(err, '该 slug 已被其他工作流占用，请换一个');
    }
  }),
  update: os.update.handler(async ({ context, input }) =>
    serializeDates(
      await withWorkflowDraft(
        context,
        input.params.id,
        'agent.workflow.updated',
        (tx) =>
          repo.updateWorkflow(
            tx,
            input.params.id,
            input.params.workflowId,
            { ...parseWorkflowMeta(input.body.content), content: input.body.content },
            input.body.expectedUpdatedAt === undefined
              ? undefined
              : new Date(input.body.expectedUpdatedAt),
          ),
        (r) => r.id,
        (r) => ({ agentId: input.params.id, slug: r.slug }),
      ),
    ),
  ),
  delete: os.delete.handler(async ({ context, input }) => {
    await withWorkflowDraft(
      context,
      input.params.id,
      'agent.workflow.deleted',
      (tx) => repo.deleteWorkflow(tx, input.params.id, input.params.workflowId),
      () => input.params.workflowId,
      () => ({ agentId: input.params.id }),
    );
    return undefined;
  }),
});
