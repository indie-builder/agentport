import { auditContract } from '@agentport/contract/audit';
import { repo } from '@agentport/db';
import { implement } from '@orpc/server';
import type { RequestContext } from '../../http/context.js';
import { mapCursorPage } from '../../http/route-helpers.js';
import { auditOptions, toAuditItem as toItem } from './http.js';

const os = implement(auditContract).$context<RequestContext>();

export const auditRouter = os.router({
  list: os.list.handler(async ({ input, context }) =>
    mapCursorPage(await repo.audit.listAuditPage(context.db, auditOptions(input.query)), toItem),
  ),
  verify: os.verify.handler(async ({ input, context }) =>
    repo.audit.verifyAuditChain(context.db, {
      ...(input.query.afterSeq === undefined ? {} : { afterSeq: input.query.afterSeq }),
      ...(input.query.limit === undefined ? {} : { limit: input.query.limit }),
    }),
  ),
});
