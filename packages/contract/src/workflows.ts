import * as s from '@agentport/shared';
import { z } from 'zod';
import { reqId, scope } from './base.js';

const workflowParams = z.object({ id: reqId, workflowId: reqId });
const workflows = scope({ prefix: '/agents/{id}/workflows', params: s.idParams });
const write = workflows.access('agents.workflows.write');

export const workflowsContract = {
  list: workflows.get('', 'agents.workflows.read', z.array(s.agentWorkflowSchema)),
  create: write.created('', s.agentWorkflowSchema, {
    errors: ['CONFLICT'],
    body: s.agentWorkflowInputSchema.pick({ slug: true, content: true }),
  }),
  update: write.patch('/{workflowId}', s.agentWorkflowSchema, {
    errors: ['CONFLICT', 'CONFLICT_STALE'],
    params: workflowParams,
    body: z.object({
      content: s.agentWorkflowInputSchema.shape.content,
      expectedUpdatedAt: s.expectedUpdatedAtSchema,
    }),
  }),
  delete: write.delVoid('/{workflowId}', { errors: ['CONFLICT'], params: workflowParams }),
};
