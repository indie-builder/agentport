import { notFound } from '@agentport/core';
import { repo, type Transaction } from '@agentport/db';
import { grantDependencies, type PermissionId } from '@agentport/shared';

import { authorize } from '../../http/access.js';
import type { AuditedMutationOptions } from '../../http/audit.js';
import { actorOf, type RequestContext } from '../../http/context.js';
import { rethrowConflict } from '../../http/errors.js';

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

export async function draftAuditedTx<T>(
  ctx: RequestContext,
  agentId: string,
  audit: AuditedMutationOptions<T>,
  fn: (tx: Transaction) => Promise<T>,
): Promise<T> {
  const { conflict } = audit;
  const run = () =>
    repo.agents.retryOnVersionConflict(() =>
      ctx.db.transaction(async (tx) => {
        const res = await fn(tx);
        if (res) {
          await repo.agents.recordDraftVersionTx(tx, agentId, null);
          const target = typeof audit.target === 'function' ? audit.target(res) : audit.target;
          const input = typeof audit.input === 'function' ? (audit.input as (r: T) => unknown)(res) : audit.input;
          await repo.audit.writeAuditInTx(tx, {
            actor: actorOf(ctx),
            action: `${audit.domain}.${audit.action}`,
            target,
            input,
            status: 'ok',
            requestId: ctx.requestId,
          });
        }
        return res;
      }),
    );
  return conflict ? run().catch((err) => rethrowConflict(err, conflict.unique, conflict.reference)) : run();
}
