import {
  AGENT_SELECTION_MISSING_MESSAGE,
  canonicalJson,
  decodeAttachmentInput,
  fail,
  notFound,
  sha256Hex,
} from '@agentport/core';
import { logEvent } from '@agentport/core/logger';
import { repo } from '@agentport/db';
import {
  attachmentByteLimit,
  CHAT_AGENT_DISABLED_MESSAGE,
  type ChatRequest,
  CONVERSATION_NOT_IN_AGENT_MESSAGE,
  isTextAttachment,
  type Principal,
  RUNS_QUEUE,
} from '@agentport/shared';
import { requireRunQueueCapacity } from '../runs/capacity.js';
import { enqueueRunJob } from '../runs/enqueue.js';
import { enforceContentPolicy } from '../security/policy-gate.js';
import { CONVERSATION_MISSING, type StartRunDependencies } from './access.js';
import { prepareConversationAttachments, removeWrittenAttachments } from './attachments.js';
import {
  deleteConversationWithSandboxes,
  deleteCreatedConversation,
} from './conversation-deletion.js';
import { replayExternalRun } from './external-replay.js';
import {
  checkOpenUiActionSource,
  OPENUI_ACTION_MAX_BYTES,
  openUiActionContent,
  openUiActionPolicyInputs,
  sourcePairingProblem,
} from './openui-actions.js';
import { checkOutputSelection } from './outputs.js';

export { deleteConversationWithSandboxes, deleteCreatedConversation, type StartRunDependencies };

type OpenUiParts = ReturnType<typeof openUiActionContent>;

const chatRepo = repo.chat;

export async function loadEnabledAuthorizedAgent(
  deps: StartRunDependencies,
  agentId: string,
  disabledMessage: string,
) {
  if (!(await chatRepo.agentExists(deps.db, agentId))) notFound('agent');
  if (!(await chatRepo.agentEnabled(deps.db, agentId))) fail('AGENT_DISABLED', disabledMessage);
  await deps.authorize('agents.use', { agentId }, AGENT_SELECTION_MISSING_MESSAGE);
  return async () => {
    await requireRunQueueCapacity();
    return (await repo.agents.getAgent(deps.db, agentId)) ?? notFound('agent');
  };
}

export function applyActionPolicyParts(
  originalParts: OpenUiParts | undefined,
  text: string | undefined,
  actionPolicy: ReturnType<typeof openUiActionPolicyInputs> | undefined,
  redactedValues: readonly string[],
): OpenUiParts | undefined {
  if (originalParts === undefined) return undefined;
  return [
    { ...originalParts[0], text: text ?? originalParts[0].text },
    actionPolicy ? actionPolicy.apply(redactedValues) : originalParts[1],
  ];
}

export function runAuditAndPolicyBase(
  deps: StartRunDependencies,
  actor: string,
): {
  policyDeps: {
    db: StartRunDependencies['db'];
    log: StartRunDependencies['log'];
    requestId: string;
    actor: string;
    anthropicBaseUrl: string | undefined;
    sourceKind: 'run_prompt';
  };
  audit: (runId: string, input: Record<string, unknown>) => Promise<void>;
} {
  return {
    policyDeps: {
      db: deps.db,
      log: deps.log,
      requestId: deps.requestId,
      actor,
      anthropicBaseUrl: deps.config.ANTHROPIC_BASE_URL,
      sourceKind: 'run_prompt' as const,
    },
    audit: async (runId: string, input: Record<string, unknown>): Promise<void> => {
      await repo.audit.writeAudit(deps.db, deps.log, {
        actor,
        action: 'agent.run.requested',
        target: runId,
        input,
        status: 'ok',
        requestId: deps.requestId,
      });
    },
  };
}

async function validateStartRunInput(
  deps: StartRunDependencies,
  body: ChatRequest,
): Promise<{ openUrl: true } | { openUrl: false; originalParts: OpenUiParts | undefined }> {
  const { openuiAction, attachments, output } = body;
  if (attachments !== undefined && openuiAction !== undefined) {
    return fail('INVALID_INPUT', '附件与生成式 UI 动作不能同时发送，请只保留一种');
  }
  const pairing = openuiAction === undefined ? null : sourcePairingProblem(openuiAction);
  if (pairing !== null) return fail('INVALID_INPUT', pairing);
  if (openuiAction?.type === 'open_url') return { openUrl: true };
  const originalParts = openuiAction === undefined ? undefined : openUiActionContent(openuiAction);
  if (originalParts && Buffer.byteLength(JSON.stringify(originalParts)) > OPENUI_ACTION_MAX_BYTES) {
    return fail('PAYLOAD_TOO_LARGE', '生成式 UI 动作数据超过 64KB 上限，未发送');
  }
  const sourceProblem =
    openuiAction === undefined
      ? null
      : await checkOpenUiActionSource(deps.db, body.conversationId, openuiAction);
  if (sourceProblem !== null) return fail('INVALID_INPUT', sourceProblem);
  if (output !== undefined) {
    const problem = await checkOutputSelection(deps, {
      conversationId: body.conversationId,
      output,
    });
    if (problem !== null) {
      return fail(
        problem.code,
        problem.message,
        problem.resource === undefined ? {} : { resource: problem.resource },
      );
    }
  }
  return { openUrl: false, originalParts };
}

export async function startRun(
  principal: Extract<Principal, { kind: 'user' }>,
  body: ChatRequest,
  deps: StartRunDependencies,
  options?: {
    trigger?: 'chat' | 'event';
    auditInput?: Record<string, unknown>;
    externalRequest?: repo.chat.ExternalRequest;
  },
) {
  const validated = await validateStartRunInput(deps, body);
  if (validated.openUrl) return null;
  const { originalParts } = validated;
  const { openuiAction, attachments, message, output } = body;
  const agentId = body.agentId ?? (await repo.agents.getDefaultAgent(deps.db))?.id;
  if (agentId === undefined) return fail('SERVICE_UNAVAILABLE', '通用助手尚未初始化，请稍后重试');
  const acquireAgent = await loadEnabledAuthorizedAgent(deps, agentId, CHAT_AGENT_DISABLED_MESSAGE);
  if (body.conversationId === undefined) {
    await deps.authorize('conversations.create', { createdBy: principal.businessId });
    if (options?.trigger === 'event') {
      await deps.authorize(
        'conversations.update',
        { createdBy: principal.businessId },
        CONVERSATION_MISSING,
      );
    }
  } else {
    const conversation = await chatRepo.getConversation(deps.db, body.conversationId);
    if (!conversation || conversation.agentId !== agentId) {
      notFound('conversation', CONVERSATION_NOT_IN_AGENT_MESSAGE);
    }
    await deps.authorize(
      'conversations.update',
      { objectId: conversation.id, createdBy: conversation.createdBy, privateContent: true },
      CONVERSATION_MISSING,
    );
  }
  const externalRequest = options?.externalRequest;
  if (externalRequest !== undefined) {
    const existing = await chatRepo.findExternalRequestRun(deps.db, externalRequest);
    if (existing !== null) {
      return replayExternalRun(deps, principal.businessId, existing, externalRequest);
    }
  }
  const agent = await acquireAgent();
  const { policyDeps, audit } = runAuditAndPolicyBase(deps, principal.businessId);
  const uploads = (attachments ?? []).map(decodeAttachmentInput).map((attachment) => ({
    attachment,
    text: isTextAttachment(attachment.mimeType) ? attachment.data.toString('utf8') : '',
  }));
  const actionPolicy = originalParts ? openUiActionPolicyInputs(originalParts[1]) : undefined;
  const actionValueCount = actionPolicy?.values.length ?? 0;
  const policyDecision = await enforceContentPolicy({
    ...policyDeps,
    agentId,
    ...(body.conversationId === undefined ? {} : { conversationId: body.conversationId }),
    origin: externalRequest !== undefined || options?.trigger === 'event' ? 'external' : 'chat',
    sourceId: body.conversationId ?? deps.requestId,
    texts: [
      message ?? '',
      openuiAction?.message ?? '',
      ...(actionPolicy?.values ?? []),
      ...uploads.map(({ text }) => text),
    ],
    extraTexts: [
      ...uploads.map(({ attachment }) => attachment.filename),
      ...(actionPolicy ? new Set(actionPolicy.keys) : []),
    ],
    payload: ([text, actionText, ...rest]) => {
      const parts = applyActionPolicyParts(
        originalParts,
        actionText,
        actionPolicy,
        rest.slice(0, actionValueCount),
      );
      const attachmentTexts = rest.slice(actionValueCount);
      const finalAttachments = uploads.map(({ attachment, text: original }, index) => {
        const redacted = attachmentTexts[index];
        if (redacted === undefined || redacted === original) return attachment;
        const data = Buffer.from(redacted, 'utf8');
        if (data.length > attachmentByteLimit(attachment.mimeType)) {
          fail('PAYLOAD_TOO_LARGE', '脱敏后的附件超过文件大小上限，请缩小附件后重试');
        }
        return { ...attachment, data, size: data.length, sha256: sha256Hex(data) };
      });
      return {
        data: { message: text, openuiAction: parts, attachments: finalAttachments },
        binding: {
          conversationId: body.conversationId ?? null,
          message: text,
          submittedMessageHash: sha256Hex(message ?? ''),
          openuiAction: parts,
          submittedActionHash: sha256Hex(canonicalJson(openuiAction ?? null)),
          output,
          attachments: finalAttachments.map(({ filename, sha256 }, index) => ({
            filename,
            sha256,
            submittedSha256: uploads[index]?.attachment.sha256,
          })),
        },
      };
    },
  });
  const {
    message: messageText,
    openuiAction: actionParts,
    attachments: finalAttachments,
  } = policyDecision.payload;
  const prepared = attachments
    ? await prepareConversationAttachments(deps, principal.businessId, {
        agentId,
        conversationId: body.conversationId,
        messageText,
        attachments,
        finalAttachments,
      })
    : undefined;
  const requestedConversationId = prepared?.conversationId ?? body.conversationId;
  const writtenAttachments = prepared?.writtenAttachments;
  const userContent = actionParts
    ? output === undefined
      ? actionParts
      : [{ ...actionParts[0], output }, actionParts[1]]
    : {
        type: 'text',
        text: messageText,
        ...(writtenAttachments ? { attachments: writtenAttachments } : {}),
        ...(output === undefined ? {} : { output }),
      };
  let admitted: Awaited<ReturnType<typeof chatRepo.admitChatRun>>;
  try {
    admitted = await chatRepo.admitChatRun(deps.db, {
      agentId,
      message: messageText,
      subject: { kind: 'user', businessId: principal.businessId },
      ...(agent.publishedVersion === null ? {} : { agentVersion: agent.publishedVersion }),
      trigger: options?.trigger ?? 'chat',
      ...(requestedConversationId === undefined ? {} : { conversationId: requestedConversationId }),
      userContent,
      ...(policyDecision.eventId === null ? {} : { policyEventId: policyDecision.eventId }),
      ...(policyDecision.approvalId === null
        ? {}
        : { consumePolicyApprovalId: policyDecision.approvalId }),
      ...(externalRequest === undefined ? {} : { externalRequest }),
    });
  } catch (err) {
    if (prepared) {
      await removeWrittenAttachments({
        root: deps.config.WORKSPACES_DIR,
        slug: prepared.agentSlug,
        conversationId: prepared.conversationId,
        attachments: prepared.writtenAttachments,
      }).catch((cleanupErr: unknown) => {
        deps.log.warn({ err: cleanupErr }, 'attachment cleanup after admission failure failed');
      });
      if (prepared.createdConversationId !== undefined) {
        await deleteCreatedConversation(
          deps,
          prepared.createdConversationId,
          principal.businessId,
        ).catch(() => undefined);
      }
    }
    throw err;
  }
  const { run, conversationId } = admitted;
  if (admitted.replayed === true) {
    return externalRequest === undefined
      ? { runId: run.id, conversationId, replayed: true as const }
      : replayExternalRun(deps, principal.businessId, run, externalRequest);
  }
  await enqueueRunJob(deps, { runId: run.id, agentId, conversationId, prompt: messageText });
  logEvent(deps.log, 'run enqueued', { runId: run.id, queue: RUNS_QUEUE });
  await audit(
    run.id,
    options?.auditInput ?? {
      agentId,
      prompt: messageText,
      ...(writtenAttachments
        ? {
            attachmentCount: writtenAttachments.length,
            attachmentNames: writtenAttachments.map(({ filename }) => filename),
          }
        : {}),
      ...(openuiAction
        ? {
            openuiAction: openuiAction.type,
            ...(openuiAction.messageId === undefined
              ? {}
              : { openuiMessageId: openuiAction.messageId }),
            ...(openuiAction.blockKey === undefined
              ? {}
              : { openuiBlockKey: openuiAction.blockKey }),
          }
        : {}),
    },
  );
  return {
    runId: run.id,
    conversationId,
    ...(writtenAttachments && writtenAttachments.length > 0
      ? { attachments: writtenAttachments }
      : {}),
  };
}
