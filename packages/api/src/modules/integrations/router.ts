import { integrationsContract } from '@agentport/contract';
import { AGENT_SELECTION_MISSING_MESSAGE, encryptSecrets, fail, sha256Hex } from '@agentport/core';
import { assertServerEndpoint } from '@agentport/core/net-guard';
import { repo } from '@agentport/db';
import { implement } from '@orpc/server';
import { auditOk, authorizeObject, requireUser } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { cursorOption } from '../../http/pagination.js';
import { mapCursorPage, serializeDates } from '../../http/route-helpers.js';

const os = implement(integrationsContract).$context<RequestContext>();
const randomSecret = (prefix: string) =>
  `${prefix}_${crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: 'base64url', omitPadding: true })}`;

export const integrationsRouter = os.router({
  tokens: {
    list: os.tokens.list.handler(async ({ input, context }) =>
      mapCursorPage(
        await repo.integrations.listApiTokens(context.db, {
          businessId: requireUser(context).businessId,
          ...cursorOption(input.query.cursor),
          limit: input.query.limit,
        }),
        serializeDates,
      ),
    ),
    create: os.tokens.create.handler(async ({ input, context }) => {
      const actor = requireUser(context);
      const token = randomSecret('atk');
      const row = await repo.integrations.createApiToken(context.db, {
        name: input.body.name,
        tokenHash: sha256Hex(token),
        tokenPrefix: token.slice(0, 8),
        scopes: input.body.scopes,
        authUserId: actor.authUserId,
        ownerBusinessId: actor.businessId,
        expiresAt: input.body.expiresAt === undefined ? null : new Date(input.body.expiresAt),
      });
      await auditOk(context, 'integration.token.created', row.id, {
        name: row.name,
        scopes: row.scopes,
      });
      return { ...serializeDates(row), token };
    }),
    revoke: os.tokens.revoke.handler(async ({ input, context }) => {
      if (
        await repo.integrations.revokeApiToken(
          context.db,
          requireUser(context).businessId,
          input.params.id,
        )
      ) {
        await auditOk(context, 'integration.token.revoked', input.params.id);
      }
      return undefined;
    }),
  },
  webhooks: {
    list: os.webhooks.list.handler(async ({ input, context }) =>
      mapCursorPage(
        await repo.integrations.listWebhookEndpoints(context.db, {
          businessId: requireUser(context).businessId,
          ...cursorOption(input.query.cursor),
          limit: input.query.limit,
        }),
        serializeDates,
      ),
    ),
    create: os.webhooks.create.handler(async ({ input, context }) => {
      const actor = requireUser(context);
      const { name, direction, agentId, url, events } = input.body;
      if (direction === 'inbound') {
        if (agentId === undefined) fail('INVALID_INPUT', '入站端点必须选择专家');
        await authorizeObject(context, 'agents.use', { agentId }, AGENT_SELECTION_MISSING_MESSAGE);
      } else if (direction === 'outbound' && url) {
        await assertServerEndpoint(url, {
          nodeEnv: context.config.NODE_ENV,
          allowlist: context.config.WEBHOOK_PRIVATE_HOST_ALLOWLIST,
          allowDevLocal: false,
        });
      }
      const secret = randomSecret('whsec');
      const row = await repo.integrations.createWebhookEndpoint(context.db, {
        name,
        direction,
        agentId: direction === 'inbound' ? (agentId ?? null) : null,
        url: direction === 'outbound' ? (url ?? null) : null,
        events: direction === 'outbound' ? (events ?? []) : [],
        secretEncrypted: await encryptSecrets({ secret }, context.config.APP_SECRET_KEY),
        authUserId: actor.authUserId,
        ownerBusinessId: actor.businessId,
      });
      await auditOk(context, 'integration.webhook.created', row.id, {
        name: row.name,
        direction: row.direction,
        agentId: row.agentId,
        events: row.events,
      });
      return { ...serializeDates(row), secret };
    }),
    remove: os.webhooks.remove.handler(async ({ input, context }) => {
      if (
        await repo.integrations.deleteWebhookEndpoint(
          context.db,
          requireUser(context).businessId,
          input.params.id,
        )
      ) {
        await auditOk(context, 'integration.webhook.deleted', input.params.id);
      }
      return undefined;
    }),
  },
});
