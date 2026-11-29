import {
  AGENT_SELECTION_MISSING_MESSAGE,
  fail,
  isAppError,
  notFound,
  reviewAnchorMissingMessage,
  selectReviewWindow,
} from '@agentport/core';
import { type Database, repo } from '@agentport/db';
import {
  type AccessResource,
  DEFAULT_MEMORY_POLICY,
  INDEX_FILE_NAME,
  MEMORY_FILE_MAX_BYTES,
  MEMORY_FILE_TOO_LARGE_MESSAGE,
  MEMORY_REVIEW_NOT_FOUND_MESSAGE,
  type MemoryContentSnapshot,
  type MemoryReview,
  type MemoryReviewProposal,
  type MemoryReviewSource,
  type MemoryReviewTarget,
  memoryReviewProposalSchema,
  type PermissionId,
  validateMemoryContent,
} from '@agentport/shared';
import { authorizeObject, requireUser } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { assertTopicCapacity } from '../memory/changes.js';
import { listMemoryFiles } from '../memory/memory-files.js';

const CONVERSATION_MISSING_MESSAGE = '会话不存在，可能已被删除';

export type PersonalReviewPerm = 'personal_memory.review' | 'personal_memory.write';

const REVIEW_TARGET_PERMS: Record<
  MemoryReviewTarget['kind'],
  (
    businessId: string,
    target: MemoryReviewTarget,
    personalPerm: PersonalReviewPerm,
  ) => { permissions: readonly PermissionId[]; object: AccessResource; message: string }
> = {
  personal: (businessId, _target, personalPerm) => ({
    permissions: [personalPerm],
    object: { objectId: businessId, createdBy: businessId, privateContent: true },
    message: MEMORY_REVIEW_NOT_FOUND_MESSAGE,
  }),
  agent_memory: (_businessId, target) => {
    const agentId = target.kind === 'personal' ? '' : target.agentId;
    return {
      permissions: ['agents.memory.read', 'agents.memory.write'],
      object: { objectId: agentId, agentId },
      message: AGENT_SELECTION_MISSING_MESSAGE,
    };
  },
  agent_rule: (_businessId, target) => {
    const agentId = target.kind === 'personal' ? '' : target.agentId;
    return {
      permissions: ['agents.rules.read', 'agents.rules.write'],
      object: { objectId: agentId, agentId },
      message: AGENT_SELECTION_MISSING_MESSAGE,
    };
  },
};

export async function authorizeReviewTarget(
  context: RequestContext,
  target: MemoryReviewTarget,
  personalPerm: PersonalReviewPerm,
): Promise<void> {
  const businessId = requireUser(context).businessId;
  const spec = REVIEW_TARGET_PERMS[target.kind](businessId, target, personalPerm);
  for (const permissionId of spec.permissions) {
    await authorizeObject(context, permissionId, spec.object, spec.message);
  }
}

export interface SnapshotMessage {
  id: string;
  role: string;
  text: string;
}

export async function messagesInSource(
  db: Database,
  source: MemoryReviewSource,
): Promise<SnapshotMessage[]> {
  const rows = await repo.chat.listMessages(db, source.conversationId);
  const messages = rows.map((row) => ({
    id: row.id,
    role: row.role,
    text: repo.chat.messageText(row.content) ?? '',
  }));
  const window = selectReviewWindow(messages, source);
  if (window.kind === 'missing') fail('INVALID_INPUT', reviewAnchorMissingMessage(window.anchor));
  if (window.from > window.through) fail('INVALID_INPUT', '审核起止消息顺序颠倒');
  return window.messages;
}

export async function sourceSummaries(
  db: Database,
  sources: MemoryReviewSource[],
): Promise<MemoryReview['sources']> {
  return Promise.all(
    sources.map(async (source) => {
      const conversation = await repo.chat.getConversation(db, source.conversationId);
      let messageCount = 0;
      try {
        messageCount = (await messagesInSource(db, source)).length;
      } catch (error) {
        if (!isAppError(error)) throw error;
      }
      return {
        conversationId: source.conversationId,
        title: conversation?.title ?? '',
        messageCount,
      };
    }),
  );
}

export function toReview(
  detail: repo.memoryReviews.MemoryReviewDetail,
  sources: MemoryReview['sources'],
): MemoryReview {
  return {
    runId: detail.runId,
    modelAgentId: detail.modelAgentId,
    target: detail.target,
    status: detail.status,
    decision: detail.decision,
    createdAt: detail.createdAt.toISOString(),
    sources,
    before: detail.before,
    proposal: detail.proposal ?? null,
    appliedChangeId: detail.appliedChangeId ?? null,
    costUsd: detail.costUsd ?? null,
    error: detail.error ?? null,
  };
}

export async function readReview(
  db: Database,
  businessId: string,
  runId: string,
): Promise<MemoryReview> {
  const detail = await repo.memoryReviews.findForUser(db, businessId, runId);
  if (!detail) fail('NOT_FOUND', MEMORY_REVIEW_NOT_FOUND_MESSAGE);
  return toReview(detail, await sourceSummaries(db, detail.sources));
}

export async function validatedProposal(
  db: Database,
  review: { proposal: unknown; sources: MemoryReviewSource[] },
): Promise<MemoryReviewProposal> {
  const parsed = memoryReviewProposalSchema.safeParse(review.proposal);
  if (!parsed.success) fail('INVALID_INPUT', '记忆提案格式非法，无法采纳');
  const proposal = parsed.data;
  if (proposal.proposedContent === null) return proposal;

  const messages = new Map<string, SnapshotMessage>();
  for (const source of review.sources) {
    try {
      for (const message of await messagesInSource(db, source)) {
        messages.set(message.id, message);
      }
    } catch (error) {
      if (!isAppError(error)) throw error;
    }
  }
  let hasUserBasis = false;
  for (const evidence of proposal.evidence) {
    const message = messages.get(evidence.messageId);
    if (!message) fail('INVALID_INPUT', '记忆提案引用了来源窗口之外的消息，无法采纳');
    if (!message.text.includes(evidence.quote)) {
      fail('INVALID_INPUT', '记忆提案的引用不是消息原文的连续片段，无法采纳');
    }
    if (evidence.kind === 'assistant_suggestion') {
      if (message.role !== 'assistant') fail('INVALID_INPUT', '助手建议必须引用助手消息，无法采纳');
    } else {
      if (message.role !== 'user') {
        fail('INVALID_INPUT', '用户事实与已确认决定必须引用用户消息，无法采纳');
      }
      hasUserBasis = true;
    }
  }
  if (!hasUserBasis) {
    fail('INVALID_INPUT', '记忆提案没有用户事实或已确认决定作为依据，无法采纳');
  }
  return proposal;
}

export function validateProposalAfter(
  target: MemoryReviewTarget,
  after: MemoryContentSnapshot,
): void {
  if (after.content !== null && Buffer.byteLength(after.content, 'utf8') > MEMORY_FILE_MAX_BYTES) {
    fail('PAYLOAD_TOO_LARGE', MEMORY_FILE_TOO_LARGE_MESSAGE);
  }
  if (after.content !== null) {
    const problem = validateMemoryContent(
      target.kind === 'agent_memory' ? target.name : '',
      after.content,
    );
    if (problem) fail('INVALID_INPUT', problem);
  }
  if (after.index?.content != null) {
    const problem = validateMemoryContent(INDEX_FILE_NAME, after.index.content);
    if (problem) fail('INVALID_INPUT', problem);
  }
}

export async function loadConversationInScope(
  db: Database,
  businessId: string,
  conversationId: string,
  scope: 'own' | undefined,
): Promise<repo.chat.Conversation> {
  const conversation = await repo.chat.getConversation(db, conversationId);
  if (!conversation) {
    if (scope === 'own') fail('NOT_FOUND', CONVERSATION_MISSING_MESSAGE);
    notFound('conversation');
  }
  if (scope === 'own' && conversation.createdBy !== businessId) {
    fail('NOT_FOUND', CONVERSATION_MISSING_MESSAGE);
  }
  return conversation;
}

export async function authorizeReviewInput(
  context: RequestContext,
  input: { scope: 'own' | undefined; sources: MemoryReviewSource[]; target: MemoryReviewTarget },
): Promise<Array<{ source: MemoryReviewSource; conversation: repo.chat.Conversation }>> {
  const businessId = requireUser(context).businessId;
  const authorized: Array<{ source: MemoryReviewSource; conversation: repo.chat.Conversation }> =
    [];
  for (const source of input.sources) {
    const conversation = await loadConversationInScope(
      context.db,
      businessId,
      source.conversationId,
      input.scope,
    );
    await authorizeObject(
      context,
      'conversations.read',
      { objectId: conversation.id, createdBy: conversation.createdBy, privateContent: true },
      CONVERSATION_MISSING_MESSAGE,
    );
    authorized.push({ source, conversation });
  }
  await authorizeReviewTarget(context, input.target, 'personal_memory.review');
  return authorized;
}

export async function resolveModelAgent(db: Database, agentId: string, businessId: string) {
  const agent = await repo.agents.getAgent(db, agentId);
  if (!agent) notFound('agent');
  if (!agent.enabled) fail('AGENT_DISABLED', '该智能体已停用，无法执行记忆审核');
  const version =
    agent.publishedVersion === null
      ? null
      : await repo.agentVersions.getAgentVersion(db, agentId, agent.publishedVersion);
  await db.transaction((tx) =>
    repo.governance.assertRunBudget(tx, {
      agentId,
      initiatedBy: businessId,
      definition: version?.definition ?? null,
    }),
  );
  return agent;
}

export async function assertProposalAllowed(
  context: RequestContext,
  target: MemoryReviewTarget,
): Promise<void> {
  if (target.kind !== 'agent_memory') return;
  const policy =
    (await repo.agents.getAgentMemoryPolicy(context.db, target.agentId)) ?? DEFAULT_MEMORY_POLICY;
  if (!policy.enabled) fail('CONFLICT', '该专家的记忆已停用，暂不接受新的记忆提案');
  if (target.name === INDEX_FILE_NAME) return;
  const slug = await repo.agents.findAgentSlug(context.db, target.agentId);
  if (slug === null) notFound('agent');
  const files = (await listMemoryFiles(context.config.WORKSPACES_DIR, slug)).files;
  if (files.some((file) => file.name === target.name)) return;
  await assertTopicCapacity(context.db, context.config.WORKSPACES_DIR, slug, target.agentId);
}
