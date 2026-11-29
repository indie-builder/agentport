import { fail, notFound, readConversationAttachment, sha256Hex } from '@agentport/core';
import { repo } from '@agentport/db';
import {
  isTextAttachment,
  messageAttachments,
  type Principal,
  REGENERATE_MISSING_MESSAGE,
} from '@agentport/shared';
import { enqueueRunOrRollback } from '../runs/enqueue.js';
import { enforceContentPolicy } from '../security/policy-gate.js';
import { CONVERSATION_MISSING } from './access.js';
import { openUiActionContentSchema, openUiActionPolicyInputs } from './openui-actions.js';
import {
  applyActionPolicyParts,
  loadEnabledAuthorizedAgent,
  runAuditAndPolicyBase,
  type StartRunDependencies,
} from './use-cases.js';

export async function regenerateLastRun(
  principal: Extract<Principal, { kind: 'user' }>,
  conversationId: string,
  deps: StartRunDependencies,
) {
  const conversation = await repo.chat.getConversation(deps.db, conversationId);
  if (!conversation) notFound('conversation', '会话不存在或已被删除；请刷新后重试');
  const agentId = conversation.agentId;
  const acquireAgent = await loadEnabledAuthorizedAgent(
    deps,
    agentId,
    '该智能体已停用，无法重新生成；请到智能体页面启用后再试',
  );
  await deps.authorize(
    'conversations.update',
    { objectId: conversation.id, createdBy: conversation.createdBy, privateContent: true },
    CONVERSATION_MISSING,
  );
  const agent = await acquireAgent();
  const last = await repo.chat.getLastUserMessage(deps.db, conversationId);
  if (last === null || last.runId === null) return fail('CONFLICT', REGENERATE_MISSING_MESSAGE);
  const originalText = repo.chat.messageText(last.content) ?? '';
  const parsedParts = openUiActionContentSchema.safeParse(last.content);
  const originalParts = parsedParts.success ? parsedParts.data : undefined;
  const attachments = messageAttachments(last.content);
  const attachmentTexts = await Promise.all(
    attachments
      .filter(({ mimeType }) => isTextAttachment(mimeType))
      .map(async (attachment) => {
        const { data } = await readConversationAttachment({
          root: deps.config.WORKSPACES_DIR,
          slug: agent.slug,
          conversationId,
          attachment,
        });
        return data.toString('utf8');
      }),
  );
  const actionPolicy = originalParts ? openUiActionPolicyInputs(originalParts[1]) : undefined;
  const { policyDeps, audit } = runAuditAndPolicyBase(deps, principal.businessId);
  const policyDecision = await enforceContentPolicy({
    ...policyDeps,
    agentId,
    conversationId,
    origin: 'regenerate',
    sourceId: last.id,
    texts: [originalText, ...(actionPolicy?.values ?? [])],
    extraTexts: [
      ...attachmentTexts,
      ...attachments.map(({ filename }) => filename),
      ...(actionPolicy ? new Set(actionPolicy.keys) : []),
    ],
    payload: ([text, ...redactedActionValues]) => {
      const parts = applyActionPolicyParts(originalParts, text, actionPolicy, redactedActionValues);
      return {
        data: { message: text, openuiAction: parts },
        binding: {
          conversationId,
          messageId: last.id,
          message: text,
          storedTextHash: sha256Hex(originalText),
          openuiAction: parts,
          attachments: attachments.map(({ filename, sha256 }) => ({ filename, sha256 })),
        },
      };
    },
  });
  const admitted = await repo.chat.admitChatRun(deps.db, {
    agentId,
    message: '',
    subject: { kind: 'user', businessId: principal.businessId },
    ...(agent.publishedVersion === null ? {} : { agentVersion: agent.publishedVersion }),
    trigger: 'chat',
    conversationId,
    regenerate: true,
    regeneratePrompt: { messageId: last.id, text: policyDecision.payload.message },
    ...(policyDecision.approvalId === null
      ? {}
      : { consumePolicyApprovalId: policyDecision.approvalId }),
    ...(policyDecision.eventId === null ? {} : { policyEventId: policyDecision.eventId }),
  });
  const { run, regenerate } = admitted;
  if (regenerate === undefined) return fail('CONFLICT', REGENERATE_MISSING_MESSAGE);
  await enqueueRunOrRollback(
    deps,
    {
      runId: run.id,
      agentId,
      conversationId,
      prompt: regenerate.prompt,
      requestId: deps.requestId,
      replacesRunId: regenerate.replacesRunId,
      regenerateContent: { openuiAction: policyDecision.payload.openuiAction },
      ...(regenerate.forkFromMessageUuid === undefined
        ? {}
        : { forkFromMessageUuid: regenerate.forkFromMessageUuid }),
    },
    { cleanupMessage: 'regenerate enqueue failure cleanup failed' },
  );
  deps.log.info(
    { runId: run.id, replacesRunId: regenerate.replacesRunId },
    'regenerate run enqueued',
  );
  await audit(run.id, { agentId, regenerateOf: regenerate.replacesRunId });
  return { runId: run.id, conversationId };
}
