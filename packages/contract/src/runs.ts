import * as s from '@agentport/shared';
import { z } from 'zod';
import { itemsOf, nsf, o, paged, pageQ, reqId, scope, sf, zb, zs } from './base.js';

const runs = scope({ prefix: '/runs' });
const run = runs.with({ prefix: '/{id}', params: s.idParams });
const cRun = run.with({ errors: ['CONFLICT'] });
const readRun = run.access('runs.read');
const approvalBody = o({ approvalId: reqId });
const decisionBase = { ...sf('serverId toolName'), waiting: zb };
const listQ = pageQ.extend({
  agentId: reqId.optional(),
  status: s.runStatusSchema.optional(),
  trigger: s.runTriggerSchema.optional(),
  since: z.iso.datetime().optional(),
});
const approvalItem = o({
  ...sf('id serverId toolName createdAt'),
  ...nsf('serverName approvedAt deniedAt expiresAt'),
  waiting: zb,
});

export const runsContract = {
  list: runs.get('', 'runs.read', paged(s.runListItemSchema), { query: listQ }),
  detail: readRun.get('', s.runDetailSchema),
  feedback: readRun.get('/feedback', s.runFeedbackListSchema),
  submitFeedback: cRun.created('/feedback', 'runs.feedback', s.runFeedbackSchema, {
    body: s.submitRunFeedbackSchema,
  }),
  approvals: readRun.get('/approvals', itemsOf(approvalItem)),
  approve: cRun.post('/approve', 'runs.approve', o({ ...decisionBase, approvedAt: zs }), {
    body: approvalBody,
  }),
  deny: cRun.post('/deny', 'runs.approve', o({ ...decisionBase, deniedAt: zs }), {
    body: approvalBody,
  }),
  skillDraft: cRun.created('/skill-draft', 'skills.create', s.skillSchema),
  questions: readRun.get('/questions', itemsOf(s.publicRunQuestionSchema)),
  respondToQuestion: cRun.post(
    '/questions/{requestId}/response',
    'runs.questions.answer',
    s.publicRunQuestionSchema,
    {
      params: s.idParams.extend({ requestId: zs.min(1).max(256) }),
      body: s.publicQuestionResponseSchema,
    },
  ),
};
