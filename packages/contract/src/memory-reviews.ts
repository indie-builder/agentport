import * as s from '@agentport/shared';
import { z } from 'zod';
import { reqId, scope } from './base.js';

const runParams = z.object({ runId: reqId });
export const memoryReviewListQuerySchema = s.pageQuerySchema.extend({
  conversationId: reqId.optional(),
  agentId: reqId.optional(),
});
export const memoryReviewListSchema = s.cursorPageSchema(s.memoryReviewSchema);
export const memoryReviewCreateQuerySchema = z.object({ scope: z.literal('own').optional() });
export const memoryReviewCreateResponseSchema = z.object({ runId: z.string() });
export const memoryReviewDecisionSchema = z.object({ decision: z.literal('rejected') });

const reviews = scope({ prefix: '/memory-reviews' });
const review = reviews.with({ prefix: '/{runId}', params: runParams });

export const memoryReviewsContract = {
  create: reviews.accepted('', 'personal_memory.review', memoryReviewCreateResponseSchema, {
    errors: ['AGENT_DISABLED', 'BUDGET_EXCEEDED', 'CONFLICT'],
    headers: z.object({ 'idempotency-key': z.uuid() }),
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
