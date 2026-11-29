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
