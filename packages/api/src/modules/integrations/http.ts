import * as C from '@agentport/core';
import { fail } from '@agentport/core';
import { repo } from '@agentport/db';
import * as S from '@agentport/shared';
import { RedisClient } from 'bun';
import type { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';

import { requireUser } from '../../http/access.js';
import { attachmentResponse } from '../../http/attachment.js';
import { bearerToken } from '../../http/bearer.js';
import { requestBodyLimit } from '../../http/body-limit.js';
import * as H from '../../http/context.js';
import { INVALID_JSON_BODY_MESSAGE } from '../../http/errors.js';
import { readIdempotencyKey } from '../../http/idempotency.js';
import { access } from '../../http/middleware.js';
import { beginSse } from '../../http/sse.js';
import * as O from '../../lib/outputs.js';
import { openSse, relayRunEvents } from '../runs/stream.js';
import { authApiToken, authorizeExternalRun, loadPrincipal, submitExternalRun } from './auth.js';

const bodyLimit = requestBodyLimit(1_048_576);
const svc = (boundary: 'api-token' | 'webhook', reason: string) => access({ kind: 'service', boundary, reason });
const payloadAgentSchema = z.object({ data: z.object({ agentId: z.string() }) });
const runIdReq = z.object({ params: z.object({ id: S.typeIdSchema('run') }) });
const outputReq = z.object({
  params: z.object({ id: S.typeIdSchema('run') }),
  query: z.object({ path: S.outputPathSchema }),
});

function parseJsonBody<T>(raw: string, schema: { parse(v: unknown): T }): T {
  let val: unknown;
  try {
    val = JSON.parse(raw);
  } catch {
    fail('INVALID_INPUT', INVALID_JSON_BODY_MESSAGE);
  }
  return schema.parse(val);
}

function parseEventFilter(raw: string | undefined): Set<S.WebhookEventType> | null {
  if (!raw?.trim()) return null;
  const parsed = raw
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean)
    .map((v) => {
      const r = S.webhookEventTypeSchema.safeParse(v);
      if (!r.success) fail('INVALID_INPUT', `不支持的事件类型: ${v}`, { path: '/query/events' });
      return r.data;
    });
  return parsed.length > 0 ? new Set(parsed) : null;
}

const unavail = (reason: 'missing' | 'forbidden') => ({ kind: 'unavailable' as const, reason });

export function registerIntegrationsHttp(app: Hono<H.HttpEnv>, deps: H.NativeHttpDependencies): void {
  const apiRunsRead = svc('api-token', 'external run stream and output download authenticate with an API token');
  const whSvc = svc('webhook', 'inbound webhook authenticates with an HMAC signature');
  const liveStreamSvc = svc('api-token', 'live webhook stream authenticates via API token or session cookie');

  app.get('/api/v1/runs/:id/events', apiRunsRead, async (c) => {
    const ctx = H.requestContext(c);
    const tok = await authApiToken(ctx, 'runs.read');
    const { id: runId } = H.parseRequest(c, runIdReq).params;
    const initialRun = await authorizeExternalRun(ctx, tok, runId, 'runs.read');
    beginSse(c, deps.timeout);
    const load = async () => {
      const cur = await repo.chat.getRun(ctx.db, runId);
      if (cur === null || cur.channelId !== null || cur.initiatedBy !== tok.ownerBusinessId) {
        return unavail('missing');
      }
      if (tok.allowedAgentIds !== null && !tok.allowedAgentIds.includes(cur.agentId)) {
        return unavail('forbidden');
      }
      return { kind: 'run' as const, run: cur };
    };
    const unavailableMsg = (r: 'missing' | 'forbidden') =>
      r === 'missing' ? '运行记录已不存在，已停止接收。' : '当前 API token 已无权读取该运行，已停止接收。';
    const domain = { load, unavailableMsg, prefix: 'v1.sse' };
    const lastEventId = c.req.header('last-event-id');
    return streamSSE(c, (stream) =>
      relayRunEvents({ signal: c.req.raw.signal, runId, initialRun, log: ctx.log, domain, lastEventId, stream }),
    );
  });

  app.get('/api/v1/runs/:id/outputs/download', apiRunsRead, async (c) => {
    const ctx = H.requestContext(c);
    const tok = await authApiToken(ctx, 'runs.read');
    const {
      params: { id: runId },
      query: { path },
    } = H.parseRequest(c, outputReq);
    const run = await authorizeExternalRun(ctx, tok, runId, 'runs.read');
    const slug = await repo.agents.findAgentSlug(ctx.db, run.agentId);
    if (slug === null) fail('NOT_FOUND', O.OUTPUT_MISSING_MESSAGE);
    const { file, data } = await O.readWorkspaceOutput(ctx, { slug, conversationId: run.conversationId, runId, path });
    return attachmentResponse(new Uint8Array(data), file.path, O.safeMediaType(file.mediaType));
  });

  app.post('/api/webhooks/inbound/:id', bodyLimit, whSvc, async (c) => {
    const ctx = H.requestContext(c);
    try {
      const ep = await repo.security.getInboundWebhookEndpoint(ctx.db, c.req.param('id'));
      if (!ep?.enabled) fail('NOT_FOUND', 'Webhook 端点不存在或已停用');
      const raw = await c.req.text().catch(() => fail('INVALID_INPUT', INVALID_JSON_BODY_MESSAGE));
      const secrets: string[] = [];
      const curSecret = (await C.decryptSecrets(ep.secretEncrypted, ctx.config.APP_SECRET_KEY)).secret;
      if (curSecret) secrets.push(curSecret);
      if (
        ep.previousSecretEncrypted &&
        ep.previousSecretExpiresAt !== null &&
        ep.previousSecretExpiresAt.getTime() > Date.now()
      ) {
        const prevSecret = (await C.decryptSecrets(ep.previousSecretEncrypted, ctx.config.APP_SECRET_KEY)).secret;
        if (prevSecret) secrets.push(prevSecret);
      }
      const sigHeader = c.req.header('agentport-signature');
      if (!C.verifyWebhookSignature(secrets, sigHeader, raw)) fail('UNAUTHORIZED', 'Webhook 签名校验失败');
      const data = parseJsonBody(raw, S.inboundWebhookPayloadSchema);
      const hk = readIdempotencyKey(ctx);
      if (hk !== undefined && hk !== data.eventId) fail('INVALID_INPUT', 'Idempotency-Key 必须与 eventId 一致');
      const p = await loadPrincipal(ctx, ep.ownerBusinessId, 'Webhook 端点所属账户不可用');
      await ctx.limitGlobal();
      const out = await submitExternalRun(ctx, {
        principal: p,
        sourceKind: 'webhook',
        sourceId: ep.id,
        idempotencyKey: data.eventId,
        run: {
          agentId: ep.agentId,
          message: data.message,
          conversationId: data.conversationId,
          metadata: data.metadata,
        },
        action: 'integration.webhook.triggered',
        auditInput: { endpointId: ep.id, eventId: data.eventId },
      });
      return c.json(S.externalRunAcceptedSchema.parse(out), 202);
    } catch (err) {
      await ctx.limitGlobal();
      throw err;
    }
  });

  app.get('/api/integrations/events/stream', liveStreamSvc, async (c) => {
    const ctx = H.requestContext(c);
    const hasBearer = bearerToken(ctx.request.headers.get('authorization') ?? undefined) !== undefined;
    let allowedAgents: Set<string> | null = null;
    if (hasBearer) {
      const tok = await authApiToken(ctx, 'runs.read', { rateLimitBucket: 'v1.events.stream' });
      if (tok.allowedAgentIds !== null) allowedAgents = new Set(tok.allowedAgentIds);
    } else {
      try {
        await ctx.authenticate(ctx);
        await ctx.limitGlobal();
      } catch (err) {
        await ctx.limitGlobal();
        throw err;
      }
    }
    const ownerBusinessId = requireUser(ctx).businessId;
    const eventFilter = parseEventFilter(c.req.query('events'));
    beginSse(c, deps.timeout);
    const channel = `webhook:live:${ownerBusinessId}`;
    return streamSSE(c, async (stream) => {
      const s = await openSse(stream, c.req.raw.signal, S.SSE_HEARTBEAT_MS);
      if (s.closed) return;
      const sub = new RedisClient(ctx.config.REDIS_URL, {
        connectionTimeout: 3_000,
        autoReconnect: true,
      });
      sub.onclose = (err) => {
        if (!s.closed) {
          ctx.log.warn({ err, ownerBusinessId }, 'live webhook stream redis closed');
          s.finish();
        }
      };
      try {
        await sub.subscribe(channel, (rawPayload, received) => {
          if (s.closed || received !== channel) return;
          const ev = S.parseJsonAs(rawPayload, S.liveWebhookEventSchema);
          if (!ev) return;
          if (eventFilter && !eventFilter.has(ev.eventType)) return;
          if (allowedAgents !== null) {
            const parsedPayload = S.parseJsonAs(ev.payload, payloadAgentSchema);
            if (!parsedPayload || !allowedAgents.has(parsedPayload.data.agentId)) return;
          }
          void stream.writeSSE({ event: 'webhook', data: JSON.stringify(ev) }).catch(() => s.finish());
        });
        await s.ended;
      } catch (err) {
        ctx.log.error({ err, ownerBusinessId }, 'live webhook stream subscribe failed');
      } finally {
        await sub.unsubscribe(channel).catch(() => undefined);
        sub.onclose = () => undefined;
        sub.close();
        s.finish();
      }
    });
  });
}
