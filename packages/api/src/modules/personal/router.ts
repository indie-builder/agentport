import { personalContract } from '@agentport/contract/personal';
import { repo } from '@agentport/db';
import { utcWindowStart } from '@agentport/shared';

import { requireUser } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { routerFor } from '../../http/orpc.js';
import { cursorOption, requireCursorPage } from '../../http/pagination.js';
import { toOutputShare } from '../output-shares/shared.js';
import { collectPersonalOutputs } from '../search/outputs.js';
import { deleteUserEnvVar, listUserEnvVars, upsertUserEnvVar } from './env-vars.js';

const os = routerFor(personalContract);
const noStore = <T>(c: RequestContext, value: T): T => {
  c.responseHeaders.set('cache-control', 'no-store');
  return value;
};

type RunFilter = Parameters<typeof repo.runs.listPersonalRunsForExport>[1];
const runQuery = (
  c: RequestContext,
  q: { days: number; agentId?: string | undefined; status?: RunFilter['status']; trigger?: RunFilter['trigger'] },
  now: Date,
): RunFilter => ({
  businessId: requireUser(c).businessId,
  since: utcWindowStart(q.days, now),
  until: now,
  ...(q.agentId !== undefined && { agentId: q.agentId }),
  ...(q.status !== undefined && { status: q.status }),
  ...(q.trigger !== undefined && { trigger: q.trigger }),
});

export const personalRouter = os.router({
  outputShares: os.outputShares.handler(async ({ input: { query: q }, context: c }) => {
    const page = requireCursorPage(
      await repo.chat.listActiveOutputSharesOwnedBy(c.db, {
        businessId: requireUser(c).businessId,
        limit: q.limit,
        ...cursorOption(q.cursor),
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
      return noStore(c, { days, since, until: now, ...summary });
    },
  ),
  runs: os.runs.handler(async ({ input: { query: q }, context: c }) =>
    noStore(
      c,
      requireCursorPage(
        await repo.runs.listPersonalRuns(c.db, {
          ...runQuery(c, q, new Date()),
          limit: q.limit,
          ...cursorOption(q.cursor),
        }),
      ),
    ),
  ),
  exportRuns: os.exportRuns.handler(async ({ input: { query: q }, context: c }) => {
    const now = new Date();
    const { items, truncated } = await repo.runs.listPersonalRunsForExport(c.db, runQuery(c, q, now));
    return noStore(c, { format: 'agentport/personal-usage@1', exportedAt: now, items, truncated });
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
      requireCursorPage(
        await repo.chat.listConversations(c.db, {
          ...(q.agentId !== undefined && { agentId: q.agentId }),
          limit: q.limit,
          ...cursorOption(q.cursor),
          access: { businessId: requireUser(c).businessId, scopes: ['own_data'] },
        }),
      ),
    ),
  ),
  listEnvVars: os.listEnvVars.handler(async ({ input: { query: q }, context: c }) =>
    noStore(c, await listUserEnvVars(c, q.scope)),
  ),
  upsertEnvVar: os.upsertEnvVar.handler(async ({ input: { body }, context: c }) =>
    noStore(c, await upsertUserEnvVar(c, body)),
  ),
  deleteEnvVar: os.deleteEnvVar.handler(async ({ input: { params }, context: c }) => {
    await deleteUserEnvVar(c, params.id);
  }),
});
