import * as s from '@agentport/shared';
import { z } from 'zod';
import { reqId, scope } from './base.js';

const gov = scope({ prefix: '/governance' });
const read = gov.access('governance.read');
const manage = gov.access('governance.manage');
const resourceQuery = z.object({ resourceKind: s.resourceKindSchema, resourceId: reqId });
const businessParams = z.object({ businessId: s.businessIdSchema });

export const governanceContract = {
  departments: {
    list: read.get('/departments', s.cursorPageSchema(s.departmentSchema), {
      query: s.adminPageQuerySchema,
    }),
    create: manage.created('/departments', s.departmentSchema, {
      errors: ['CONFLICT'],
      body: s.departmentInputSchema,
    }),
    update: manage.patch('/departments/{id}', s.departmentSchema, {
      errors: ['CONFLICT'],
      params: s.idParams,
      body: s.departmentInputSchema,
    }),
    remove: manage.delVoid('/departments/{id}', { params: s.idParams }),
    members: manage.put('/departments/{id}/members', s.departmentSchema, {
      params: s.idParams,
      body: s.departmentMembersInputSchema,
    }),
  },
  budgets: {
    list: read.get('/budgets', s.cursorPageSchema(s.budgetStatusSchema), {
      query: s.adminPageQuerySchema,
    }),
    upsert: manage.put('/budgets', s.budgetStatusSchema, { body: s.budgetInputSchema }),
    remove: manage.delVoid('/budgets/{id}', { params: s.idParams }),
  },
  resourceGrants: {
    list: read.get('/resource-grants', z.array(s.resourceGrantSchema), { query: resourceQuery }),
    upsert: manage.put('/resource-grants', s.resourceGrantSchema, {
      body: s.resourceGrantInputSchema,
    }),
    remove: manage.delVoid('/resource-grants', {
      query: resourceQuery.extend({ businessId: s.businessIdSchema }),
    }),
  },
  resources: read.get('/resources', s.cursorPageSchema(s.governanceResourceSchema), {
    query: s.adminPageQuerySchema.extend({
      resourceKind: s.resourceKindSchema,
      q: z.string().max(200).optional(),
    }),
  }),
  identities: read.get('/identities', s.cursorPageSchema(s.governanceIdentitySchema), {
    query: s.adminPageQuerySchema.extend({ q: z.string().max(200).optional() }),
  }),
  handover: {
    checklist: read.get('/handover/{businessId}', s.handoverChecklistSchema, {
      params: businessParams,
    }),
    transfer: manage.post('/handover/{businessId}/transfer', s.handoverTransferResultSchema, {
      params: businessParams,
      body: s.handoverTransferInputSchema,
    }),
  },
  costSummary: read.get('/cost-summary', s.costSummarySchema, {
    query: z.object({
      days: z.coerce.number().int().min(1).max(365).default(30),
      groupBy: s.costGroupBySchema.default('user'),
    }),
  }),
  alerts: {
    get: read.get('/alerts', s.alertSettingsSchema),
    update: manage.put('/alerts', s.alertSettingsSchema, { body: s.alertSettingsSchema }),
  },
};
