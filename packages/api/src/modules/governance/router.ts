import { governanceContract } from '@agentport/contract/governance';
import { repo } from '@agentport/db';
import { requireUser } from '../../http/access.js';
import { domainAudit } from '../../http/audit.js';
import type { RequestContext } from '../../http/context.js';
import { routerFor } from '../../http/orpc.js';
import { cursorOption, requireCursorPage } from '../../http/pagination.js';

const os = routerFor(governanceContract);
const g = repo.governance;
const audit = domainAudit('governance');

async function aud<T>(c: RequestContext, act: string, tgt: string, res: T, body?: unknown) {
  await audit(c, act, tgt, body);
  return res;
}

const gKey = (x: { resourceKind: string; resourceId: string; businessId: string }) =>
  `${x.resourceKind}:${x.resourceId}:${x.businessId}`;
const sPage = (q: { q?: string | undefined; cursor?: string | undefined; limit: number }) => ({
  ...(q.q !== undefined && { q: q.q }),
  ...cursorOption(q.cursor),
  limit: q.limit,
});

export const governanceRouter = os.router({
  departments: {
    list: os.departments.list.handler(async ({ context: c, input: { query } }) =>
      requireCursorPage(await g.listDepartments(c.db, query)),
    ),
    create: os.departments.create.handler(async ({ context: c, input: { body } }) => {
      const r = await g.createDepartment(c.db, body);
      return aud(c, 'department.create', r.id, r, body);
    }),
    update: os.departments.update.handler(async ({ context: c, input: { params: p, body } }) =>
      aud(c, 'department.update', p.id, await g.updateDepartment(c.db, p.id, body), body),
    ),
    remove: os.departments.remove.handler(async ({ context: c, input: { params: p } }) => {
      await g.deleteDepartment(c.db, p.id);
      await audit(c, 'department.delete', p.id);
    }),
    members: os.departments.members.handler(async ({ context: c, input: { params: p, body } }) =>
      aud(c, 'department.members', p.id, await g.setDepartmentMembers(c.db, p.id, body), body),
    ),
  },
  budgets: {
    list: os.budgets.list.handler(async ({ context: c, input: { query } }) =>
      requireCursorPage(await g.listBudgetStatuses(c.db, query)),
    ),
    upsert: os.budgets.upsert.handler(async ({ context: c, input: { body } }) => {
      const r = await g.upsertBudget(c.db, body);
      return aud(c, 'budget.upsert', r.id, r, body);
    }),
    remove: os.budgets.remove.handler(async ({ context: c, input: { params: p } }) => {
      await g.deleteBudget(c.db, p.id);
      await audit(c, 'budget.delete', p.id);
    }),
  },
  resourceGrants: {
    list: os.resourceGrants.list.handler(({ context: c, input: { query: q } }) =>
      g.listResourceGrants(c.db, q.resourceKind, q.resourceId),
    ),
    upsert: os.resourceGrants.upsert.handler(async ({ context: c, input: { body } }) =>
      aud(c, 'resource_grant.upsert', gKey(body), await g.upsertResourceGrant(c.db, body), body),
    ),
    remove: os.resourceGrants.remove.handler(async ({ context: c, input: { query: q } }) => {
      await g.deleteResourceGrant(c.db, q.resourceKind, q.resourceId, q.businessId);
      await audit(c, 'resource_grant.delete', gKey(q));
    }),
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
    transfer: os.handover.transfer.handler(async ({ context: c, input: { params: p, body } }) => {
      const r = await g.transferAll(c.db, p.businessId, body.toBusinessId);
      return aud(c, 'handover.transfer', `${p.businessId}->${body.toBusinessId}`, r, r.transferred);
    }),
  },
  costSummary: os.costSummary.handler(({ context: c, input: { query } }) =>
    g.costSummary(c.db, query),
  ),
  alerts: {
    get: os.alerts.get.handler(({ context: c }) => g.getAlertSettings(c.db)),
    update: os.alerts.update.handler(async ({ context: c, input: { body } }) =>
      aud(
        c,
        'alerts.update',
        'platform',
        await g.updateAlertSettings(c.db, body, requireUser(c).businessId),
        body,
      ),
    ),
  },
});
