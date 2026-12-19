import * as S from '@agentport/shared';

import * as B from './base.js';

const { obj, pageOf, pq, scopeA, str, typeIdObj, typeIdParam } = B;

const v1 = scopeA('/v1', {
  kind: 'service',
  boundary: 'api-token',
  reason: 'external v1 API authenticates with an application API token',
});
const runP = typeIdParam('run');
const kbP = typeIdObj({ baseId: 'knowledgeBase' });
const E_RUN_CREATE = [
  'CONFLICT',
  'IDEMPOTENCY_KEY_CONFLICT',
  'IDEMPOTENCY_IN_PROGRESS',
  'AGENT_DISABLED',
  'BUDGET_EXCEEDED',
  'AGENT_BUDGET_EXCEEDED',
  'CONTENT_BLOCKED',
  'CONTENT_APPROVAL_REQUIRED',
] as const;

export const externalV1Contract = {
  agents: { list: v1('GET /agents', pageOf(S.externalAgentSchema), { q: pq }) },
  runs: {
    create: v1('POST:202 /runs', S.externalRunAcceptedSchema, { b: S.externalRunInputSchema, e: E_RUN_CREATE }),
    list: v1('GET /runs', pageOf(S.externalRunStatusSchema), { q: S.externalRunListQuerySchema }),
    get: v1('GET /runs/{id}', S.externalRunStatusSchema, { p: runP, q: S.externalRunGetQuerySchema }),
    cancel: v1('POST /runs/{id}/cancel', S.externalRunCancelResultSchema, { p: runP, empty: true }),
    addInstruction: v1('POST:201 /runs/{id}/instructions', S.externalRunInstructionResultSchema, {
      p: runP,
      b: S.externalRunInstructionInputSchema,
      e: [
        'CONFLICT',
        'IDEMPOTENCY_KEY_CONFLICT',
        'IDEMPOTENCY_IN_PROGRESS',
        'CONTENT_BLOCKED',
        'CONTENT_APPROVAL_REQUIRED',
      ],
    }),
  },
  knowledgeBases: {
    list: v1('GET /knowledge-bases', pageOf(S.externalKnowledgeBaseSchema), { q: pq }),
    search: v1('POST /knowledge-bases/{baseId}/search', S.knowledgeSearchResultSchema, {
      p: kbP,
      b: S.externalKnowledgeSearchInputSchema,
      e: ['CONFLICT', 'BASE_DISABLED'],
    }),
    searchAll: v1('POST /knowledge/search', S.multiBaseSearchResultSchema, {
      b: S.externalKnowledgeSearchAllInputSchema,
      e: ['CONFLICT'],
    }),
    listDocuments: v1('GET /knowledge-bases/{baseId}/documents', pageOf(S.externalKnowledgeDocumentSchema), {
      p: kbP,
      q: pq.extend({ q: str.max(200).optional(), status: S.knowledgeDocumentStatusSchema.optional() }),
    }),
    createDocument: v1('POST:202 /knowledge-bases/{baseId}/documents', obj(B.strs('documentId jobId')), {
      p: kbP,
      b: S.externalKnowledgeCreateDocumentInputSchema,
      e: ['BUDGET_EXCEEDED', 'CONFLICT', 'BASE_DISABLED'],
    }),
  },
};
