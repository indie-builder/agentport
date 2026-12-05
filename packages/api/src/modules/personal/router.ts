import { personalContract } from '@agentport/contract/personal';
import { fail } from '@agentport/core';
import { repo } from '@agentport/db';
import { utcWindowStart } from '@agentport/shared';
import { requireUser } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { routerFor } from '../../http/orpc.js';
import { cursorOption, isoPage, mapPage, requireCursorPage } from '../../http/pagination.js';
import { isoDates } from '../../lib/iso.js';
import { SHARE_MISSING_MESSAGE } from '../../lib/outputs.js';
import { auditShareRevoked, toOutputShare } from '../output-shares/shared.js';
import { collectPersonalOutputs } from '../search/outputs.js';

const os = routerFor(personalContract);
const noStore = <T>(c: RequestContext, value: T): T => {
  c.responseHeaders.set('cache-control', 'no-store');
  return value;
};

type RunFilter = Parameters<typeof repo.runs.listPersonalRunsForExport>[1];
function runQuery(
  c: RequestContext,
  q: {
    days: number;
    agentId?: string | undefined;
    status?: RunFilter['status'];
    trigger?: RunFilter['trigger'];
  },
  now: Date,
): RunFilter {
  return {
    businessId: requireUser(c).businessId,
    since: utcWindowStart(q.days, now),
    until: now,
    ...(q.agentId !== undefined && { agentId: q.agentId }),
    ...(q.status !== undefined && { status: q.status }),
    ...(q.trigger !== undefined && { trigger: q.trigger }),
  };
}

export const personalRouter = os.router({
  outputShares: os.outputShares.handler(async ({ input: { query: q }, context: c }) => {
    const page = requireCursorPage(
      await repo.chat.listActiveOutputSharesOwnedBy(c.db, {
        businessId: requireUser(c).businessId,
        ...cursorOption(q.cursor),
        limit: q.limit,
      }),
    );
    return noStore(c, {
      items: await Promise.all(
        page.items.map(async (r) => ({
          ...(await toOutputShare({ ...r, revokedAt: null }, c)),
          conversationId: r.conversationId,
          conversationTitle: r.conversationTitle,
          agentId: r.agentId,
        })),
      ),
      nextCursor: page.nextCursor,
    });
  }),
  revokeOutputShare: os.revokeOutputShare.handler(async ({ input: { params }, context: c }) => {
    const biz = requireUser(c).businessId;
    const owned = await repo.chat.findOwnedOutputShareById(c.db, biz, params.id);
    if (!owned) fail('NOT_FOUND', SHARE_MISSING_MESSAGE);
    if (owned.revokedAt === null) {
      const row = await repo.chat.revokeOwnedOutputShare(c.db, biz, params.id);
      if (row) await auditShareRevoked(c, row);
    }
    return undefined;
  }),
  usage: os.usage.handler(
    async ({
      input: {
        query: { days },
      },
      context: c,
    }) => {
      const now = new Date();
      const since = utcWindowStart(days, now);
      const summary = await repo.runs.personalUsageSummary(c.db, {
        businessId: requireUser(c).businessId,
        since,
        until: now,
      });
      return noStore(c, { days, since: since.toISOString(), until: now.toISOString(), ...summary });
    },
  ),
  runs: os.runs.handler(async ({ input: { query: q }, context: c }) =>
    noStore(
      c,
      isoPage(
        await repo.runs.listPersonalRuns(c.db, {
          ...runQuery(c, q, new Date()),
          ...cursorOption(q.cursor),
          limit: q.limit,
        }),
      ),
    ),
  ),
  exportRuns: os.exportRuns.handler(async ({ input: { query: q }, context: c }) => {
    const now = new Date();
    const { items, truncated } = await repo.runs.listPersonalRunsForExport(
      c.db,
      runQuery(c, q, now),
    );
    return noStore(c, {
      format: 'agentport/personal-usage@1',
      exportedAt: now.toISOString(),
      items: items.map((r) => isoDates(r)),
      truncated,
    });
  }),
  outputs: os.outputs.handler(
    async ({
      input: {
        query: { q, limit },
      },
      context: c,
    }) => noStore(c, await collectPersonalOutputs(c, { q, limit })),
  ),
  conversations: os.conversations.handler(async ({ input: { query: q }, context: c }) =>
    noStore(
      c,
      mapPage(
        await repo.chat.listConversations(c.db, {
          ...(q.agentId !== undefined && { agentId: q.agentId }),
          ...cursorOption(q.cursor),
          limit: q.limit,
          access: { businessId: requireUser(c).businessId, scopes: ['own_data'] },
        }),
        (r) => isoDates(r, { lastMessage: r.lastMessage ? isoDates(r.lastMessage) : null }),
      ),
    ),
  ),
});
