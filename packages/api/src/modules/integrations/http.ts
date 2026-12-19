import * as C from '@agentport/core';
import { fail } from '@agentport/core';
import { repo } from '@agentport/db';
import * as S from '@agentport/shared';
import type { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';

import { requirePermission, requireUser } from '../../http/access.js';
import { bearerToken } from '../../http/bearer.js';
import { requestBodyLimit } from '../../http/body-limit.js';
import * as H from '../../http/context.js';
import { INVALID_JSON_BODY_MESSAGE } from '../../http/errors.js';
import { readIdempotencyKey } from '../../http/idempotency.js';
import { access } from '../../http/middleware.js';
import { beginSse } from '../../http/sse.js';
import * as O from '../../lib/outputs.js';
import { subscribeWebhookLive } from '../../queue/producer.js';
import { sendOutputDownload } from '../chat/access.js';
import { openSse, sseUnavail, streamRunSse } from '../runs/stream.js';
import { authApiToken, authorizeExternalRun, loadPrincipal, submitExternalRun } from './auth.js';
import { registerEmbedHttp } from './embed-http.js';
import { registerImHttp } from './im-http.js';

const bodyLimit = requestBodyLimit(1_048_576);
const svc = (boundary: 'api-token' | 'webhook', reason: string) => access({ kind: 'service', boundary, reason });
const payloadAgentSchema = z.object({ data: z.object({ agentId: z.string() }) });
const runIdReq = z.object({ params: z.object({ id: S.typeIdSchema('run') }) });
const outputReq = z.object({
  params: z.object({ id: S.typeIdSchema('run') }),
  query: z.object({ path: S.outputPathSchema }),
});

function parseJsonBody<T>(raw: string, schema: { parse(v: unknown): T }): T {
  try {
    return schema.parse(JSON.parse(raw));
  } catch (err) {
    if (err instanceof SyntaxError) fail('INVALID_INPUT', INVALID_JSON_BODY_MESSAGE);
    throw err;
  }
}
const ALLOWED_WEBHOOK_EVENTS = new Set<string>(S.webhookEventTypeSchema.options);
function parseEventFilter(raw: string | undefined): Set<S.WebhookEventType> | null {
  if (!raw?.trim()) return null;
  const parsed = raw
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean)
    .map((v) =>
      ALLOWED_WEBHOOK_EVENTS.has(v)
        ? (v as S.WebhookEventType)
        : fail('INVALID_INPUT', `不支持的事件类型: ${v}`, { path: '/query/events' }),
    );
  return parsed.length ? new Set(parsed) : null;
}

export function registerIntegrationsHttp(app: Hono<H.HttpEnv>, deps: H.NativeHttpDependencies): void {
  const apiRunsRead = svc('api-token', 'external run stream and output download authenticate with an API token');
  const whSvc = svc('webhook', 'inbound webhook authenticates with an HMAC signature');
  const liveStreamSvc = svc('api-token', 'live webhook stream authenticates via API token or session cookie');

  registerEmbedHttp(app, deps);
  registerImHttp(app);

  app.get('/api/v1/runs/:id/events', apiRunsRead, async (c) => {
    const ctx = H.requestContext(c);
    const tok = await authApiToken(ctx, 'runs.read');
    const { id: runId } = H.parseRequest(c, runIdReq).params;
    const initialRun = await authorizeExternalRun(ctx, tok, runId, 'runs.read');
    return streamRunSse(c, deps, runId, initialRun, {
      load: async () => {
        const cur = await repo.chat.getRun(ctx.db, runId);
        if (cur === null || cur.channelId !== null || cur.initiatedBy !== tok.ownerBusinessId)
          return sseUnavail('missing');
        if (tok.allowedAgentIds !== null && !tok.allowedAgentIds.includes(cur.agentId)) return sseUnavail('forbidden');
        return { kind: 'run' as const, run: cur };
      },
      unavailableMsg: (r) =>
        r === 'missing' ? '运行记录已不存在，已停止接收。' : '当前 API token 已无权读取该运行，已停止接收。',
      prefix: 'v1.sse',
    });
  });

  app.get('/api/v1/runs/:id/outputs/download', apiRunsRead, async (c) => {
    const ctx = H.requestContext(c);
    const tok = await authApiToken(ctx, 'runs.read');
    const {
      params: { id: runId },
      query: { path },
    } = H.parseRequest(c, outputReq);
    const run = await authorizeExternalRun(ctx, tok, runId, 'runs.read');
    const slug = (await repo.agents.findAgentSlug(ctx.db, run.agentId)) ?? fail('NOT_FOUND', O.OUTPUT_MISSING_MESSAGE);
    return sendOutputDownload(
      await O.statWorkspaceOutput(ctx, { slug, conversationId: run.conversationId, runId, path }),
    );
  });

  app.post('/api/webhooks/inbound/:id', bodyLimit, whSvc, async (c) => {
    const ctx = H.requestContext(c);
    try {
      const ep = await repo.security.getInboundWebhookEndpoint(ctx.db, c.req.param('id'));
      if (!ep?.enabled) fail('NOT_FOUND', 'Webhook 端点不存在或已停用');
      const raw = await c.req.text().catch(() => fail('INVALID_INPUT', INVALID_JSON_BODY_MESSAGE));
      const key = ctx.config.APP_SECRET_KEY;
      const prevValid =
        ep.previousSecretEncrypted && ep.previousSecretExpiresAt && ep.previousSecretExpiresAt.getTime() > Date.now();
      const enc = [
        ep.secretEncrypted,
        ...(prevValid && ep.previousSecretEncrypted ? [ep.previousSecretEncrypted] : []),
      ];
      const secrets = (await Promise.all(enc.map((s) => C.decryptSecrets(s, key))))
        .map((d) => d.secret)
        .filter((s): s is string => !!s);
      if (!C.verifyWebhookSignature(secrets, c.req.header('agentport-signature'), raw))
        fail('UNAUTHORIZED', 'Webhook 签名校验失败');
      const data = parseJsonBody(raw, S.inboundWebhookPayloadSchema);
      const hk = readIdempotencyKey(ctx);
      if (hk !== undefined && hk !== data.eventId) fail('INVALID_INPUT', 'Idempotency-Key 必须与 eventId 一致');
      const principal = await loadPrincipal(ctx, ep.ownerBusinessId, 'Webhook 端点所属账户不可用');
      await ctx.limitGlobal();
      const run = {
        agentId: ep.agentId,
        message: data.message,
        conversationId: data.conversationId,
        metadata: data.metadata,
      };
      const out = await submitExternalRun(ctx, {
        principal,
        sourceKind: 'webhook',
        sourceId: ep.id,
        idempotencyKey: data.eventId,
        run,
        action: 'integration.webhook.triggered',
        auditInput: { endpointId: ep.id, eventId: data.eventId },
      });
      return c.json(S.externalRunAcceptedSchema.parse(out), 202);
    } catch (err) {
      await ctx.limitGlobal();
      throw err;
    }
  });

  app.get('/api/v1/events/stream', liveStreamSvc, async (c) => {
    const ctx = H.requestContext(c);
    let allowedAgents: Set<string> | null = null;
    if (bearerToken(ctx.request.headers.get('authorization') ?? undefined) !== undefined) {
      const tok = await authApiToken(ctx, 'runs.read', { rateLimitBucket: 'v1.events.stream' });
      if (tok.allowedAgentIds !== null) allowedAgents = new Set(tok.allowedAgentIds);
    } else {
      try {
        await ctx.authenticate(ctx);
        await requirePermission(ctx, 'runs.read');
        await ctx.limitGlobal();
      } catch (err) {
        await ctx.limitGlobal();
        throw err;
      }
    }
    const ownerBusinessId = requireUser(ctx).businessId;
    const eventFilter = parseEventFilter(c.req.query('events'));
    const rawLastEventId = c.req.header('last-event-id')?.trim();
    const lastEventId = rawLastEventId && S.isRedisStreamId(rawLastEventId) ? rawLastEventId : '$';
    beginSse(c, deps.timeout);
    return streamSSE(c, async (stream) => {
      const s = await openSse(stream, c.req.raw.signal, S.SSE_HEARTBEAT_MS);
      if (s.closed) return;
      try {
        s.sub = await subscribeWebhookLive(
          ownerBusinessId,
          async (ev, streamId) => {
            if (s.closed) return;
            if (eventFilter && !eventFilter.has(ev.eventType)) return;
            if (allowedAgents !== null) {
              const p = S.parseJsonAs(ev.payload, payloadAgentSchema);
              if (!p || !allowedAgents.has(p.data.agentId)) return;
            }
            try {
              await stream.writeSSE({
                event: 'webhook',
                ...(streamId !== undefined ? { id: streamId } : {}),
                data: JSON.stringify(ev),
              });
            } catch (err) {
              ctx.log.warn({ err, ownerBusinessId }, 'live webhook stream write failed');
              s.finish();
            }
          },
          s.subAbort.signal,
          lastEventId,
          () => s.finish(),
        );
        if (s.closed) {
          s.sub.close();
          return;
        }
        await s.ended;
      } catch (err) {
        ctx.log.error({ err, ownerBusinessId }, 'live webhook stream subscribe failed');
        s.finish();
      }
    });
  });
}
