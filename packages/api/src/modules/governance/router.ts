import { governanceContract } from '@agentport/contract/governance';
import { fail } from '@agentport/core';
import { repo, schema } from '@agentport/db';
import type * as S from '@agentport/shared';
import { eq } from 'drizzle-orm';

import { requireUser } from '../../http/access.js';
import { auditedMutation } from '../../http/audit.js';
import { routerFor } from '../../http/orpc.js';
import { cursorOption, requireCursorPage } from '../../http/pagination.js';

const [os, g, il] = [routerFor(governanceContract), repo.governance, repo.inviteLinks];

const generateInviteCode = () =>
  crypto.getRandomValues(new Uint8Array(24)).toBase64({ alphabet: 'base64url', omitPadding: true });

function toWireInviteLink(row: repo.inviteLinks.InviteLinkRow): S.InviteLink {
  return {
    id: row.id,
    code: row.code,
    label: row.label,
    roleId: row.roleId,
    roleName: row.roleName ?? null,
    departmentId: row.departmentId,
    departmentName: row.departmentName ?? null,
    maxUses: row.maxUses,
    usedCount: row.usedCount,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
  };
}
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
  systemSettings: {
    get: os.systemSettings.get.handler(({ context: c }) => g.getSystemSettings(c.db)),
    update: os.systemSettings.update.handler(({ context: c, input: { body } }) =>
      auditedMutation(
        c,
        { domain: 'governance', action: 'system_settings.update', target: 'platform', input: body },
        (tx) => g.updateSystemSettings(tx, body, requireUser(c).businessId),
      ),
    ),
  },
  inviteLinks: {
    list: os.inviteLinks.list.handler(async ({ context: c, input: { query: q } }) => {
      const page = requireCursorPage(await il.listInviteLinks(c.db, { limit: q.limit, ...cursorOption(q.cursor) }));
      return { items: page.items.map(toWireInviteLink), nextCursor: page.nextCursor };
    }),
    create: os.inviteLinks.create.handler(async ({ context: c, input: { body } }) => {
      const createdBy = requireUser(c).businessId;
      const expiresAt = body.expiresAt ? new Date(body.expiresAt) : null;
      if (expiresAt !== null && expiresAt.getTime() <= Date.now()) {
        fail('INVALID_INPUT', '邀请链接过期时间必须晚于当前时间', { path: '/body/expiresAt' });
      }
      const row = await auditedMutation(
        c,
        {
          domain: 'governance',
          action: 'invite_link.create',
          target: (r: repo.inviteLinks.InviteLinkRow) => r.id,
          input: {
            label: body.label ?? null,
            roleId: body.roleId,
            departmentId: body.departmentId ?? null,
            maxUses: body.maxUses ?? null,
            expiresAt: expiresAt?.toISOString() ?? null,
          },
        },
        async (tx) => {
          if (!(await repo.access.roleExists(tx, body.roleId))) {
            fail('INVALID_INPUT', '邀请链接指定的角色不存在', { path: '/body/roleId' });
          }
          if (body.departmentId != null) {
            const [dept] = await tx
              .select({ id: schema.departments.id })
              .from(schema.departments)
              .where(eq(schema.departments.id, body.departmentId))
              .limit(1);
            if (!dept) fail('INVALID_INPUT', '邀请链接指定的部门不存在', { path: '/body/departmentId' });
          }
          return il.createInviteLink(tx, {
            code: generateInviteCode(),
            label: body.label ?? null,
            roleId: body.roleId,
            departmentId: body.departmentId ?? null,
            maxUses: body.maxUses ?? null,
            expiresAt,
            createdBy,
          });
        },
      );
      return toWireInviteLink(row);
    }),
    revoke: os.inviteLinks.revoke.handler(async ({ context: c, input: { params } }) => {
      const row = await auditedMutation(
        c,
        { domain: 'governance', action: 'invite_link.revoke', target: params.id },
        async (tx) => {
          const revoked = await il.revokeInviteLink(tx, params.id);
          if (revoked) return revoked;
          const [exists] = await tx
            .select({ id: schema.inviteLinks.id })
            .from(schema.inviteLinks)
            .where(eq(schema.inviteLinks.id, params.id))
            .limit(1);
          if (exists) fail('CONFLICT', '该邀请链接已被撤销');
          fail('NOT_FOUND', '邀请链接不存在');
        },
      );
      return toWireInviteLink(row);
    }),
  },
});
