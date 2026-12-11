import * as S from '@agentport/shared';

import * as B from './base.js';

const { pageOf, pq, scopeA, typeIdParam } = B;

const apiTokenAcc = {
  kind: 'service',
  boundary: 'api-token',
  reason: 'external v1 API authenticates with an application API token',
} as const;

const v1 = scopeA('/v1', apiTokenAcc);
const runP = typeIdParam('run');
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
const E_RUN_INSTRUCTION = ['CONFLICT', 'CONTENT_BLOCKED', 'CONTENT_APPROVAL_REQUIRED'] as const;

export const externalV1Contract = {
  agents: {
    list: v1('GET /agents', pageOf(S.externalAgentSchema), { q: pq }),
  },
  runs: {
    create: v1('POST:202 /runs', S.externalRunAcceptedSchema, {
      b: S.externalRunInputSchema,
      e: E_RUN_CREATE,
    }),
    list: v1('GET /runs', pageOf(S.externalRunStatusSchema), {
      q: S.externalRunListQuerySchema,
    }),
    get: v1('GET /runs/{id}', S.externalRunStatusSchema, {
      p: runP,
      q: S.externalRunGetQuerySchema,
    }),
    cancel: v1('POST /runs/{id}/cancel', S.externalRunCancelResultSchema, {
      p: runP,
      empty: true,
    }),
    addInstruction: v1('POST:201 /runs/{id}/instructions', S.externalRunInstructionResultSchema, {
      p: runP,
      b: S.externalRunInstructionInputSchema,
      e: E_RUN_INSTRUCTION,
    }),
  },
};
