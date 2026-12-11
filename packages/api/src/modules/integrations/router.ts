import { integrationsContract } from '@agentport/contract';
import { AGENT_SELECTION_MISSING_MESSAGE, encryptSecrets, fail, sha256Hex } from '@agentport/core';
import { assertServerEndpoint } from '@agentport/core/net-guard';
import { newId, repo } from '@agentport/db';
import * as S from '@agentport/shared';

import { authorizeObject, requireUser } from '../../http/access.js';
import { domainAudit } from '../../http/audit.js';
import type { RequestContext as Ctx } from '../../http/context.js';
import { routerFor } from '../../http/orpc.js';
import { cursorOption, isoPage, requireCursorPage } from '../../http/pagination.js';
import { isoDates } from '../../lib/iso.js';

const os = routerFor(integrationsContract);
const sec = repo.security;
const audit = domainAudit('integration');
const WEBHOOK_MISSING_MESSAGE = 'Webhook 端点不存在';
const randSec = (pfx: string) =>
  `${pfx}_${crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: 'base64url', omitPadding: true })}`;
const pg = (c: Ctx, q: { limit: number; cursor?: string | undefined }) => ({
  businessId: requireUser(c).businessId,
  limit: q.limit,
  ...cursorOption(q.cursor),
});

export const integrationsRouter = os.router({
  tokens: {
    list: os.tokens.list.handler(async ({ input: { query: q }, context: c }) =>
      isoPage(await sec.listApiTokens(c.db, pg(c, q))),
    ),
    create: os.tokens.create.handler(async ({ input: { body: b }, context: c }) => {
      const { authUserId, businessId: ownerBusinessId } = requireUser(c);
      const allowedAgentIds = b.allowedAgentIds ?? null;
      if (allowedAgentIds !== null && allowedAgentIds.length > 0) {
        for (const agentId of allowedAgentIds) {
          if (!S.isTypeId('agent', agentId)) {
            fail('INVALID_INPUT', 'allowedAgentIds 必须为合法的专家 ID', { path: '/body/allowedAgentIds' });
          }
          await authorizeObject(c, 'agents.use', { agentId }, AGENT_SELECTION_MISSING_MESSAGE);
        }
      }
      const token = randSec('atk');
      const [tokenHash, tokenPrefix] = [sha256Hex(token), token.slice(0, 8)];
      const expiresAt = b.expiresAt === undefined ? null : new Date(b.expiresAt);
      const maxConcurrentRuns = b.maxConcurrentRuns ?? null;
      const t1 = { name: b.name, tokenHash, tokenPrefix, scopes: b.scopes, allowedAgentIds, maxConcurrentRuns };
      const r = await sec.createApiToken(c.db, { ...t1, authUserId, ownerBusinessId, expiresAt });
      await audit(c, 'token.created', r.id, {
        name: r.name,
        scopes: r.scopes,
        allowedAgentIds: r.allowedAgentIds,
        maxConcurrentRuns: r.maxConcurrentRuns,
      });
      return isoDates(r, { token });
    }),
    rotate: os.tokens.rotate.handler(async ({ input: { params, body }, context: c }) => {
      const { businessId: ownerBusinessId } = requireUser(c);
      const token = randSec('atk');
      const [tokenHash, tokenPrefix] = [sha256Hex(token), token.slice(0, 8)];
      const previousTokenExpiresAt =
        body.gracePeriodHours > 0 ? new Date(Date.now() + body.gracePeriodHours * 3_600_000) : null;
      const r = await sec.rotateApiToken(c.db, {
        ownerBusinessId,
        id: params.id,
        tokenHash,
        tokenPrefix,
        previousTokenExpiresAt,
      });
      if (!r) fail('NOT_FOUND', 'API token 不存在');
      await audit(c, 'token.rotated', r.id, { name: r.name, gracePeriodHours: body.gracePeriodHours });
      return isoDates(r, { token });
    }),
    revoke: os.tokens.revoke.handler(async ({ input: i, context: c }) => {
      if (await sec.revokeApiToken(c.db, requireUser(c).businessId, i.params.id))
        await audit(c, 'token.revoked', i.params.id);
    }),
  },
  webhooks: {
    list: os.webhooks.list.handler(async ({ input: { query: q }, context: c }) =>
      isoPage(await sec.listWebhookEndpoints(c.db, pg(c, q))),
    ),
    create: os.webhooks.create.handler(async ({ input: { body: b }, context: c }) => {
      const { authUserId, businessId: ownerBusinessId } = requireUser(c);
      const { name, direction, agentId, url, events } = b;
      if (direction === 'inbound') {
        if (agentId === undefined) fail('INVALID_INPUT', '入站端点必须选择专家');
        await authorizeObject(c, 'agents.use', { agentId }, AGENT_SELECTION_MISSING_MESSAGE);
      } else if (direction === 'outbound' && url) {
        const { NODE_ENV: nodeEnv, WEBHOOK_PRIVATE_HOST_ALLOWLIST: allowlist } = c.config;
        await assertServerEndpoint(url, { nodeEnv, allowlist, allowDevLocal: false });
      }
      const secret = randSec('whsec');
      const secretEncrypted = await encryptSecrets({ secret }, c.config.APP_SECRET_KEY);
      const [inb, outb] = [direction === 'inbound', direction === 'outbound'];
      const w1 = { name, direction, agentId: inb ? (agentId ?? null) : null };
      const w2 = { url: outb ? (url ?? null) : null, events: outb ? (events ?? []) : [] };
      const w3 = { secretEncrypted, authUserId, ownerBusinessId };
      const r = await sec.createWebhookEndpoint(c.db, { ...w1, ...w2, ...w3 });
      const { name: rn, direction: rd, agentId: ra, events: re } = r;
      await audit(c, 'webhook.created', r.id, { name: rn, direction: rd, agentId: ra, events: re });
      return isoDates(r, { secret });
    }),
    update: os.webhooks.update.handler(async ({ input: { params, body }, context: c }) => {
      const { businessId } = requireUser(c);
      const existing = await sec.getWebhookEndpoint(c.db, businessId, params.id);
      if (!existing) fail('NOT_FOUND', WEBHOOK_MISSING_MESSAGE);
      if (existing.direction === 'outbound' && body.url !== undefined) {
        const { NODE_ENV: nodeEnv, WEBHOOK_PRIVATE_HOST_ALLOWLIST: allowlist } = c.config;
        await assertServerEndpoint(body.url, { nodeEnv, allowlist, allowDevLocal: false });
      }
      const updated = await sec.updateWebhookEndpoint(c.db, businessId, params.id, body);
      if (!updated) fail('NOT_FOUND', WEBHOOK_MISSING_MESSAGE);
      await audit(c, 'webhook.updated', updated.id, {
        name: updated.name,
        enabled: updated.enabled,
        url: updated.url,
        events: updated.events,
      });
      return isoDates(updated);
    }),
    rotateSecret: os.webhooks.rotateSecret.handler(async ({ input: { params, body }, context: c }) => {
      const { businessId: ownerBusinessId } = requireUser(c);
      const secret = randSec('whsec');
      const secretEncrypted = await encryptSecrets({ secret }, c.config.APP_SECRET_KEY);
      const previousSecretExpiresAt =
        body.gracePeriodHours > 0 ? new Date(Date.now() + body.gracePeriodHours * 3_600_000) : null;
      const r = await sec.rotateWebhookSecret(c.db, {
        ownerBusinessId,
        id: params.id,
        secretEncrypted,
        previousSecretExpiresAt,
      });
      if (!r) fail('NOT_FOUND', WEBHOOK_MISSING_MESSAGE);
      await audit(c, 'webhook.secret_rotated', r.id, { gracePeriodHours: body.gracePeriodHours });
      return isoDates(r, { secret });
    }),
    test: os.webhooks.test.handler(async ({ input: { params }, context: c }) => {
      const { businessId: ownerBusinessId } = requireUser(c);
      const eventId = newId('webhookEvent');
      const payload = JSON.stringify(
        S.buildWebhookEventEnvelope({
          id: eventId,
          type: 'webhook.test',
          data: { endpointId: params.id, message: 'Agentport webhook test event' },
        }),
      );
      const row = await sec.enqueueTestWebhookDelivery(c.db, {
        ownerBusinessId,
        endpointId: params.id,
        eventId,
        payload,
      });
      if (!row) fail('NOT_FOUND', WEBHOOK_MISSING_MESSAGE);
      await audit(c, 'webhook.tested', row.id, { endpointId: params.id, eventId });
      return isoDates(row);
    }),
    deliveries: os.webhooks.deliveries.handler(async ({ input: { params, query }, context: c }) => {
      const existing = await sec.getWebhookEndpoint(c.db, requireUser(c).businessId, params.id);
      if (!existing) fail('NOT_FOUND', WEBHOOK_MISSING_MESSAGE);
      const page = requireCursorPage(
        await sec.listWebhookDeliveries(c.db, existing.id, {
          limit: query.limit,
          ...cursorOption(query.cursor),
          ...(query.status !== undefined && { status: query.status }),
        }),
      );
      return isoPage(page);
    }),
    redeliver: os.webhooks.redeliver.handler(async ({ input: { params }, context: c }) => {
      const existing = await sec.getWebhookEndpoint(c.db, requireUser(c).businessId, params.id);
      if (!existing) fail('NOT_FOUND', WEBHOOK_MISSING_MESSAGE);
      if (existing.direction !== 'outbound') fail('CONFLICT', '仅出站端点支持重放投递');
      if (!existing.enabled) fail('CONFLICT', 'Webhook 端点已停用，请先启用后再重放');
      const row = await sec.redeliverWebhookDelivery(c.db, existing.id, params.deliveryId);
      if (!row) fail('NOT_FOUND', '投递记录不存在');
      await audit(c, 'webhook.redelivered', row.id, {
        endpointId: existing.id,
        eventType: row.eventType,
        sourceId: row.sourceId,
      });
      return isoDates(row);
    }),
    remove: os.webhooks.remove.handler(async ({ input: i, context: c }) => {
      if (await sec.deleteWebhookEndpoint(c.db, requireUser(c).businessId, i.params.id))
        await audit(c, 'webhook.deleted', i.params.id);
    }),
  },
});
