import { integrationsContract } from '@agentport/contract';
import { AGENT_SELECTION_MISSING_MESSAGE, decryptSecrets, encryptSecrets, fail, sha256Hex } from '@agentport/core';
import { assertServerEndpoint } from '@agentport/core/net-guard';
import { newId, repo } from '@agentport/db';
import * as S from '@agentport/shared';

import { accessFilter, authorizeObject, requireResource, requireUser } from '../../http/access.js';
import { invalidateApiTokenCache } from '../../http/api-token.js';
import { auditedMutation, domainAudit } from '../../http/audit.js';
import type { RequestContext as Ctx } from '../../http/context.js';
import { routerFor } from '../../http/orpc.js';
import { cursorOption, requireCursorPage } from '../../http/pagination.js';
import { normalizeAllowedOrigins } from './embed-http.js';
import { testImChannelConnection } from './im-adapters.js';

const os = routerFor(integrationsContract);
const sec = repo.security;
const emb = repo.embedChannels;
const imc = repo.imChannels;
const audit = domainAudit('integration');
const WEBHOOK_MISSING_MESSAGE = 'Webhook 端点不存在';
const EMBED_MISSING_MESSAGE = '嵌入渠道不存在';
const IM_CHANNEL_MISSING_MESSAGE = 'IM 机器人渠道不存在';

function cleanSecretEntries(secrets: S.ImChannelSecretsInput | undefined): Record<string, string> {
  if (!secrets) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(secrets)) {
    if (typeof v === 'string' && v.trim().length > 0) out[k] = v.trim();
  }
  return out;
}

function toWireImChannel(row: repo.imChannels.ImChannelRow): S.ImChannel {
  const { appId, corpId, agentId, botUserId, baseUrl } = row.config;
  const publicConfig: S.ImChannelConfig = {
    ...(appId !== undefined && { appId }),
    ...(corpId !== undefined && { corpId }),
    ...(agentId !== undefined && { agentId }),
    ...(botUserId !== undefined && { botUserId }),
    ...(baseUrl !== undefined && { baseUrl }),
  };
  return {
    id: row.id,
    agentId: row.agentId,
    agentName: row.agentName ?? null,
    platform: row.platform,
    name: row.name,
    enabled: row.enabled,
    sessionMode: row.sessionMode,
    config: publicConfig,
    hasSecrets: Boolean(row.encryptedSecrets),
    callbackPath: `/api/im/callback/${row.id}`,
    welcomeMessage: row.welcomeMessage,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
const randSec = (pfx: string) =>
  `${pfx}_${crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: 'base64url', omitPadding: true })}`;
const graceExpiry = (hours: number) => (hours > 0 ? new Date(Date.now() + hours * 3_600_000) : null);
const pg = (c: Ctx, q: { limit: number; cursor?: string | undefined }) => ({
  businessId: requireUser(c).businessId,
  limit: q.limit,
  ...cursorOption(q.cursor),
});
const assertOutbound = (c: Ctx, url: string) =>
  assertServerEndpoint(url, {
    nodeEnv: c.config.NODE_ENV,
    allowlist: c.config.WEBHOOK_PRIVATE_HOST_ALLOWLIST,
    allowDevLocal: false,
  });
const requireWebhook = async (c: Ctx, id: string) =>
  (await sec.getWebhookEndpoint(c.db, requireUser(c).businessId, id)) ?? fail('NOT_FOUND', WEBHOOK_MISSING_MESSAGE);

export const integrationsRouter = os.router({
  tokens: {
    list: os.tokens.list.handler(async ({ input: { query: q }, context: c }) =>
      requireCursorPage(await sec.listApiTokens(c.db, pg(c, q))),
    ),
    create: os.tokens.create.handler(async ({ input: { body: b }, context: c }) => {
      const { authUserId, businessId: ownerBusinessId } = requireUser(c);
      const allowedAgentIds = b.allowedAgentIds ?? null;
      for (const agentId of allowedAgentIds ?? []) {
        if (!S.isTypeId('agent', agentId))
          fail('INVALID_INPUT', 'allowedAgentIds 必须为合法的专家 ID', { path: '/body/allowedAgentIds' });
        await authorizeObject(c, 'agents.use', { agentId }, AGENT_SELECTION_MISSING_MESSAGE);
      }
      const allowedKnowledgeBaseIds = b.allowedKnowledgeBaseIds ?? null;
      for (const baseId of allowedKnowledgeBaseIds ?? []) {
        if (!S.isTypeId('knowledgeBase', baseId))
          fail('INVALID_INPUT', 'allowedKnowledgeBaseIds 必须为合法的知识库 ID', {
            path: '/body/allowedKnowledgeBaseIds',
          });
        await requireResource(
          c,
          await repo.knowledge.getBase(c.db, baseId),
          'knowledge.read',
          'knowledge_base',
          'read',
          '允许访问的知识库不存在或无权访问',
        );
      }
      const token = randSec('atk');
      const [tokenHash, tokenPrefix] = [sha256Hex(token), token.slice(0, 8)];
      const [expiresAt, maxConcurrentRuns] = [
        b.expiresAt === undefined ? null : new Date(b.expiresAt),
        b.maxConcurrentRuns ?? null,
      ];
      const t1 = {
        name: b.name,
        tokenHash,
        tokenPrefix,
        scopes: b.scopes,
        allowedAgentIds,
        allowedKnowledgeBaseIds,
        maxConcurrentRuns,
      };
      const r = await sec.createApiToken(c.db, { ...t1, authUserId, ownerBusinessId, expiresAt });
      const { name, scopes, allowedAgentIds: ids, allowedKnowledgeBaseIds: kbIds, maxConcurrentRuns: mcr } = r;
      await audit(c, 'token.created', r.id, {
        name,
        scopes,
        allowedAgentIds: ids,
        allowedKnowledgeBaseIds: kbIds,
        maxConcurrentRuns: mcr,
      });
      return { ...r, token };
    }),
    rotate: os.tokens.rotate.handler(async ({ input: { params, body }, context: c }) => {
      const token = randSec('atk');
      const [tokenHash, tokenPrefix, previousTokenExpiresAt] = [
        sha256Hex(token),
        token.slice(0, 8),
        graceExpiry(body.gracePeriodHours),
      ];
      const o = {
        ownerBusinessId: requireUser(c).businessId,
        id: params.id,
        tokenHash,
        tokenPrefix,
        previousTokenExpiresAt,
      };
      const r = (await sec.rotateApiToken(c.db, o)) ?? fail('NOT_FOUND', 'API token 不存在');
      invalidateApiTokenCache(c.db, { tokenId: r.id });
      await audit(c, 'token.rotated', r.id, { name: r.name, gracePeriodHours: body.gracePeriodHours });
      return { ...r, token };
    }),
    revoke: os.tokens.revoke.handler(async ({ input: i, context: c }) => {
      if (await sec.revokeApiToken(c.db, requireUser(c).businessId, i.params.id)) {
        invalidateApiTokenCache(c.db, { tokenId: i.params.id });
        await audit(c, 'token.revoked', i.params.id);
      }
    }),
  },
  imChannels: {
    list: os.imChannels.list.handler(async ({ input: { query: q }, context: c }) => {
      const page = requireCursorPage(
        await imc.listImChannels(c.db, {
          ...(q.agentId !== undefined && { agentId: q.agentId }),
          ...(q.platform !== undefined && { platform: q.platform }),
          access: accessFilter(c, 'integrations.read'),
          limit: q.limit,
          ...cursorOption(q.cursor),
        }),
      );
      return { items: page.items.map(toWireImChannel), nextCursor: page.nextCursor };
    }),
    create: os.imChannels.create.handler(async ({ input: { body: b }, context: c }) => {
      const { businessId: createdBy } = requireUser(c);
      if (!S.isTypeId('agent', b.agentId))
        fail('INVALID_INPUT', 'agentId 必须为合法的专家 ID', { path: '/body/agentId' });
      await authorizeObject(c, 'agents.use', { agentId: b.agentId }, AGENT_SELECTION_MISSING_MESSAGE);
      if (b.config.baseUrl) await assertOutbound(c, b.config.baseUrl);
      const secretMap = cleanSecretEntries(b.secrets);
      const encryptedSecrets =
        Object.keys(secretMap).length > 0 ? await encryptSecrets(secretMap, c.config.APP_SECRET_KEY) : null;
      const row = await auditedMutation<repo.imChannels.ImChannelRow>(
        c,
        {
          domain: 'integration',
          action: 'im_channel.created',
          target: (r) => r.id,
          input: {
            agentId: b.agentId,
            platform: b.platform,
            name: b.name,
            enabled: b.enabled,
            sessionMode: b.sessionMode,
            hasSecrets: encryptedSecrets !== null,
          },
        },
        (tx) =>
          imc.createImChannel(tx, {
            agentId: b.agentId,
            platform: b.platform,
            name: b.name,
            enabled: b.enabled,
            sessionMode: b.sessionMode,
            config: b.config,
            encryptedSecrets,
            welcomeMessage: b.welcomeMessage,
            createdBy,
          }),
      );
      return toWireImChannel(row);
    }),
    update: os.imChannels.update.handler(async ({ input: { params, body: b }, context: c }) => {
      const access = accessFilter(c, 'integrations.manage');
      const existing =
        (await imc.getImChannel(c.db, params.id, access)) ?? fail('NOT_FOUND', IM_CHANNEL_MISSING_MESSAGE);
      if (b.config?.baseUrl) await assertOutbound(c, b.config.baseUrl);
      let encryptedSecrets: string | null | undefined;
      if (b.secrets !== undefined) {
        const prev = existing.encryptedSecrets
          ? await decryptSecrets(existing.encryptedSecrets, c.config.APP_SECRET_KEY)
          : {};
        const merged = { ...prev, ...cleanSecretEntries(b.secrets) };
        encryptedSecrets =
          Object.keys(merged).length > 0 ? await encryptSecrets(merged, c.config.APP_SECRET_KEY) : null;
      }
      const patch: repo.imChannels.ImChannelPatch = {
        ...(b.name !== undefined && { name: b.name }),
        ...(b.enabled !== undefined && { enabled: b.enabled }),
        ...(b.sessionMode !== undefined && { sessionMode: b.sessionMode }),
        ...(b.config !== undefined && { config: b.config }),
        ...(b.welcomeMessage !== undefined && { welcomeMessage: b.welcomeMessage }),
        ...(encryptedSecrets !== undefined && { encryptedSecrets }),
      };
      const row = await auditedMutation(
        c,
        {
          domain: 'integration',
          action: 'im_channel.updated',
          target: params.id,
          input: {
            ...(b.name !== undefined && { name: b.name }),
            ...(b.enabled !== undefined && { enabled: b.enabled }),
            ...(b.sessionMode !== undefined && { sessionMode: b.sessionMode }),
            updatedSecrets: b.secrets !== undefined,
          },
        },
        async (tx) =>
          (await imc.updateImChannel(tx, params.id, patch, access)) ?? fail('NOT_FOUND', IM_CHANNEL_MISSING_MESSAGE),
      );
      return toWireImChannel(row);
    }),
    remove: os.imChannels.remove.handler(async ({ input: { params }, context: c }) => {
      const access = accessFilter(c, 'integrations.manage');
      await c.db.transaction(async (tx) => {
        const deleted = await imc.deleteImChannel(tx, params.id, access);
        if (deleted) {
          await repo.audit.writeAuditInTx(tx, {
            actor: requireUser(c).businessId,
            action: 'integration.im_channel.deleted',
            target: params.id,
            status: 'ok',
            requestId: c.requestId,
          });
        }
      });
    }),
    test: os.imChannels.test.handler(async ({ input: { params }, context: c }) => {
      const access = accessFilter(c, 'integrations.manage');
      const existing =
        (await imc.getImChannel(c.db, params.id, access)) ?? fail('NOT_FOUND', IM_CHANNEL_MISSING_MESSAGE);
      const secrets = existing.encryptedSecrets
        ? await decryptSecrets(existing.encryptedSecrets, c.config.APP_SECRET_KEY)
        : {};
      const result = await testImChannelConnection({
        platform: existing.platform,
        config: existing.config,
        secrets,
        guard: {
          nodeEnv: c.config.NODE_ENV,
          allowlist: c.config.WEBHOOK_PRIVATE_HOST_ALLOWLIST,
        },
      });
      await audit(c, 'im_channel.tested', existing.id, { platform: existing.platform, ok: result.ok });
      return result;
    }),
  },
  embedChannels: {
    list: os.embedChannels.list.handler(async ({ input: { query: q }, context: c }) =>
      requireCursorPage(
        await emb.listEmbedChannels(c.db, {
          ...(q.agentId !== undefined && { agentId: q.agentId }),
          access: accessFilter(c, 'integrations.read'),
          limit: q.limit,
          ...cursorOption(q.cursor),
        }),
      ),
    ),
    create: os.embedChannels.create.handler(async ({ input: { body: b }, context: c }) => {
      const { businessId: createdBy } = requireUser(c);
      if (!S.isTypeId('agent', b.agentId))
        fail('INVALID_INPUT', 'agentId 必须为合法的专家 ID', { path: '/body/agentId' });
      await authorizeObject(c, 'agents.use', { agentId: b.agentId }, AGENT_SELECTION_MISSING_MESSAGE);
      const allowedOrigins = normalizeAllowedOrigins(b.allowedOrigins);
      const publicToken = randSec('emb');
      return auditedMutation<repo.embedChannels.EmbedChannelRow>(
        c,
        {
          domain: 'integration',
          action: 'embed_channel.created',
          target: (r) => r.id,
          input: {
            agentId: b.agentId,
            name: b.name,
            enabled: b.enabled,
            allowedOrigins,
            theme: b.theme,
            rateLimitPerMinute: b.rateLimitPerMinute,
            rateLimitPerDay: b.rateLimitPerDay,
          },
        },
        (tx) =>
          emb.createEmbedChannel(tx, {
            agentId: b.agentId,
            name: b.name,
            publicToken,
            createdBy,
            enabled: b.enabled,
            allowedOrigins,
            welcomeMessage: b.welcomeMessage,
            theme: b.theme,
            rateLimitPerMinute: b.rateLimitPerMinute,
            rateLimitPerDay: b.rateLimitPerDay,
          }),
      );
    }),
    update: os.embedChannels.update.handler(async ({ input: { params, body: b }, context: c }) => {
      const access = accessFilter(c, 'integrations.manage');
      const patch = {
        ...b,
        ...(b.allowedOrigins !== undefined && { allowedOrigins: normalizeAllowedOrigins(b.allowedOrigins) }),
      };
      return auditedMutation(
        c,
        { domain: 'integration', action: 'embed_channel.updated', target: params.id, input: patch },
        async (tx) =>
          (await emb.updateEmbedChannel(tx, params.id, patch, access)) ?? fail('NOT_FOUND', EMBED_MISSING_MESSAGE),
      );
    }),
    rotateToken: os.embedChannels.rotateToken.handler(async ({ input: { params }, context: c }) => {
      const access = accessFilter(c, 'integrations.manage');
      const publicToken = randSec('emb');
      return auditedMutation(
        c,
        { domain: 'integration', action: 'embed_channel.token_rotated', target: params.id },
        async (tx) =>
          (await emb.rotateEmbedChannelToken(tx, params.id, publicToken, access)) ??
          fail('NOT_FOUND', EMBED_MISSING_MESSAGE),
      );
    }),
    remove: os.embedChannels.remove.handler(async ({ input: { params }, context: c }) => {
      const access = accessFilter(c, 'integrations.manage');
      await c.db.transaction(async (tx) => {
        const deleted = await emb.deleteEmbedChannel(tx, params.id, access);
        if (deleted) {
          await repo.audit.writeAuditInTx(tx, {
            actor: requireUser(c).businessId,
            action: 'integration.embed_channel.deleted',
            target: params.id,
            status: 'ok',
            requestId: c.requestId,
          });
        }
      });
    }),
  },
  webhooks: {
    list: os.webhooks.list.handler(async ({ input: { query: q }, context: c }) =>
      requireCursorPage(await sec.listWebhookEndpoints(c.db, pg(c, q))),
    ),
    create: os.webhooks.create.handler(async ({ input: { body: b }, context: c }) => {
      const { authUserId, businessId: ownerBusinessId } = requireUser(c);
      const { name, direction, agentId, url, events } = b;
      if (direction === 'inbound') {
        if (agentId === undefined) fail('INVALID_INPUT', '入站端点必须选择专家');
        await authorizeObject(c, 'agents.use', { agentId }, AGENT_SELECTION_MISSING_MESSAGE);
      } else if (direction === 'outbound' && url) await assertOutbound(c, url);
      const secret = randSec('whsec');
      const secretEncrypted = await encryptSecrets({ secret }, c.config.APP_SECRET_KEY);
      const [inb, outb] = [direction === 'inbound', direction === 'outbound'];
      const w1 = { name, direction, agentId: inb ? (agentId ?? null) : null, url: outb ? (url ?? null) : null };
      const w2 = { events: outb ? (events ?? []) : [], secretEncrypted, authUserId, ownerBusinessId };
      const r = await sec.createWebhookEndpoint(c.db, { ...w1, ...w2 });
      await audit(c, 'webhook.created', r.id, {
        name: r.name,
        direction: r.direction,
        agentId: r.agentId,
        events: r.events,
      });
      return { ...r, secret };
    }),
    update: os.webhooks.update.handler(async ({ input: { params, body }, context: c }) => {
      const existing = await requireWebhook(c, params.id);
      if (existing.direction === 'outbound' && body.url !== undefined) await assertOutbound(c, body.url);
      const u =
        (await sec.updateWebhookEndpoint(c.db, requireUser(c).businessId, params.id, body)) ??
        fail('NOT_FOUND', WEBHOOK_MISSING_MESSAGE);
      await audit(c, 'webhook.updated', u.id, { name: u.name, enabled: u.enabled, url: u.url, events: u.events });
      return u;
    }),
    rotateSecret: os.webhooks.rotateSecret.handler(async ({ input: { params, body }, context: c }) => {
      const secret = randSec('whsec');
      const secretEncrypted = await encryptSecrets({ secret }, c.config.APP_SECRET_KEY);
      const previousSecretExpiresAt = graceExpiry(body.gracePeriodHours);
      const o = { ownerBusinessId: requireUser(c).businessId, id: params.id, secretEncrypted, previousSecretExpiresAt };
      const r = (await sec.rotateWebhookSecret(c.db, o)) ?? fail('NOT_FOUND', WEBHOOK_MISSING_MESSAGE);
      await audit(c, 'webhook.secret_rotated', r.id, { gracePeriodHours: body.gracePeriodHours });
      return { ...r, secret };
    }),
    test: os.webhooks.test.handler(async ({ input: { params }, context: c }) => {
      const eventId = newId('webhookEvent');
      const env = S.buildWebhookEventEnvelope({
        id: eventId,
        type: 'webhook.test',
        data: { endpointId: params.id, message: 'Agentport webhook test event' },
      });
      const o = {
        ownerBusinessId: requireUser(c).businessId,
        endpointId: params.id,
        eventId,
        payload: JSON.stringify(env),
      };
      const row = (await sec.enqueueTestWebhookDelivery(c.db, o)) ?? fail('NOT_FOUND', WEBHOOK_MISSING_MESSAGE);
      await audit(c, 'webhook.tested', row.id, { endpointId: params.id, eventId });
      return row;
    }),
    deliveries: os.webhooks.deliveries.handler(async ({ input: { params, query: q }, context: c }) => {
      const existing = await requireWebhook(c, params.id);
      const opts = { limit: q.limit, ...cursorOption(q.cursor), ...(q.status !== undefined && { status: q.status }) };
      return requireCursorPage(await sec.listWebhookDeliveries(c.db, existing.id, opts));
    }),
    redeliver: os.webhooks.redeliver.handler(async ({ input: { params }, context: c }) => {
      const existing = await requireWebhook(c, params.id);
      if (existing.direction !== 'outbound') fail('CONFLICT', '仅出站端点支持重放投递');
      if (!existing.enabled) fail('CONFLICT', 'Webhook 端点已停用，请先启用后再重放');
      const row =
        (await sec.redeliverWebhookDelivery(c.db, existing.id, params.deliveryId)) ??
        fail('NOT_FOUND', '投递记录不存在');
      await audit(c, 'webhook.redelivered', row.id, {
        endpointId: existing.id,
        eventType: row.eventType,
        sourceId: row.sourceId,
      });
      return row;
    }),
    remove: os.webhooks.remove.handler(async ({ input: i, context: c }) => {
      if (await sec.deleteWebhookEndpoint(c.db, requireUser(c).businessId, i.params.id))
        await audit(c, 'webhook.deleted', i.params.id);
    }),
  },
});
