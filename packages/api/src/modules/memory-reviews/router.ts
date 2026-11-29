import { memoryReviewsContract } from '@agentport/contract/memory-reviews';
import { repo } from '@agentport/db';
import { implement } from '@orpc/server';
import { requireUser } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { cursorOption, requireCursorPage } from '../../http/pagination.js';
import { readReview, sourceSummaries, toReview } from './proposal.js';
import { applyMemoryReview, createMemoryReview, decideMemoryReview } from './use-cases.js';

const os = implement(memoryReviewsContract).$context<RequestContext>();

export const memoryReviewsRouter = os.router({
  create: os.create.handler(({ input, context }) =>
    createMemoryReview(context, {
      key: input.headers['idempotency-key'],
      scope: input.query.scope,
      body: input.body,
    }),
  ),

  list: os.list.handler(async ({ input, context }) => {
    const { limit, cursor, conversationId, agentId } = input.query;
    const page = requireCursorPage(
      await repo.memoryReviews.listForUser(context.db, requireUser(context).businessId, {
        limit,
        ...(conversationId === undefined ? {} : { conversationId }),
        ...(agentId === undefined ? {} : { agentId }),
        ...cursorOption(cursor),
      }),
    );
    const items = await Promise.all(
      page.items.map(async (detail) =>
        toReview(detail, await sourceSummaries(context.db, detail.sources)),
      ),
    );
    return { items, nextCursor: page.nextCursor };
  }),

  detail: os.detail.handler(({ input, context }) =>
    readReview(context.db, requireUser(context).businessId, input.params.runId),
  ),

  apply: os.apply.handler(({ input, context }) => applyMemoryReview(context, input.params.runId)),

  decide: os.decide.handler(({ input, context }) =>
    decideMemoryReview(context, input.params.runId),
  ),
});
