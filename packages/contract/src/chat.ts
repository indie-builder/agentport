import * as s from '@agentport/shared';
import { z } from 'zod';
import { accepted, okOutput, paged, pageQ, post, reqId, scope, statusBody } from './base.js';

const convParams = z.object({ conversationId: reqId });
const convs = scope({ prefix: '/conversations' });
const conv = convs.with({ prefix: '/{id}', params: s.idParams });
const runErrors = [
  'AGENT_DISABLED',
  'BUDGET_EXCEEDED',
  'CONTENT_BLOCKED',
  'CONTENT_APPROVAL_REQUIRED',
  'CONFLICT',
] as const;

export const chatContract = {
  startRun: accepted(
    '/chat',
    'conversations.create',
    z.union([
      statusBody(
        202,
        z.object({
          runId: z.string(),
          conversationId: z.string(),
          attachments: z.array(s.messageAttachmentSchema).optional(),
        }),
      ),
      statusBody(204, z.undefined()),
    ]),
    { outputStructure: 'detailed', rateLimit: 20, errors: runErrors, body: s.chatRequestSchema },
  ),
  regenerate: accepted(
    '/chat/{conversationId}/regenerate',
    'conversations.update',
    statusBody(202, z.object({ runId: z.string(), conversationId: z.string() })),
    { outputStructure: 'detailed', rateLimit: 20, errors: runErrors, params: convParams },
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
    params: z.object({ runId: reqId }),
  }),
  branchConversation: conv.created('/branch', 'conversations.create', s.conversationBranchSchema, {
    errors: ['CONFLICT'],
    body: z.object({ fromMessageId: reqId.optional() }),
  }),
  listConversations: convs.get('', 'conversations.read', paged(s.conversationSummarySchema), {
    query: pageQ.extend({ agentId: reqId.optional() }),
  }),
  saveOpenuiState: convs.put(
    '/{conversationId}/messages/{messageId}/openui-state',
    'conversations.update',
    z.object({ version: z.literal(1), blockKey: z.string() }),
    {
      params: z.object({ conversationId: reqId, messageId: reqId }),
      body: z.object({
        blockKey: z.string().min(1).max(256),
        state: z.record(z.string(), z.unknown()),
      }),
    },
  ),
  callOpenuiTool: post(
    '/chat/{conversationId}/openui/tools/{toolName}',
    'conversations.update',
    z.union([statusBody(202, s.openUiToolResultSchema), statusBody(200, s.openUiToolResultSchema)]),
    {
      status: 200,
      outputStructure: 'detailed',
      rateLimit: 60,
      params: z.object({ conversationId: reqId, toolName: reqId }),
      body: z.object({
        args: z.record(z.string(), z.unknown()).default({}),
        messageId: reqId,
        blockKey: z.string().min(1).max(256),
      }),
    },
  ),
  approveOpenuiTool: post(
    '/chat/{conversationId}/openui/approvals/{approvalId}/approve',
    'runs.approve',
    z.object({
      approvalId: z.string(),
      approvedAt: z.string().nullable(),
      expiresAt: z.string().nullable(),
    }),
    { errors: ['CONFLICT'], params: z.object({ conversationId: reqId, approvalId: reqId }) },
  ),
  listOutputs: conv.get('/outputs', 'conversations.read', s.outputListSchema, {
    params: z.object({ id: s.outputOwnerIdSchema }),
    query: pageQ.extend({ runId: s.outputOwnerIdSchema.optional() }),
  }),
  output: conv.get(
    '/outputs/{runId}',
    'conversations.read',
    z.object({ file: s.outputFileSchema }),
    {
      params: z.object({ id: s.outputOwnerIdSchema, runId: s.outputOwnerIdSchema }),
      query: z.object({ path: s.outputPathSchema }),
    },
  ),
};
