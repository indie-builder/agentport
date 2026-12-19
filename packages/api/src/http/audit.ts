import { repo, type Transaction } from '@agentport/db';
import type { PermissionId } from '@agentport/shared';

import { actorOf, type RequestContext } from './context.js';
import { rethrowConflict } from './errors.js';

interface WarnLogger {
  warn: (obj: object, msg: string) => void;
}

export async function writeCrossUserAudit(
  db: Parameters<typeof repo.audit.writeAudit>[0],
  logger: WarnLogger,
  input: {
    actor: string;
    permissionId: PermissionId;
    subjectBusinessId: string;
    target?: string;
    requestId: string;
  },
): Promise<void> {
  await repo.audit.writeAudit(db, logger, {
    actor: input.actor,
    actorKind: 'user',
    subjectBusinessId: input.subjectBusinessId,
    action: `access.cross_user.${input.permissionId}`,
    ...(input.target === undefined ? {} : { target: input.target }),
    status: 'ok',
    requestId: input.requestId,
  });
}

export function domainAudit(domain: string) {
  return async (context: RequestContext, action: string, target: string, input?: unknown): Promise<void> => {
    await repo.audit.writeAudit(context.db, context.log, {
      actor: actorOf(context),
      action: `${domain}.${action}`,
      target,
      input,
      status: 'ok',
      requestId: context.requestId,
    });
  };
}

export interface AuditedMutationOptions<T> {
  domain: string;
  action: string;
  target: string | ((result: T) => string);
  input?: unknown;
  conflict?: {
    unique: string;
    reference?: { code: 'INVALID_INPUT' | 'INVALID_REFERENCE'; message: string };
  };
}

export async function auditedMutation<T>(
  ctx: RequestContext,
  opts: AuditedMutationOptions<T>,
  run: (tx: Transaction) => Promise<T>,
): Promise<T> {
  const { conflict } = opts;
  const runInTx = () =>
    ctx.db.transaction(async (tx) => {
      const result = await run(tx);
      const target = typeof opts.target === 'function' ? opts.target(result) : opts.target;
      const input = typeof opts.input === 'function' ? (opts.input as (r: T) => unknown)(result) : opts.input;
      await repo.audit.writeAuditInTx(tx, {
        actor: actorOf(ctx),
        action: `${opts.domain}.${opts.action}`,
        target,
        input,
        status: 'ok',
        requestId: ctx.requestId,
      });
      return result;
    });
  return conflict ? runInTx().catch((err) => rethrowConflict(err, conflict.unique, conflict.reference)) : runInTx();
}
