import * as s from '@agentport/shared';
import { z } from 'zod';
import { authed, itemsOf, okOutput, paged, pageQ, reqId, scope, statusBody } from './base.js';

const channelApprovalSchema = z.object({
  id: z.string(),
  channelId: z.string(),
  runId: z.string(),
  serverId: z.string(),
  serverName: z.string().nullable(),
  toolName: z.string(),
  argumentsSummary: z.record(z.string(), z.unknown()).nullable(),
  createdAt: z.string(),
  approvedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
});

const channelRunParams = z.object({ id: reqId, runId: reqId });
const memberParams = z.object({ id: reqId, businessId: reqId });
const agentParams = z.object({ id: reqId, agentId: reqId });
const approvalParams = z.object({ id: reqId, approvalId: reqId });

const base = scope({ prefix: '/channels' });
const ch = base.access(authed);
const item = base.with({ prefix: '/{id}', params: s.idParams }).access(authed);
const run = base.with({ prefix: '/{id}/runs/{runId}', params: channelRunParams }).access(authed);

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
    params: memberParams,
    body: z.object({ role: s.channelRoleSchema }),
  }),
  removeMember: item.del('/members/{businessId}', z.undefined(), {
    status: 204,
    errors: ['CONFLICT'],
    params: memberParams,
  }),
  addAgent: item.created('/agents', s.channelAgentBindingSchema, {
    errors: ['CONFLICT'],
    body: s.channelAgentInputSchema,
  }),
  updateAgent: item.patch('/agents/{agentId}', s.channelAgentBindingSchema, {
    params: agentParams,
    body: s.channelAgentWakeInputSchema,
  }),
  removeAgent: item.del('/agents/{agentId}', z.undefined(), { status: 204, params: agentParams }),
  messages: item.get('/messages', z.array(s.channelMessageSchema), {
    query: s.channelMessagesQuerySchema,
  }),
  postMessage: item.post(
    '/messages',
    z.union([statusBody(200, s.channelMessageSchema), statusBody(201, s.channelMessageSchema)]),
    {
      status: 200,
      outputStructure: 'detailed',
      errors: ['CONFLICT'],
      body: s.channelMessageInputSchema,
    },
  ),
  markRead: item.post('/read', s.channelReadStateSchema, { body: s.channelReadInputSchema }),
  handoff: item.created('/handoffs', s.channelMessageSchema, {
    errors: ['CONFLICT'],
    body: s.channelHandoffInputSchema,
  }),
  activeRuns: item.get(
    '/runs',
    itemsOf(
      z.object({
        runId: z.string(),
        agentId: z.string(),
        status: s.runStatusSchema,
        initiatedBy: z.string().nullable(),
        startedAt: z.string().nullable(),
      }),
    ),
    { query: z.object({ status: z.literal('active').default('active') }) },
  ),
  stopRun: run.accepted('/stop', okOutput),
  runDetail: run.get('', s.runDetailSchema),
  runQuestions: run.get('/questions', itemsOf(s.publicRunQuestionSchema)),
  respondToRunQuestion: run.post('/questions/{requestId}/response', s.publicRunQuestionSchema, {
    errors: ['CONFLICT'],
    params: channelRunParams.extend({ requestId: z.string().min(1).max(256) }),
    body: s.publicQuestionResponseSchema,
  }),
  runOutputs: run.get('/outputs', s.outputListSchema, { query: pageQ }),
  runOutputContent: run.get('/outputs/content', s.outputContentSchema, {
    query: z.object({ path: s.outputPathSchema }),
  }),
  disconnectAgent: item.post('/agents/{agentId}/disconnect', z.undefined(), {
    status: 204,
    params: agentParams,
  }),
  close: item.post('/close', z.object({ id: z.string(), archivedAt: z.string() })),
  approvals: item.get('/approvals', itemsOf(channelApprovalSchema)),
  approve: item.post('/approvals/{approvalId}/approve', channelApprovalSchema, {
    errors: ['CONFLICT'],
    params: approvalParams,
  }),
  deny: item.post('/approvals/{approvalId}/deny', channelApprovalSchema, {
    errors: ['CONFLICT'],
    params: approvalParams,
  }),
};
