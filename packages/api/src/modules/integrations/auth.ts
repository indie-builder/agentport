import * as C from '@agentport/core';
import { fail, notFound } from '@agentport/core';
import { idSuffix, repo } from '@agentport/db';
import type * as S from '@agentport/shared';

import { authorize, authorizeObject } from '../../http/access.js';
import {
  authApiToken,
  type AuthenticatedApiToken,
  ensureTokenAgentAllowed,
  loadPrincipal,
} from '../../http/api-token.js';
import type { RequestContext as Ctx } from '../../http/context.js';
import { startRun } from '../chat/use-cases.js';
import { authorizeRun } from '../runs/access.js';

export { type AuthenticatedApiToken, authApiToken, loadPrincipal };

export async function authorizeExternalRun(
  ctx: Ctx,
  tok: Pick<AuthenticatedApiToken, 'ownerBusinessId' | 'allowedAgentIds'>,
  runId: string,
  perm: 'runs.read' | 'runs.cancel',
) {
  const run = await authorizeRun(ctx, runId, perm);
  if (run.initiatedBy !== tok.ownerBusinessId) notFound('run');
  ensureTokenAgentAllowed(tok, run.agentId);
  return run;
}

export interface SubmitExternalRunInput {
  principal: Extract<S.Principal, { kind: 'user' }>;
  sourceKind: S.IntegrationSourceKind;
  sourceId: string;
  idempotencyKey: string | undefined;
  maxConcurrentRuns?: number | null | undefined;
  run: {
    agentId: string;
    message: string;
    conversationId?: string | undefined;
    metadata?: Record<string, string> | undefined;
  };
  action: string;
  auditInput: Record<string, unknown>;
}

export async function submitExternalRun(ctx: Ctx, input: SubmitExternalRunInput) {
  const { sourceKind, sourceId, idempotencyKey } = input;
  const { agentId, message, conversationId, metadata } = input.run;
  const normalizedMeta = metadata ?? {};
  const authz = (perm: S.PermissionId, res?: S.AccessResource, m?: string) =>
    m === undefined ? authorize(ctx, perm, res) : authorizeObject(ctx, perm, res ?? {}, m);
  const hash = C.sha256Hex(
    C.canonicalJson({
      agentId,
      message,
      conversationId: conversationId ?? null,
      metadata: normalizedMeta,
    }),
  );
  if (idempotencyKey !== undefined) ctx.responseHeaders.set('idempotency-key', idempotencyKey);
  const ext =
    idempotencyKey === undefined
      ? undefined
      : {
          sourceKind,
          sourceId,
          idempotencyKey,
          requestHash: hash,
          expiresAt: new Date(Date.now() + 86_400_000),
        };
  const { db, client, config, log, requestId } = ctx;
  const inMsg = { agentId, message, ...(conversationId !== undefined && { conversationId }) };
  const deps = { db, client, config, log, requestId, authorize: authz };
  let res: Awaited<ReturnType<typeof startRun>>;
  try {
    res = await startRun(input.principal, inMsg, deps, {
      trigger: 'event',
      auditInput: input.auditInput,
      ...(input.maxConcurrentRuns !== undefined && { maxConcurrentRuns: input.maxConcurrentRuns }),
      ...(ext !== undefined && { externalRequest: ext }),
      ...(metadata !== undefined && { metadata }),
    });
  } catch (err) {
    if (C.isAppError(err) && err.code === 'RATE_LIMITED' && !ctx.responseHeaders.has('retry-after')) {
      ctx.responseHeaders.set('retry-after', '5');
    }
    throw err;
  }
  if (!res) fail('INTERNAL_ERROR', '运行创建失败');
  const replayed = 'replayed' in res && res.replayed === true;
  let status: S.RunStatus = 'queued';
  let resultMetadata: Record<string, string> = normalizedMeta;
  if (replayed) {
    ctx.responseHeaders.set('idempotency-replayed', 'true');
    const run = (await repo.chat.getRun(db, res.runId)) ?? fail('INTERNAL_ERROR', C.ORIGINAL_RUN_UNAVAILABLE_MESSAGE);
    status = run.status;
    resultMetadata = run.metadata;
  }
  const dedupeKey = `aud_extsub_${idSuffix(res.runId)}`;
  await repo.audit.writeAudit(db, log, {
    actor: input.principal.businessId,
    action: input.action,
    target: res.runId,
    input: input.auditInput,
    status: 'ok',
    requestId,
    dedupeKey,
  });
  return {
    runId: res.runId,
    conversationId: res.conversationId,
    status,
    metadata: resultMetadata,
  };
}
