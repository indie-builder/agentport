import { timingSafeEqual } from 'node:crypto';
import {
  decryptSecrets,
  fail,
  notFound,
  ORIGINAL_RUN_UNAVAILABLE_MESSAGE,
  sha256Hex,
} from '@agentport/core';
import { repo } from '@agentport/db';
import {
  type ChatRequest,
  externalRunAcceptedSchema,
  externalRunInputSchema,
  externalRunStatusSchema,
  type IntegrationScope,
  inboundWebhookPayloadSchema,
  type Principal,
} from '@agentport/shared';
import type { Context, Hono } from 'hono';
import type { z } from 'zod';
import { auditOk, authorize, authorizeObject, requireUser } from '../../http/access.js';
import { bearerToken } from '../../http/bearer.js';
import { requestBodyLimit } from '../../http/body-limit.js';
import { type HttpEnv, type RequestContext, requestContext } from '../../http/context.js';
import { INVALID_JSON_BODY_MESSAGE } from '../../http/errors.js';
import { access } from '../../http/middleware.js';
import { serializeDates } from '../../http/route-helpers.js';
import { principalOf } from '../auth/session.js';
import { type StartRunDependencies, startRun } from '../chat/use-cases.js';
import { authorizeRun } from '../runs/stream.js';

const bodyLimitHandler = requestBodyLimit(1_048_576);
const INVALID_PAYLOAD_MESSAGE = '请求体格式不正确';

function verifyWebhookSignature(
  secret: string,
  tsHeader: string | undefined,
  sigHeader: string | undefined,
  rawBody: string,
) {
  if (!tsHeader || !sigHeader || !/^\d{10}$|^\d{13}$/.test(tsHeader)) return false;
  const tsMs = tsHeader.length === 13 ? Number(tsHeader) : Number(tsHeader) * 1000;
  if (Math.abs(Date.now() - tsMs) > 300_000) return false;
  const digest = new Bun.CryptoHasher('sha256', secret)
    .update(`${tsHeader}.${rawBody}`)
    .digest('hex');
  const [expected, actual] = [Buffer.from(`sha256=${digest}`), Buffer.from(sigHeader)];
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

async function principalForBusinessId(
  context: RequestContext,
  businessId: string,
): Promise<Extract<Principal, { kind: 'user' }> | null> {
  const user = await repo.accounts.getAuthUserForPrincipal(context.db, businessId);
  return user === null || user.disabled ? null : principalOf(context, user);
}

async function authenticateApiToken(context: RequestContext, scope: IntegrationScope) {
  const token = bearerToken(context.request.headers.get('authorization') ?? undefined);
  if (token === undefined) fail('UNAUTHORIZED', '缺少 API token');
  const row = await repo.integrations.getApiTokenByHash(context.db, sha256Hex(token));
  if (
    row === null ||
    row.revokedAt !== null ||
    (row.expiresAt !== null && row.expiresAt.getTime() <= Date.now())
  ) {
    fail('UNAUTHORIZED', 'API token 无效、已撤销或已过期');
  }
  const principal = await principalForBusinessId(context, row.ownerBusinessId);
  if (principal === null) fail('UNAUTHORIZED', 'API token 所属账户不可用');
  if (!row.scopes.includes(scope)) fail('FORBIDDEN', `API token 缺少 ${scope} 权限`);
  context.principal = principal;
  void repo.integrations
    .touchApiToken(context.db, row.id)
    .catch((err: unknown) =>
      context.log.warn({ err, tokenId: row.id }, 'api token last used update failed'),
    );
  return row;
}

const startRunDeps = (context: RequestContext): StartRunDependencies => ({
  db: context.db,
  client: context.client,
  config: context.config,
  log: context.log,
  requestId: context.requestId,
  authorize: (permissionId, resource, msg) =>
    msg === undefined
      ? authorize(context, permissionId, resource)
      : authorizeObject(context, permissionId, resource, msg),
});

function parseJsonSchema<T extends z.ZodTypeAny>(raw: string, schema: T): z.infer<T> {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    fail('INVALID_INPUT', INVALID_JSON_BODY_MESSAGE);
  }
  const parsed = schema.safeParse(parsedJson);
  if (!parsed.success)
    fail('INVALID_INPUT', parsed.error.issues[0]?.message ?? INVALID_PAYLOAD_MESSAGE);
  return parsed.data;
}

async function submitExternalRun(
  c: Context<HttpEnv>,
  context: RequestContext,
  input: {
    principal: Extract<Principal, { kind: 'user' }>;
    source: { kind: 'api_token' | 'webhook'; id: string };
    idempotencyKey?: string;
    request: { agentId: string; message: string; conversationId?: string };
    audit: { action: string; input: Record<string, unknown> };
  },
) {
  const requestHash = sha256Hex(
    JSON.stringify({
      agentId: input.request.agentId,
      message: input.request.message,
      conversationId: input.request.conversationId ?? null,
    }),
  );
  const externalRequest =
    input.idempotencyKey === undefined
      ? undefined
      : {
          sourceKind: input.source.kind,
          sourceId: input.source.id,
          idempotencyKey: input.idempotencyKey,
          requestHash,
        };
  const body: ChatRequest = {
    agentId: input.request.agentId,
    message: input.request.message,
    ...(input.request.conversationId === undefined
      ? {}
      : { conversationId: input.request.conversationId }),
  };
  const result = await startRun(input.principal, body, startRunDeps(context), {
    trigger: 'event',
    auditInput: input.audit.input,
    ...(externalRequest === undefined ? {} : { externalRequest }),
  });
  if (result === null) fail('INTERNAL_ERROR', '运行创建失败');
  if ('replayed' in result && result.replayed === true) {
    const run = await repo.chat.getRun(context.db, result.runId);
    if (run === null) fail('INTERNAL_ERROR', ORIGINAL_RUN_UNAVAILABLE_MESSAGE);
    return c.json(
      externalRunAcceptedSchema.parse({
        runId: result.runId,
        conversationId: result.conversationId,
        status: run.status,
        replayed: true,
      }),
      200,
    );
  }
  await auditOk(context, input.audit.action, result.runId, input.audit.input, {
    actor: input.principal.businessId,
  });
  return c.json(
    externalRunAcceptedSchema.parse({
      runId: result.runId,
      conversationId: result.conversationId,
      status: 'queued',
    }),
    202,
  );
}

export function registerIntegrationsHttp(app: Hono<HttpEnv>): void {
  const apiTokenAccess = (reason: string) =>
    access({ kind: 'service', boundary: 'api-token', reason });

  app.post(
    '/api/v1/runs',
    bodyLimitHandler,
    apiTokenAccess('external run submission authenticates with an application API token'),
    async (c) => {
      const context = requestContext(c);
      const token = await authenticateApiToken(context, 'runs.create');
      const principal = requireUser(context);
      const idempotencyKey = c.req.header('idempotency-key');
      if (
        idempotencyKey !== undefined &&
        (idempotencyKey.length < 1 || idempotencyKey.length > 200)
      ) {
        fail('INVALID_INPUT', 'Idempotency-Key 长度必须在 1 到 200 之间');
      }
      const data = parseJsonSchema(
        await c.req.text().catch(() => fail('INVALID_INPUT', INVALID_JSON_BODY_MESSAGE)),
        externalRunInputSchema,
      );
      return submitExternalRun(c, context, {
        principal,
        source: { kind: 'api_token', id: token.id },
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
        request: {
          agentId: data.agentId,
          message: data.message,
          ...(data.conversationId === undefined ? {} : { conversationId: data.conversationId }),
        },
        audit: {
          action: 'integration.api_run.submitted',
          input: {
            agentId: data.agentId,
            tokenId: token.id,
            idempotent: idempotencyKey !== undefined,
          },
        },
      });
    },
  );

  app.get(
    '/api/v1/runs/:id',
    apiTokenAccess('external run status authenticates with an application API token'),
    async (c) => {
      const context = requestContext(c);
      const token = await authenticateApiToken(context, 'runs.read');
      const run = await authorizeRun(context, c.req.param('id'), 'runs.read');
      if (run.initiatedBy !== token.ownerBusinessId) notFound('run');
      return c.json(
        externalRunStatusSchema.parse({
          ...serializeDates({
            id: run.id,
            status: run.status,
            agentId: run.agentId,
            conversationId: run.conversationId,
            trigger: run.trigger,
            createdAt: run.createdAt,
            startedAt: run.startedAt,
            endedAt: run.endedAt,
            error: run.error,
            turns: run.turns,
            inputTokens: run.inputTokens,
            outputTokens: run.outputTokens,
          }),
          costUsd: run.costUsd === null ? null : Number(run.costUsd),
        }),
      );
    },
  );

  app.post(
    '/api/webhooks/inbound/:id',
    bodyLimitHandler,
    access({
      kind: 'service',
      boundary: 'webhook',
      reason: 'inbound webhook authenticates with an HMAC signature',
    }),
    async (c) => {
      const context = requestContext(c);
      const endpoint = await repo.integrations.getInboundWebhookEndpoint(
        context.db,
        c.req.param('id'),
      );
      if (endpoint === null || !endpoint.enabled) fail('NOT_FOUND', 'Webhook 端点不存在或已停用');
      const rawBody = await c.req.text();
      const secret =
        (await decryptSecrets(endpoint.secretEncrypted, context.config.APP_SECRET_KEY)).secret ??
        '';
      if (
        !verifyWebhookSignature(
          secret,
          c.req.header('x-agentport-timestamp'),
          c.req.header('x-agentport-signature'),
          rawBody,
        )
      ) {
        fail('UNAUTHORIZED', 'Webhook 签名校验失败');
      }
      const data = parseJsonSchema(rawBody, inboundWebhookPayloadSchema);
      const headerKey = c.req.header('x-idempotency-key');
      if (headerKey !== undefined && headerKey !== data.eventId)
        fail('INVALID_INPUT', 'X-Idempotency-Key 必须与 eventId 一致');
      const principal = await principalForBusinessId(context, endpoint.ownerBusinessId);
      if (principal === null) fail('UNAUTHORIZED', 'Webhook 端点所属账户不可用');
      context.principal = principal;
      return submitExternalRun(c, context, {
        principal,
        source: { kind: 'webhook', id: endpoint.id },
        idempotencyKey: data.eventId,
        request: {
          agentId: endpoint.agentId,
          message: data.message,
          ...(data.conversationId === undefined ? {} : { conversationId: data.conversationId }),
        },
        audit: {
          action: 'integration.webhook.triggered',
          input: { endpointId: endpoint.id, eventId: data.eventId },
        },
      });
    },
  );
}
