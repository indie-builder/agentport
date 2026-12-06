import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

import { idPrefixes, newId } from '@agentport/db';
import {
  externalRunAcceptedSchema,
  externalRunInputSchema,
  externalRunStatusSchema,
  ID_PREFIXES,
  inboundWebhookPayloadSchema,
  isTypeId,
  typeIdSchema,
} from '@agentport/shared';

import { startSuite, T, type TestSuite } from './helpers.js';

const ready = await T.ready;

type OpenApiDoc = {
  openapi: string;
  servers?: Array<{ url: string }>;
  paths: Record<string, Record<string, OpenApiOp>>;
  components?: {
    schemas?: Record<string, unknown>;
    securitySchemes?: Record<string, unknown>;
  };
};

type OpenApiOp = {
  operationId?: string;
  parameters?: Array<{ name: string; in: string; example?: unknown }>;
  requestBody?: { content?: Record<string, { example?: unknown }> };
  responses?: Record<string, { content?: Record<string, { example?: unknown }> }>;
};

describe('TypeID prefix single source of truth & validator', () => {
  it('shares the 66 entity prefixes between @agentport/shared and @agentport/db', () => {
    expect(Object.keys(ID_PREFIXES)).toHaveLength(66);
    expect(idPrefixes).toBe(ID_PREFIXES);
  });

  it('validates valid, malformed, and cross-entity TypeIDs via isTypeId and typeIdSchema', () => {
    const agentId = newId('agent');
    const convId = newId('conversation');

    expect(isTypeId('agent', agentId)).toBe(true);
    expect(isTypeId('agent', 'agt_01h2xcejqtf2nbrexx3vqjhp41')).toBe(true);
    expect(isTypeId('agent', convId)).toBe(false);
    expect(isTypeId('agent', 'agt_invalid')).toBe(false);
    expect(isTypeId('agent', 'agt_01h2xcejqtf2nbrexx3vqjhp4l')).toBe(false);
    expect(isTypeId('agent', '')).toBe(false);

    const agentSchema = typeIdSchema('agent');
    expect(agentSchema.safeParse(agentId).success).toBe(true);
    const bad = agentSchema.safeParse('conv_01h2xcejqtf2nbrexx3vqjhp41');
    expect(bad.success).toBe(false);
    if (!bad.success) {
      expect(bad.error.issues[0]?.message).toContain('agt_');
    }
  });
});

describe.skipIf(!ready)('OpenAPI docs separation, native routes & TypeID boundary check', () => {
  let s: TestSuite;

  beforeAll(async () => {
    s = await startSuite();
  });

  afterAll(() => s.close());

  it('serves public /api/v1/openapi.json with only external integration paths, examples, Problem and ErrorCodeCatalog', async () => {
    const doc = await s.anon.get<OpenApiDoc>('v1/openapi.json');

    expect(doc.openapi).toMatch(/^3\.1\./);
    expect(doc.servers).toEqual([{ url: '/api' }]);
    expect(Object.keys(doc.paths).sort()).toEqual(['/v1/runs', '/v1/runs/{id}', '/webhooks/inbound/{id}']);

    expect(doc.paths['/agents']).toBeUndefined();
    expect(doc.paths['/servers']).toBeUndefined();
    expect(doc.paths['/audit/export']).toBeUndefined();

    const schemas = doc.components?.schemas ?? {};
    expect(schemas.Problem).toBeDefined();
    expect(schemas.ErrorCodeCatalog).toBeDefined();
    expect(schemas.ExternalRunInput).toBeDefined();
    expect(schemas.ExternalRunAccepted).toBeDefined();
    expect(schemas.ExternalRunStatus).toBeDefined();
    expect(schemas.InboundWebhookPayload).toBeDefined();
    expect(schemas.ChatEvent).toBeUndefined();
    expect(schemas.AgentZipImport).toBeUndefined();

    expect(Object.keys(doc.components?.securitySchemes ?? {})).toEqual(['apiToken']);

    const submitOp = doc.paths['/v1/runs']?.post;
    expect(externalRunInputSchema.parse(submitOp?.requestBody?.content?.['application/json']?.example)).toBeDefined();
    expect(
      externalRunAcceptedSchema.parse(submitOp?.responses?.['202']?.content?.['application/json']?.example),
    ).toBeDefined();
    expect(
      externalRunAcceptedSchema.parse(submitOp?.responses?.['200']?.content?.['application/json']?.example),
    ).toBeDefined();

    const statusOp = doc.paths['/v1/runs/{id}']?.get;
    expect(
      externalRunStatusSchema.parse(statusOp?.responses?.['200']?.content?.['application/json']?.example),
    ).toBeDefined();

    const webhookOp = doc.paths['/webhooks/inbound/{id}']?.post;
    const headerNames = (webhookOp?.parameters ?? []).filter((p) => p.in === 'header').map((p) => p.name);
    expect(headerNames).toContain('Idempotency-Key');
    expect(headerNames).not.toContain('X-Idempotency-Key');
    expect(
      inboundWebhookPayloadSchema.parse(webhookOp?.requestBody?.content?.['application/json']?.example),
    ).toBeDefined();
    expect(
      externalRunAcceptedSchema.parse(webhookOp?.responses?.['202']?.content?.['application/json']?.example),
    ).toBeDefined();
    expect(
      externalRunAcceptedSchema.parse(webhookOp?.responses?.['200']?.content?.['application/json']?.example),
    ).toBeDefined();
  });

  it('includes missing native download routes and unified /agents/import & /agents/{id}/export in /api/openapi.json', async () => {
    const doc = await s.get<OpenApiDoc>('openapi.json');

    expect(doc.paths['/knowledge/bases/{id}/documents/download']?.post?.operationId).toBe('downloadKnowledgeDocuments');
    expect(doc.paths['/channels/{id}/messages/{messageId}/attachments/{attachmentId}/download']?.get?.operationId).toBe(
      'downloadChannelAttachment',
    );
    expect(doc.paths['/agents/import']?.post?.operationId).toBe('importAgentZip');
    expect(doc.paths['/agents/{id}/export']?.get?.operationId).toBe('exportAgentZip');
    expect(doc.paths['/import/agents']).toBeUndefined();
    expect(doc.paths['/export/agents/{id}']).toBeUndefined();
  });

  it('rejects mismatched TypeID prefix on GET /api/agents/:id/export with 400 INVALID_INPUT', async () => {
    const prob = await s.prob('GET', 'agents/conv_01h2xcejqtf2nbrexx3vqjhp41/export', 'INVALID_INPUT');
    expect(prob.message).toContain('agt_');
    expect(prob.path).toBe('/id');
  });
});
