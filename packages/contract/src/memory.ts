import * as s from '@agentport/shared';
import { z } from 'zod';
import { get, post, put, scope } from './base.js';

export const personalMemoryWriteResponseSchema = s.personalMemorySchema.extend({
  changeId: z.string(),
});
export const memoryVersionListSchema = s.cursorPageSchema(s.memoryChangeSchema);
export const agentMemoryVersionParams = s.idParams.extend({ name: s.memoryFileNameSchema });
export const agentRuleVersionParams = s.idParams.extend({ slug: s.slugSchema });
export const agentMemoryPolicyBodySchema = z.object({ policy: s.memoryPolicySchema }).strict();
export const agentMemoryPolicyResponseSchema = z.object({ policy: s.memoryPolicySchema }).strict();

const agent = scope({ prefix: '/agents/{id}', params: s.idParams });

export const memoryContract = {
  readPersonal: get('/me/memory', 'personal_memory.read', s.personalMemorySchema),
  writePersonal: put('/me/memory', 'personal_memory.write', personalMemoryWriteResponseSchema, {
    errors: ['CONFLICT'],
    body: s.writePersonalMemoryInputSchema,
  }),
  personalVersions: get('/me/memory/versions', 'personal_memory.read', memoryVersionListSchema, {
    query: s.pageQuerySchema,
  }),
  agentFileVersions: agent.get(
    '/memory/{name}/versions',
    'agents.memory.read',
    memoryVersionListSchema,
    {
      params: agentMemoryVersionParams,
      query: s.pageQuerySchema,
    },
  ),
  agentRuleVersions: agent.get(
    '/rules/{slug}/versions',
    'agents.rules.read',
    memoryVersionListSchema,
    {
      params: agentRuleVersionParams,
      query: s.pageQuerySchema,
    },
  ),
  agentMemoryOverview: agent.get(
    '/memory/overview',
    'agents.memory.read',
    s.agentMemoryOverviewSchema,
  ),
  agentMemoryAssembly: agent.get(
    '/memory/assembly',
    'agents.memory.read',
    s.agentMemoryAssemblySchema,
  ),
  updateAgentMemoryPolicy: agent.put(
    '/memory/policy',
    'agents.memory.write',
    agentMemoryPolicyResponseSchema,
    {
      errors: ['CONFLICT'],
      body: agentMemoryPolicyBodySchema,
    },
  ),
  rollback: post('/memory/changes/{id}/rollback', 'personal_memory.write', s.memoryChangeSchema, {
    errors: ['CONFLICT', 'CONFLICT_STALE'],
    params: s.idParams,
  }),
};
