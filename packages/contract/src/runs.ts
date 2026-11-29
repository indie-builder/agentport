import * as s from '@agentport/shared';
import { z } from 'zod';
import { itemsOf, paged, pageQ, reqId, scope } from './base.js';

const runs = scope({ prefix: '/runs' });
const run = runs.with({ prefix: '/{id}', params: s.idParams });
const cRun = run.with({ errors: ['CONFLICT'] });
const readRun = run.access('runs.read');
const approvalBody = z.object({ approvalId: reqId });
const decisionBase = { serverId: z.string(), toolName: z.string(), waiting: z.boolean() };

export const runsContract = {
  list: runs.get('', 'runs.read', paged(s.runListItemSchema), {
    query: pageQ.extend({
      agentId: reqId.optional(),
      status: s.runStatusSchema.optional(),
      trigger: s.runTriggerSchema.optional(),
      since: z.iso.datetime().optional(),
    }),
  }),
  detail: readRun.get('', s.runDetailSchema),
  feedback: readRun.get('/feedback', s.runFeedbackListSchema),
  submitFeedback: cRun.created('/feedback', 'runs.feedback', s.runFeedbackSchema, {
    body: s.submitRunFeedbackSchema,
  }),
  approvals: readRun.get(
    '/approvals',
    itemsOf(
      z.object({
        id: z.string(),
        serverId: z.string(),
        serverName: z.string().nullable(),
        toolName: z.string(),
        createdAt: z.string(),
        approvedAt: z.string().nullable(),
        deniedAt: z.string().nullable(),
        expiresAt: z.string().nullable(),
        waiting: z.boolean(),
      }),
    ),
  ),
  approve: cRun.post(
    '/approve',
    'runs.approve',
    z.object({ ...decisionBase, approvedAt: z.string() }),
    { body: approvalBody },
  ),
  deny: cRun.post('/deny', 'runs.approve', z.object({ ...decisionBase, deniedAt: z.string() }), {
    body: approvalBody,
  }),
  skillDraft: cRun.created('/skill-draft', 'skills.create', s.skillSchema),
  questions: readRun.get('/questions', itemsOf(s.publicRunQuestionSchema)),
  respondToQuestion: cRun.post(
    '/questions/{requestId}/response',
    'runs.questions.answer',
    s.publicRunQuestionSchema,
    {
      params: s.idParams.extend({ requestId: z.string().min(1).max(256) }),
      body: s.publicQuestionResponseSchema,
    },
  ),
};
