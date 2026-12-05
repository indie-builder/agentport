import { auditContract } from '@agentport/contract/audit';
import { repo } from '@agentport/db';

import { routerFor } from '../../http/orpc.js';
import { mapPage } from '../../http/pagination.js';
import { auditOptions, toAuditItem } from './http.js';

const os = routerFor(auditContract);

export const auditRouter = os.router({
  list: os.list.handler(async ({ input: { query }, context: c }) =>
    mapPage(await repo.audit.listAuditPage(c.db, auditOptions(query)), toAuditItem),
  ),
  verify: os.verify.handler(({ input: { query: q }, context: c }) =>
    repo.audit.verifyAuditChain(c.db, {
      ...(q.afterSeq !== undefined && { afterSeq: q.afterSeq }),
      ...(q.limit !== undefined && { limit: q.limit }),
    }),
  ),
});
