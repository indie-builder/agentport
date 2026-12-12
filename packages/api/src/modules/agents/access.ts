import { notFound } from '@agentport/core';
import { repo, type Transaction } from '@agentport/db';
import { grantDependencies, type PermissionId } from '@agentport/shared';

import { authorize } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';

export async function authorizeAgent(
  context: RequestContext,
  row: repo.agents.AgentRow,
  permissionIds: PermissionId | PermissionId[],
): Promise<void> {
  const res = { agentId: row.id, createdBy: row.createdBy };
  for (const id of Array.isArray(permissionIds) ? permissionIds : [permissionIds]) {
    await authorize(context, id, res);
    for (const dep of grantDependencies(id)) await authorize(context, dep, res);
  }
}

export async function authorizedAgent(
  context: RequestContext,
  id: string,
  permissionIds: PermissionId | PermissionId[],
): Promise<repo.agents.AgentRow> {
  const row = await repo.agents.getAgent(context.db, id);
  if (!row) notFound('agent');
  await authorizeAgent(context, row, permissionIds);
  return row;
}

export const draftTx = <T>(ctx: RequestContext, agentId: string, fn: (tx: Transaction) => Promise<T>): Promise<T> =>
  repo.agents.retryOnVersionConflict(() =>
    ctx.db.transaction(async (tx) => {
      const res = await fn(tx);
      if (res) await repo.agents.recordDraftVersionTx(tx, agentId, null);
      return res;
    }),
  );
