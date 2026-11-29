import { workflowsContract } from '@agentport/contract/workflows';
import { fail, NOT_FOUND_MESSAGES, parseWorkflowMeta } from '@agentport/core';
import { repo as allRepo, type Database } from '@agentport/db';
import { agentWorkflowInputSchema } from '@agentport/shared';
import { implement } from '@orpc/server';
import { actorOf, type RequestContext } from '../../http/context.js';
import { rethrowConflict } from '../../http/errors.js';
import { serializeDates } from '../../http/route-helpers.js';
import { authorizedAgent } from '../agents/access.js';

const repo = allRepo.workflows;

function assertRootAgent(agent: { parentId: string | null }): void {
  if (agent.parentId !== null) {
    fail('INVALID_INPUT', '子智能体不能拥有工作流；工作流是 project 级能力，请在主智能体上配置');
  }
}

type WorkflowTx = Parameters<Parameters<Database['transaction']>[0]>[0];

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
  await allRepo.audit.writeAudit(context.db, context.log, {
    actor: actorOf(context),
    action,
    target: targetOf(result),
    input: inputOf(result),
    status: 'ok',
    requestId: context.requestId,
  });
  return result;
}

const os = implement(workflowsContract).$context<RequestContext>();
export const workflowsRouter = os.router({
  list: os.list.handler(async ({ context, input: routeInput }) => {
    const agent = await authorizedAgent(context, routeInput.params.id, 'agents.workflows.read');
    assertRootAgent(agent);
    return (await repo.listWorkflows(context.db, agent.id)).map(serializeDates);
  }),
  create: os.create.handler(async ({ context, input: routeInput }) => {
    const meta = parseWorkflowMeta(routeInput.body.content);
    const input = agentWorkflowInputSchema.parse({
      slug: routeInput.body.slug,
      ...meta,
      content: routeInput.body.content,
    });
    try {
      const row = await withWorkflowDraft(
        context,
        routeInput.params.id,
        'agent.workflow.created',
        (tx) => repo.createWorkflow(tx, routeInput.params.id, input),
        (r) => r.id,
        (r) => ({ agentId: routeInput.params.id, slug: r.slug }),
      );
      return serializeDates(row);
    } catch (err) {
      rethrowConflict(err, '该 slug 已被其他工作流占用，请换一个');
    }
  }),
  update: os.update.handler(async ({ context, input: routeInput }) => {
    const meta = parseWorkflowMeta(routeInput.body.content);
    const row = await withWorkflowDraft(
      context,
      routeInput.params.id,
      'agent.workflow.updated',
      (tx) =>
        repo.updateWorkflow(
          tx,
          routeInput.params.id,
          routeInput.params.workflowId,
          { ...meta, content: routeInput.body.content },
          routeInput.body.expectedUpdatedAt === undefined
            ? undefined
            : new Date(routeInput.body.expectedUpdatedAt),
        ),
      (r) => r.id,
      (r) => ({ agentId: routeInput.params.id, slug: r.slug }),
    );
    return serializeDates(row);
  }),
  delete: os.delete.handler(async ({ context, input: routeInput }) => {
    await withWorkflowDraft(
      context,
      routeInput.params.id,
      'agent.workflow.deleted',
      (tx) => repo.deleteWorkflow(tx, routeInput.params.id, routeInput.params.workflowId),
      () => routeInput.params.workflowId,
      () => ({ agentId: routeInput.params.id }),
    );
    return undefined;
  }),
});
