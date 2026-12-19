import { governanceContract } from '@agentport/contract/governance';
import { repo } from '@agentport/db';

import { requireUser } from '../../http/access.js';
import { auditedMutation } from '../../http/audit.js';
import { routerFor } from '../../http/orpc.js';
import { cursorOption, requireCursorPage } from '../../http/pagination.js';

const [os, g] = [routerFor(governanceContract), repo.governance];
const gKey = (x: { resourceKind: string; resourceId: string; businessId: string }) =>
  `${x.resourceKind}:${x.resourceId}:${x.businessId}`;
const sPage = (q: { q?: string | undefined; cursor?: string | undefined; limit: number }) => ({
  ...(q.q !== undefined && { q: q.q }),
  limit: q.limit,
  ...cursorOption(q.cursor),
});

export const governanceRouter = os.router({
  departments: {
    list: os.departments.list.handler(async ({ context: c, input: { query } }) =>
      requireCursorPage(await g.listDepartments(c.db, query)),
    ),
    create: os.departments.create.handler(({ context: c, input: { body } }) =>
      auditedMutation(
        c,
        { domain: 'governance', action: 'department.create', target: (r: { id: string }) => r.id, input: body },
        (tx) => g.createDepartment(tx, body),
      ),
    ),
    update: os.departments.update.handler(({ context: c, input: { params: p, body } }) =>
      auditedMutation(c, { domain: 'governance', action: 'department.update', target: p.id, input: body }, (tx) =>
        g.updateDepartment(tx, p.id, body),
      ),
    ),
    remove: os.departments.remove.handler(({ context: c, input: { params: p } }) =>
      auditedMutation(c, { domain: 'governance', action: 'department.delete', target: p.id }, (tx) =>
        g.deleteDepartment(tx, p.id),
      ),
    ),
    members: os.departments.members.handler(({ context: c, input: { params: p, body } }) =>
      auditedMutation(c, { domain: 'governance', action: 'department.members', target: p.id, input: body }, (tx) =>
        g.setDepartmentMembers(tx, p.id, body),
      ),
    ),
  },
  budgets: {
    list: os.budgets.list.handler(async ({ context: c, input: { query } }) =>
      requireCursorPage(await g.listBudgetStatuses(c.db, query)),
    ),
    upsert: os.budgets.upsert.handler(({ context: c, input: { body } }) =>
      auditedMutation(
        c,
        { domain: 'governance', action: 'budget.upsert', target: (r: { id: string }) => r.id, input: body },
        (tx) => g.upsertBudget(tx, body),
      ),
    ),
    remove: os.budgets.remove.handler(({ context: c, input: { params: p } }) =>
      auditedMutation(c, { domain: 'governance', action: 'budget.delete', target: p.id }, (tx) =>
        g.deleteBudget(tx, p.id),
      ),
    ),
  },
  resourceGrants: {
    list: os.resourceGrants.list.handler(({ context: c, input: { query: q } }) =>
      g.listResourceGrants(c.db, q.resourceKind, q.resourceId),
    ),
    upsert: os.resourceGrants.upsert.handler(({ context: c, input: { body } }) =>
      auditedMutation(
        c,
        { domain: 'governance', action: 'resource_grant.upsert', target: gKey(body), input: body },
        (tx) => g.upsertResourceGrant(tx, body),
      ),
    ),
    remove: os.resourceGrants.remove.handler(({ context: c, input: { query: q } }) =>
      auditedMutation(c, { domain: 'governance', action: 'resource_grant.delete', target: gKey(q) }, (tx) =>
        g.deleteResourceGrant(tx, q.resourceKind, q.resourceId, q.businessId),
      ),
    ),
  },
  resources: os.resources.handler(async ({ context: c, input: { query: q } }) =>
    requireCursorPage(await g.listGovernanceResources(c.db, q.resourceKind, sPage(q))),
  ),
  identities: os.identities.handler(async ({ context: c, input: { query: q } }) =>
    requireCursorPage(await repo.access.listIdentityPage(c.db, sPage(q))),
  ),
  handover: {
    checklist: os.handover.checklist.handler(({ context: c, input: { params } }) =>
      g.handoverChecklist(c.db, params.businessId),
    ),
    transfer: os.handover.transfer.handler(({ context: c, input: { params: p, body } }) =>
      auditedMutation(
        c,
        {
          domain: 'governance',
          action: 'handover.transfer',
          target: `${p.businessId}->${body.toBusinessId}`,
          input: (r: { transferred: unknown }) => r.transferred,
        },
        (tx) => g.transferAll(tx, p.businessId, body.toBusinessId),
      ),
    ),
  },
  costSummary: os.costSummary.handler(({ context: c, input: { query } }) => g.costSummary(c.db, query)),
  alerts: {
    get: os.alerts.get.handler(({ context: c }) => g.getAlertSettings(c.db)),
    update: os.alerts.update.handler(({ context: c, input: { body } }) =>
      auditedMutation(c, { domain: 'governance', action: 'alerts.update', target: 'platform', input: body }, (tx) =>
        g.updateAlertSettings(tx, body, requireUser(c).businessId),
      ),
    ),
  },
});
