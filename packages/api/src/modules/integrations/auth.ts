import * as C from '@agentport/core';
import { fail, notFound } from '@agentport/core';
import { idSuffix, repo } from '@agentport/db';
import type * as S from '@agentport/shared';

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
  if (idempotencyKey !== undefined) ctx.responseHeaders.set('idempotency-key', idempotencyKey);
  const requestHash = C.sha256Hex(
    C.canonicalJson({ agentId, message, conversationId: conversationId ?? null, metadata: normalizedMeta }),
  );
  const ext = idempotencyKey
    ? { sourceKind, sourceId, idempotencyKey, requestHash, expiresAt: new Date(Date.now() + 86_400_000) }
    : undefined;
  let res: Awaited<ReturnType<typeof startRun>>;
  try {
    const body = { agentId, message, ...(conversationId !== undefined && { conversationId }) };
    const opts = {
      trigger: 'event' as const,
      auditInput: input.auditInput,
      ...(input.maxConcurrentRuns !== undefined && { maxConcurrentRuns: input.maxConcurrentRuns }),
      ...(ext && { externalRequest: ext }),
      ...(metadata && { metadata }),
    };
    res = await startRun(input.principal, body, ctx, opts);
  } catch (err) {
    if (C.isAppError(err) && err.code === 'RATE_LIMITED' && !ctx.responseHeaders.has('retry-after'))
      ctx.responseHeaders.set('retry-after', '5');
    throw err;
  }
  if (!res) fail('INTERNAL_ERROR', '运行创建失败');
  let [status, resultMetadata]: [S.RunStatus, Record<string, string>] = ['queued', normalizedMeta];
  if ('replayed' in res && res.replayed === true) {
    ctx.responseHeaders.set('idempotency-replayed', 'true');
    const run =
      (await repo.chat.getRun(ctx.db, res.runId)) ?? fail('INTERNAL_ERROR', C.ORIGINAL_RUN_UNAVAILABLE_MESSAGE);
    [status, resultMetadata] = [run.status, run.metadata];
  }
  const aud = {
    actor: input.principal.businessId,
    action: input.action,
    target: res.runId,
    input: input.auditInput,
    status: 'ok' as const,
    requestId: ctx.requestId,
    dedupeKey: `aud_extsub_${idSuffix(res.runId)}`,
  };
  await repo.audit.writeAudit(ctx.db, ctx.log, aud);
  return { runId: res.runId, conversationId: res.conversationId, status, metadata: resultMetadata };
}
