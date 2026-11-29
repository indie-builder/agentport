import * as s from '@agentport/shared';
import { z } from 'zod';
import * as b from './base.js';

const { authed, itemsOf, nsf, o, okOutput, paged, pageQ, reqId, scope, sf, statusBody, zr, zs } = b;

const approvalSchema = o({
  ...sf('id channelId runId serverId toolName createdAt'),
  ...nsf('serverName approvedAt expiresAt'),
  argumentsSummary: zr.nullable(),
});
const activeRunSchema = o({
  ...sf('runId agentId'),
  status: s.runStatusSchema,
  ...nsf('initiatedBy startedAt'),
});
const runP = o({ id: reqId, runId: reqId });
const memberP = o({ id: reqId, businessId: reqId });
const agentP = o({ id: reqId, agentId: reqId });
const approvalP = o({ id: reqId, approvalId: reqId });
const postMsgOut = z.union([
  statusBody(200, s.channelMessageSchema),
  statusBody(201, s.channelMessageSchema),
]);

const base = scope({ prefix: '/channels' });
const ch = base.access(authed);
const item = base.with({ prefix: '/{id}', params: s.idParams }).access(authed);
const run = base.with({ prefix: '/{id}/runs/{runId}', params: runP }).access(authed);

export const channelsContract = {
  list: ch.get('', paged(s.channelListItemSchema), { query: pageQ }),
  create: ch.created('', s.channelSchema, { body: s.channelCreateSchema }),
  detail: item.get('', s.channelDetailSchema),
  update: item.patch('', s.channelSchema, { body: s.channelUpdateSchema }),
  addMember: item.created('/members', s.channelMemberSchema, {
    errors: ['CONFLICT'],
    body: s.channelMemberInputSchema,
  }),
  updateMember: item.patch('/members/{businessId}', s.channelMemberSchema, {
    errors: ['CONFLICT'],
    params: memberP,
    body: o({ role: s.channelRoleSchema }),
  }),
  removeMember: item.del('/members/{businessId}', z.undefined(), {
    status: 204,
    errors: ['CONFLICT'],
    params: memberP,
  }),
  addAgent: item.created('/agents', s.channelAgentBindingSchema, {
    errors: ['CONFLICT'],
    body: s.channelAgentInputSchema,
  }),
  updateAgent: item.patch('/agents/{agentId}', s.channelAgentBindingSchema, {
    params: agentP,
    body: s.channelAgentWakeInputSchema,
  }),
  removeAgent: item.del('/agents/{agentId}', z.undefined(), { status: 204, params: agentP }),
  messages: item.get('/messages', z.array(s.channelMessageSchema), {
    query: s.channelMessagesQuerySchema,
  }),
  postMessage: item.post('/messages', postMsgOut, {
    status: 200,
    outputStructure: 'detailed',
    errors: ['CONFLICT'],
    body: s.channelMessageInputSchema,
  }),
  markRead: item.post('/read', s.channelReadStateSchema, { body: s.channelReadInputSchema }),
  handoff: item.created('/handoffs', s.channelMessageSchema, {
    errors: ['CONFLICT'],
    body: s.channelHandoffInputSchema,
  }),
  activeRuns: item.get('/runs', itemsOf(activeRunSchema), {
    query: o({ status: z.literal('active').default('active') }),
  }),
  stopRun: run.accepted('/stop', okOutput),
  runDetail: run.get('', s.runDetailSchema),
  runQuestions: run.get('/questions', itemsOf(s.publicRunQuestionSchema)),
  respondToRunQuestion: run.post('/questions/{requestId}/response', s.publicRunQuestionSchema, {
    errors: ['CONFLICT'],
    params: runP.extend({ requestId: zs.min(1).max(256) }),
    body: s.publicQuestionResponseSchema,
  }),
  runOutputs: run.get('/outputs', s.outputListSchema, { query: pageQ }),
  runOutputContent: run.get('/outputs/content', s.outputContentSchema, {
    query: o({ path: s.outputPathSchema }),
  }),
  disconnectAgent: item.post('/agents/{agentId}/disconnect', z.undefined(), {
    status: 204,
    params: agentP,
  }),
  close: item.post('/close', o(sf('id archivedAt'))),
  approvals: item.get('/approvals', itemsOf(approvalSchema)),
  approve: item.post('/approvals/{approvalId}/approve', approvalSchema, {
    errors: ['CONFLICT'],
    params: approvalP,
  }),
  deny: item.post('/approvals/{approvalId}/deny', approvalSchema, {
    errors: ['CONFLICT'],
    params: approvalP,
  }),
};
