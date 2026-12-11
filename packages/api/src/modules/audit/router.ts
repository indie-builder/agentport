import { auditContract } from '@agentport/contract/audit';
import { repo } from '@agentport/db';

import { routerFor } from '../../http/orpc.js';
import { requireCursorPage } from '../../http/pagination.js';
import { auditOptions } from './http.js';

const os = routerFor(auditContract);

export const auditRouter = os.router({
  list: os.list.handler(async ({ input: { query }, context: c }) =>
    requireCursorPage(await repo.audit.listAuditPage(c.db, auditOptions(query))),
  ),
  verify: os.verify.handler(({ input: { query: q }, context: c }) =>
    repo.audit.verifyAuditChain(c.db, {
      ...(q.afterSeq !== undefined && { afterSeq: q.afterSeq }),
      ...(q.limit !== undefined && { limit: q.limit }),
    }),
  ),
});
