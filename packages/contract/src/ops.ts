import * as s from '@agentport/shared';
import { z } from 'zod';
import { get, put, reqId, scope } from './base.js';

export const opsDaysQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(365).default(30),
});
export const scheduleRunsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

const schedules = scope({ prefix: '/schedules' });
const schedule = schedules.with({ prefix: '/{id}', params: s.idParams });
const integrations = scope({ prefix: '/integrations' });
const iRead = integrations.access('integrations.read');
const iManage = integrations.access('integrations.manage');

export const opsContract = {
  attention: get('/attention', 'operations.read', s.attentionSchema),
  retention: get('/retention', 'operations.read', s.retentionSettingsSchema),
  updateRetention: put('/retention', 'operations.manage', s.retentionSettingsSchema, {
    body: s.retentionUpdateSchema,
  }),
  schedules: {
    list: schedules.get('', 'schedules.read', s.cursorPageSchema(s.scheduleSchema), {
      query: s.pageQuerySchema,
    }),
    create: schedules.created('', 'schedules.manage', s.scheduleSchema, {
      body: s.scheduleInputSchema,
    }),
    update: schedule.patch('', 'schedules.manage', s.scheduleSchema, {
      errors: ['CONFLICT_STALE'],
      body: s.schedulePatchSchema,
    }),
    runs: schedule.get('/runs', 'schedules.read', z.array(s.scheduleRunSchema), {
      query: scheduleRunsQuerySchema,
    }),
    retry: schedule.created('/runs/{runId}/retry', 'schedules.manage', s.scheduleRunSchema, {
      errors: ['CONFLICT'],
      params: s.idParams.extend({ runId: reqId }),
    }),
    remove: schedule.delVoid('', 'schedules.manage'),
  },
  agentStats: get('/agents/{id}/stats', 'agents.read', s.agentStatsSchema, {
    params: s.idParams,
    query: opsDaysQuerySchema,
  }),
};

export const integrationsContract = {
  tokens: {
    list: iRead.get('/tokens', s.cursorPageSchema(s.apiTokenSchema), { query: s.pageQuerySchema }),
    create: iManage.created('/tokens', s.apiTokenCreateResultSchema, {
      body: s.apiTokenCreateInputSchema,
    }),
    revoke: iManage.delVoid('/tokens/{id}', { params: s.idParams }),
  },
  webhooks: {
    list: iRead.get('/webhooks', s.cursorPageSchema(s.webhookEndpointSchema), {
      query: s.pageQuerySchema,
    }),
    create: iManage.created('/webhooks', s.webhookEndpointCreateResultSchema, {
      body: s.webhookEndpointCreateInputSchema,
    }),
    remove: iManage.delVoid('/webhooks/{id}', { params: s.idParams }),
  },
};
