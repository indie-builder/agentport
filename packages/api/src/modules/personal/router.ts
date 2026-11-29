import { personalContract } from '@agentport/contract/personal';
import { fail } from '@agentport/core';
import { repo } from '@agentport/db';
import { utcWindowStart } from '@agentport/shared';
import { implement } from '@orpc/server';
import { requireUser } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { cursorOption, requireCursorPage } from '../../http/pagination.js';
import { mapCursorPage, serializeDates } from '../../http/route-helpers.js';
import { collectPersonalOutputs, SHARE_MISSING_MESSAGE } from '../../lib/outputs.js';
import { auditShareRevoked, toOutputShare } from '../output-shares/http.js';

const os = implement(personalContract).$context<RequestContext>();

function noStore<T>(context: RequestContext, value: T): T {
  context.responseHeaders.set('cache-control', 'no-store');
  return value;
}

export const personalRouter = os.router({
  outputShares: os.outputShares.handler(async ({ input, context }) => {
    const page = requireCursorPage(
      await repo.outputShares.listActiveOwnedBy(context.db, {
        businessId: requireUser(context).businessId,
        ...cursorOption(input.query.cursor),
        limit: input.query.limit,
      }),
    );
    return noStore(context, {
      items: await Promise.all(
        page.items.map(async (row) => ({
          ...(await toOutputShare({ ...row, revokedAt: null }, context)),
          conversationId: row.conversationId,
          conversationTitle: row.conversationTitle,
          agentId: row.agentId,
        })),
      ),
      nextCursor: page.nextCursor,
    });
  }),
  revokeOutputShare: os.revokeOutputShare.handler(async ({ input, context }) => {
    const businessId = requireUser(context).businessId;
    const owned = await repo.outputShares.findOwnedById(context.db, businessId, input.params.id);
    if (owned === null) fail('NOT_FOUND', SHARE_MISSING_MESSAGE);
    if (owned.revokedAt === null) {
      const row = await repo.outputShares.revokeOwned(context.db, businessId, input.params.id);
      if (row !== null) await auditShareRevoked(context, row);
    }
    return undefined;
  }),
  usage: os.usage.handler(async ({ input, context }) => {
    const now = new Date();
    const since = utcWindowStart(input.query.days, now);
    const summary = await repo.runs.personalUsageSummary(context.db, {
      businessId: requireUser(context).businessId,
      since,
      until: now,
    });
    return noStore(context, {
      days: input.query.days,
      since: since.toISOString(),
      until: now.toISOString(),
      ...summary,
    });
  }),
  runs: os.runs.handler(async ({ input: { query: q }, context }) => {
    const now = new Date();
    return noStore(
      context,
      mapCursorPage(
        await repo.runs.listPersonalRuns(context.db, {
          businessId: requireUser(context).businessId,
          since: utcWindowStart(q.days, now),
          until: now,
          ...(q.agentId === undefined ? {} : { agentId: q.agentId }),
          ...(q.status === undefined ? {} : { status: q.status }),
          ...(q.trigger === undefined ? {} : { trigger: q.trigger }),
          ...cursorOption(q.cursor),
          limit: q.limit,
        }),
        serializeDates,
      ),
    );
  }),
  exportRuns: os.exportRuns.handler(async ({ input: { query: q }, context }) => {
    const now = new Date();
    const { items, truncated } = await repo.runs.listPersonalRunsForExport(context.db, {
      businessId: requireUser(context).businessId,
      since: utcWindowStart(q.days, now),
      until: now,
      ...(q.agentId === undefined ? {} : { agentId: q.agentId }),
      ...(q.status === undefined ? {} : { status: q.status }),
      ...(q.trigger === undefined ? {} : { trigger: q.trigger }),
    });
    return noStore(context, {
      format: 'agentport/personal-usage@1',
      exportedAt: now.toISOString(),
      items: items.map(serializeDates),
      truncated,
    });
  }),
  outputs: os.outputs.handler(async ({ input, context }) =>
    noStore(
      context,
      await collectPersonalOutputs(context, { q: input.query.q, limit: input.query.limit }),
    ),
  ),
  conversations: os.conversations.handler(async ({ input: { query: q }, context }) =>
    noStore(
      context,
      mapCursorPage(
        await repo.chat.listConversations(context.db, {
          ...(q.agentId === undefined ? {} : { agentId: q.agentId }),
          ...cursorOption(q.cursor),
          limit: q.limit,
          access: { businessId: requireUser(context).businessId, scopes: ['own_data'] },
        }),
        (row) => ({
          ...serializeDates(row),
          lastMessage: row.lastMessage === null ? null : serializeDates(row.lastMessage),
        }),
      ),
    ),
  ),
});
