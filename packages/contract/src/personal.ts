import * as s from '@agentport/shared';
import { z } from 'zod';
import { reqId, scope } from './base.js';

const me = scope({ prefix: '/me' });

export const personalContract = {
  outputShares: me.get('/output-shares', 'conversations.share', s.personalOutputShareListSchema, {
    query: s.personalShareListQuerySchema,
  }),
  revokeOutputShare: me.delVoid('/output-shares/{id}', 'conversations.share', {
    params: z.object({ id: z.string().min(1).max(200) }),
  }),
  usage: me.get('/usage', 'overview.read', s.personalUsageSummarySchema, {
    query: s.personalUsageQuerySchema,
  }),
  runs: me.get('/runs', 'runs.read', s.personalRunListSchema, {
    query: s.personalRunListQuerySchema,
  }),
  exportRuns: me.get('/runs/export', 'runs.read', s.personalRunExportSchema, {
    query: s.personalRunExportQuerySchema,
  }),
  conversations: me.get(
    '/conversations',
    'conversations.read',
    s.cursorPageSchema(s.conversationSummarySchema),
    {
      query: s.pageQuerySchema.extend({ agentId: reqId.optional() }),
    },
  ),
  outputs: me.get('/outputs', 'conversations.read', s.personalOutputListSchema, {
    query: s.personalOutputListQuerySchema,
  }),
};
