import * as s from '@agentport/shared';
import { z } from 'zod';
import * as b from './base.js';

const { accepted, o, okOutput, paged, pageQ, post, reqId, scope, sf, statusBody, zr, zs } = b;

const convParams = o({ conversationId: reqId });
const convs = scope({ prefix: '/conversations' });
const conv = convs.with({ prefix: '/{id}', params: s.idParams });
const runErrA = ['AGENT_DISABLED', 'BUDGET_EXCEEDED', 'CONTENT_BLOCKED'] as const;
const runErrors = [...runErrA, 'CONTENT_APPROVAL_REQUIRED', 'CONFLICT'] as const;
const startRunOut = z.union([
  statusBody(
    202,
    o({
      ...sf('runId conversationId'),
      attachments: z.array(s.messageAttachmentSchema).optional(),
    }),
  ),
  statusBody(204, z.undefined()),
]);
const callToolOut = z.union([
  statusBody(202, s.openUiToolResultSchema),
  statusBody(200, s.openUiToolResultSchema),
]);
const callToolBody = o({ args: zr.default({}), messageId: reqId, blockKey: zs.min(1).max(256) });

export const chatContract = {
  startRun: accepted('/chat', 'conversations.create', startRunOut, {
    outputStructure: 'detailed',
    rateLimit: 20,
    errors: runErrors,
    body: s.chatRequestSchema,
  }),
  regenerate: accepted(
    '/chat/{conversationId}/regenerate',
    'conversations.update',
    statusBody(202, o(sf('runId conversationId'))),
    {
      outputStructure: 'detailed',
      rateLimit: 20,
      errors: runErrors,
      params: convParams,
    },
  ),
  searchConversations: convs.get(
    '/search',
    'conversations.read',
    s.conversationSearchResponseSchema,
    { query: s.conversationSearchQuerySchema },
  ),
  conversation: conv.get('', 'conversations.read', s.conversationDetailSchema, { query: pageQ }),
  renameConversation: conv.patch('', 'conversations.update', s.publicConversationSchema, {
    body: s.conversationRenameSchema,
  }),
  deleteConversation: conv.del('', 'conversations.delete', z.undefined(), {
    status: 204,
    errors: ['CONFLICT'],
  }),
  cancelRun: accepted('/chat/{runId}/cancel', 'runs.cancel', okOutput, {
    params: o({ runId: reqId }),
  }),
  branchConversation: conv.created('/branch', 'conversations.create', s.conversationBranchSchema, {
    errors: ['CONFLICT'],
    body: o({ fromMessageId: reqId.optional() }),
  }),
  listConversations: convs.get('', 'conversations.read', paged(s.conversationSummarySchema), {
    query: pageQ.extend({ agentId: reqId.optional() }),
  }),
  saveOpenuiState: convs.put(
    '/{conversationId}/messages/{messageId}/openui-state',
    'conversations.update',
    o({ version: z.literal(1), blockKey: zs }),
    {
      params: o({ conversationId: reqId, messageId: reqId }),
      body: o({ blockKey: zs.min(1).max(256), state: zr }),
    },
  ),
  callOpenuiTool: post(
    '/chat/{conversationId}/openui/tools/{toolName}',
    'conversations.update',
    callToolOut,
    {
      status: 200,
      outputStructure: 'detailed',
      rateLimit: 60,
      params: o({ conversationId: reqId, toolName: reqId }),
      body: callToolBody,
    },
  ),
  approveOpenuiTool: post(
    '/chat/{conversationId}/openui/approvals/{approvalId}/approve',
    'runs.approve',
    o({ approvalId: zs, approvedAt: zs.nullable(), expiresAt: zs.nullable() }),
    {
      errors: ['CONFLICT'],
      params: o({ conversationId: reqId, approvalId: reqId }),
    },
  ),
  listOutputs: conv.get('/outputs', 'conversations.read', s.outputListSchema, {
    params: o({ id: s.outputOwnerIdSchema }),
    query: pageQ.extend({ runId: s.outputOwnerIdSchema.optional() }),
  }),
  output: conv.get('/outputs/{runId}', 'conversations.read', o({ file: s.outputFileSchema }), {
    params: o({ id: s.outputOwnerIdSchema, runId: s.outputOwnerIdSchema }),
    query: o({ path: s.outputPathSchema }),
  }),
};
