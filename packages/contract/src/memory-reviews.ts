import * as s from '@agentport/shared';
import { z } from 'zod';
import { reqId, scope } from './base.js';

const o = z.object;
export const memoryReviewListQuerySchema = s.pageQuerySchema.extend({
  conversationId: reqId.optional(),
  agentId: reqId.optional(),
});
export const memoryReviewListSchema = s.cursorPageSchema(s.memoryReviewSchema);
export const memoryReviewCreateQuerySchema = o({ scope: z.literal('own').optional() });
export const memoryReviewCreateResponseSchema = o({ runId: z.string() });
export const memoryReviewDecisionSchema = o({ decision: z.literal('rejected') });

const reviews = scope({ prefix: '/memory-reviews' });
const review = reviews.with({ prefix: '/{runId}', params: o({ runId: reqId }) });

export const memoryReviewsContract = {
  create: reviews.accepted('', 'personal_memory.review', memoryReviewCreateResponseSchema, {
    errors: ['AGENT_DISABLED', 'BUDGET_EXCEEDED', 'CONFLICT'],
    headers: o({ 'idempotency-key': z.uuid() }),
    query: memoryReviewCreateQuerySchema,
    body: s.createMemoryReviewInputSchema,
  }),
  list: reviews.get('', 'personal_memory.read', memoryReviewListSchema, {
    query: memoryReviewListQuerySchema,
  }),
  detail: review.get('', 'personal_memory.read', s.memoryReviewSchema),
  apply: review.post('/apply', 'personal_memory.write', s.memoryChangeSchema, {
    errors: ['CONFLICT', 'CONFLICT_STALE'],
  }),
  decide: review.patch('', 'personal_memory.review', s.memoryReviewSchema, {
    errors: ['CONFLICT'],
    body: memoryReviewDecisionSchema,
  }),
};
