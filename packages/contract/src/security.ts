import * as s from '@agentport/shared';
import { z } from 'zod';
import { scope } from './base.js';

const sec = scope({ prefix: '/security' });
const read = sec.access('security.read');
const manage = sec.access('security.manage');

export const securityContract = {
  policies: {
    list: read.get('/policies', z.array(s.contentPolicySchema)),
    create: manage.created('/policies', s.contentPolicySchema, {
      body: s.contentPolicyCreateSchema,
    }),
    update: manage.patch('/policies/{id}', s.contentPolicySchema, {
      params: s.idParams,
      body: s.contentPolicyUpdateSchema,
    }),
    remove: manage.delVoid('/policies/{id}', { params: s.idParams }),
  },
  events: {
    list: read.get('/events', s.cursorPageSchema(s.policyEventSchema), {
      query: s.pageQuerySchema.extend({
        sourceKind: s.policySourceKindSchema.optional(),
        action: s.contentPolicyActionSchema.optional(),
      }),
    }),
  },
  approvals: {
    list: read.get('/approvals', s.cursorPageSchema(s.policyApprovalSchema), {
      query: s.pageQuerySchema.extend({ status: s.policyApprovalStatusSchema.default('pending') }),
    }),
    decide: manage.post('/approvals/{id}/decision', s.policyApprovalSchema, {
      errors: ['CONFLICT'],
      params: s.idParams,
      body: s.policyApprovalDecisionSchema,
    }),
  },
  violations: {
    list: read.get('/violations', s.cursorPageSchema(s.violationCaseSchema), {
      query: s.pageQuerySchema.extend({ status: s.violationCaseStatusSchema.optional() }),
    }),
    update: manage.patch('/violations/{id}', s.violationCaseSchema, {
      params: s.idParams,
      body: s.violationCaseUpdateSchema,
    }),
  },
  toolPolicies: {
    list: read.get('/tool-policies', z.array(s.toolApprovalPolicySchema)),
    create: manage.created('/tool-policies', s.toolApprovalPolicySchema, {
      body: s.toolApprovalPolicyCreateSchema,
    }),
    update: manage.patch('/tool-policies/{id}', s.toolApprovalPolicySchema, {
      params: s.idParams,
      body: s.toolApprovalPolicyUpdateSchema,
    }),
    remove: manage.delVoid('/tool-policies/{id}', { params: s.idParams }),
  },
};
