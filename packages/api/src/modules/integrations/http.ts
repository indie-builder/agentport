import { timingSafeEqual } from 'node:crypto';

import * as C from '@agentport/core';
import { fail, notFound } from '@agentport/core';
import { idSuffix, repo } from '@agentport/db';
import * as S from '@agentport/shared';
import type { Context, Hono } from 'hono';

import { authorize, authorizeObject, requireUser } from '../../http/access.js';
import { bearerToken } from '../../http/bearer.js';
import { requestBodyLimit } from '../../http/body-limit.js';
import { type HttpEnv, type RequestContext as Ctx, requestContext } from '../../http/context.js';
import { INVALID_JSON_BODY_MESSAGE } from '../../http/errors.js';
import { readIdempotencyKey } from '../../http/idempotency.js';
import { access } from '../../http/middleware.js';
import { isoDates } from '../../lib/iso.js';
import { principalOf } from '../auth/session.js';
import { startRun } from '../chat/use-cases.js';
import { authorizeRun } from '../runs/access.js';

const bodyLimit = requestBodyLimit(1_048_576);
const svc = (boundary: 'api-token' | 'webhook', reason: string) => access({ kind: 'service', boundary, reason });
function parseJsonBody<T>(raw: string, schema: { parse(v: unknown): T }): T {
  let val: unknown;
  try {
    val = JSON.parse(raw);
  } catch {
    fail('INVALID_INPUT', INVALID_JSON_BODY_MESSAGE);
  }
  return schema.parse(val);
}
function verifySig(secret: string, ts: string | undefined, sig: string | undefined, raw: string) {
  if (!ts || !sig || !/^\d{10}$|^\d{13}$/.test(ts)) return false;
  const ms = ts.length === 13 ? Number(ts) : Number(ts) * 1000;
  if (Math.abs(Date.now() - ms) > 300_000) return false;
  const mac = new Bun.CryptoHasher('sha256', secret).update(`${ts}.${raw}`).digest('hex');
  const [exp, act] = [Buffer.from(`sha256=${mac}`), Buffer.from(sig)];
  return exp.length === act.length && timingSafeEqual(exp, act);
}
async function loadPrincipal(ctx: Ctx, uid: string, msg: string) {
  const u = await repo.access.getAuthUserForPrincipal(ctx.db, uid);
  if (!u || u.disabled) fail('UNAUTHORIZED', msg);
  const p = await principalOf(ctx, u);
  ctx.principal = p;
  return p;
}
async function authApiToken(ctx: Ctx, scope: S.IntegrationScope) {
  try {
    const tok = bearerToken(ctx.request.headers.get('authorization') ?? undefined);
    if (tok === undefined) fail('UNAUTHORIZED', '缺少 API token');
    const r = await repo.security.getApiTokenByHash(ctx.db, C.sha256Hex(tok));
    if (!r || r.revokedAt !== null || (r.expiresAt !== null && r.expiresAt.getTime() <= Date.now()))
      fail('UNAUTHORIZED', 'API token 无效、已撤销或已过期');
    await loadPrincipal(ctx, r.ownerBusinessId, 'API token 所属账户不可用');
    ctx.apiTokenId = r.id;
    if (!r.scopes.includes(scope)) fail('FORBIDDEN', `API token 缺少 ${scope} 权限`);
    await ctx.limitGlobal();
    await ctx.limit(scope === 'runs.create' ? 60 : 120, `v1.${scope}`);
    const onE = (err: unknown) => ctx.log.warn({ err, tokenId: r.id }, 'api token last used update failed');
    void repo.security.touchApiToken(ctx.db, r.id).catch(onE);
    return r;
  } catch (err) {
    await ctx.limitGlobal();
    throw err;
  }
}
type ExtReq = {
  p: Extract<S.Principal, { kind: 'user' }>;
  src: readonly [S.IntegrationSourceKind, string, string | undefined];
  run: { agentId: string; message: string; conversationId?: string | undefined };
  act: string;
  aud: Record<string, unknown>;
};
async function submitRun(c: Context<HttpEnv>, ctx: Ctx, r: ExtReq) {
  const [sourceKind, sourceId, idempotencyKey] = r.src;
  const { agentId, message, conversationId } = r.run;
  const authz = (perm: S.PermissionId, res?: S.AccessResource, m?: string) =>
    m === undefined ? authorize(ctx, perm, res) : authorizeObject(ctx, perm, res ?? {}, m);
  const hash = C.sha256Hex(JSON.stringify({ agentId, message, conversationId: conversationId ?? null }));
  const ext = idempotencyKey === undefined ? undefined : { sourceKind, sourceId, idempotencyKey, requestHash: hash };
  const { db, client, config, log, requestId } = ctx;
  const inMsg = { agentId, message, ...(conversationId !== undefined && { conversationId }) };
  const extO = ext !== undefined ? { externalRequest: ext } : {};
  const deps = { db, client, config, log, requestId, authorize: authz };
  const res = await startRun(r.p, inMsg, deps, { trigger: 'event', auditInput: r.aud, ...extO });
  if (!res) fail('INTERNAL_ERROR', '运行创建失败');
  const replayed = 'replayed' in res && res.replayed === true;
  let status: S.RunStatus = 'queued';
  if (replayed) {
    const run = (await repo.chat.getRun(db, res.runId)) ?? fail('INTERNAL_ERROR', C.ORIGINAL_RUN_UNAVAILABLE_MESSAGE);
    status = run.status;
  }
  const a1 = { actor: r.p.businessId, action: r.act, target: res.runId, input: r.aud };
  const dedupeKey = `aud_extsub_${idSuffix(res.runId)}`;
  await repo.audit.writeAudit(db, log, { ...a1, status: 'ok', requestId, dedupeKey });
  const rep = replayed ? { replayed: true as const } : {};
  const out = { runId: res.runId, conversationId: res.conversationId, status, ...rep };
  return c.json(S.externalRunAcceptedSchema.parse(out), replayed ? 200 : 202);
}

export function registerIntegrationsHttp(app: Hono<HttpEnv>): void {
  const apiSub = svc('api-token', 'external run submission authenticates with an application API token');
  const apiSt = svc('api-token', 'external run status authenticates with an application API token');
  const whSvc = svc('webhook', 'inbound webhook authenticates with an HMAC signature');
  app.post('/api/v1/runs', bodyLimit, apiSub, async (c) => {
    const ctx = requestContext(c);
    const tok = await authApiToken(ctx, 'runs.create');
    const key = readIdempotencyKey(ctx);
    const raw = await c.req.text().catch(() => fail('INVALID_INPUT', INVALID_JSON_BODY_MESSAGE));
    const run = parseJsonBody(raw, S.externalRunInputSchema);
    const aud = { agentId: run.agentId, tokenId: tok.id, idempotent: key !== undefined };
    const [p, src, act] = [requireUser(ctx), ['api_token', tok.id, key] as const, 'integration.api_run.submitted'];
    return submitRun(c, ctx, { p, src, run, act, aud });
  });
  app.get('/api/v1/runs/:id', apiSt, async (c) => {
    const ctx = requestContext(c);
    const tok = await authApiToken(ctx, 'runs.read');
    const run = await authorizeRun(ctx, c.req.param('id'), 'runs.read');
    if (run.initiatedBy !== tok.ownerBusinessId) notFound('run');
    const pendingAction = S.isActiveRunStatus(run.status) ? await repo.runs.getRunPendingAction(ctx.db, run.id) : null;
    const out = isoDates(run, {
      costUsd: run.costUsd === null ? null : Number(run.costUsd),
      pendingAction,
    });
    return c.json(S.externalRunStatusSchema.parse(out));
  });
  app.post('/api/webhooks/inbound/:id', bodyLimit, whSvc, async (c) => {
    const ctx = requestContext(c);
    try {
      const ep = await repo.security.getInboundWebhookEndpoint(ctx.db, c.req.param('id'));
      if (!ep?.enabled) fail('NOT_FOUND', 'Webhook 端点不存在或已停用');
      const raw = await c.req.text().catch(() => fail('INVALID_INPUT', INVALID_JSON_BODY_MESSAGE));
      const secret = (await C.decryptSecrets(ep.secretEncrypted, ctx.config.APP_SECRET_KEY)).secret ?? '';
      const [ts, sig] = [c.req.header('x-agentport-timestamp'), c.req.header('x-agentport-signature')];
      if (!verifySig(secret, ts, sig, raw)) fail('UNAUTHORIZED', 'Webhook 签名校验失败');
      const data = parseJsonBody(raw, S.inboundWebhookPayloadSchema);
      const hk = c.req.header('idempotency-key');
      if (hk !== undefined && hk !== data.eventId) fail('INVALID_INPUT', 'Idempotency-Key 必须与 eventId 一致');
      const p = await loadPrincipal(ctx, ep.ownerBusinessId, 'Webhook 端点所属账户不可用');
      await ctx.limitGlobal();
      const run = { agentId: ep.agentId, message: data.message, conversationId: data.conversationId };
      const [src, act] = [['webhook', ep.id, data.eventId] as const, 'integration.webhook.triggered'];
      return await submitRun(c, ctx, {
        p,
        src,
        run,
        act,
        aud: { endpointId: ep.id, eventId: data.eventId },
      });
    } catch (err) {
      await ctx.limitGlobal();
      throw err;
    }
  });
}
