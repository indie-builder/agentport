import { rm } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import {
  AGENT_SELECTION_MISSING_MESSAGE,
  AppError,
  canonicalJson,
  conversationInputsDir,
  decodeAttachmentInput,
  displayAttachmentFilename,
  fail,
  notFound,
  sha256Hex,
  writeConversationAttachments,
} from '@agentport/core';
import { logEvent } from '@agentport/core/logger';
import { type Database, newId, repo } from '@agentport/db';
import {
  type AccessResource,
  attachmentByteLimit,
  attachmentExtension,
  CHAT_AGENT_DISABLED_MESSAGE,
  type ChatRequest,
  CONVERSATION_NOT_IN_AGENT_MESSAGE,
  type ErrorCode,
  errorText,
  isTextAttachment,
  type MessageAttachment,
  type OutputRef,
  type PermissionId,
  type Principal,
  RUNS_QUEUE,
  SESSION_CLEANUP_REQUEST_CHANNEL,
  SESSION_CLEANUP_TIMEOUT_MS,
  type SessionCleanupAck,
  type SessionCleanupTarget,
  sessionCleanupAckChannel,
  sessionCleanupAckSchema,
} from '@agentport/shared';
import { RedisClient, type SQL } from 'bun';
import type { Logger } from 'pino';
import type { Config } from '../../config.js';
import type { AppContext, RequestContext } from '../../http/context.js';
import { isAppError } from '../../http/errors.js';
import { loadAuthorizedResource } from '../../http/route-helpers.js';
import { readWorkspaceOutput } from '../../lib/outputs.js';
import { requireRunQueueCapacity } from '../runs/capacity.js';
import { enqueueRunJob, failRunEnqueue } from '../runs/enqueue.js';
import { enforceContentPolicy, failContentApprovalRequired } from '../security/policy-gate.js';
import {
  checkOpenUiActionSource,
  OPENUI_ACTION_MAX_BYTES,
  openUiActionContent,
  openUiActionPolicyInputs,
  sourcePairingProblem,
} from './openui.js';

export type StartRunDependencies = {
  db: Database;
  client: SQL;
  config: Config;
  log: Logger;
  requestId: string;
  authorize: (
    permissionId: PermissionId,
    resource: AccessResource,
    notFoundMessage?: string,
  ) => Promise<void>;
};

export const CONVERSATION_MISSING = '会话不存在，可能已被删除；请从会话列表重新打开';
export const ATTACHMENT_MISSING_MESSAGE = '附件不存在，可能已被清理';

const chatRepo = repo.chat;
type OpenUiParts = ReturnType<typeof openUiActionContent>;
type UserPrincipal = Extract<Principal, { kind: 'user' }>;

function loadConversationFor(context: RequestContext, id: string, permissionId: PermissionId) {
  return loadAuthorizedResource({
    context,
    load: () => chatRepo.getConversation(context.db, id),
    permissionId,
    resource: 'conversation',
    message: CONVERSATION_MISSING,
    object: (c) => ({ objectId: c.id, createdBy: c.createdBy, privateContent: true }),
  });
}

export const loadReadableConversation = (context: RequestContext, id: string) =>
  loadConversationFor(context, id, 'conversations.read');
export const loadWritableConversation = (context: RequestContext, id: string) =>
  loadConversationFor(context, id, 'conversations.update');

export function outputSelectionProblem(err: unknown): { code: ErrorCode; message: string } | null {
  if (!isAppError(err)) return null;
  if (err.code === 'NOT_FOUND')
    return { code: 'INVALID_INPUT', message: '所选成果不存在或不属于该会话；请刷新成果列表后重试' };
  if (err.code === 'INVALID_INPUT')
    return { code: 'INVALID_INPUT', message: '所选成果路径不合法；请刷新成果列表后重试' };
  return null;
}

async function checkOutputSelection(
  context: Pick<AppContext, 'db' | 'config'>,
  input: { conversationId: string | undefined; output: OutputRef },
): Promise<{ code: ErrorCode; message: string; resource?: string } | null> {
  if (input.conversationId === undefined)
    return { code: 'INVALID_INPUT', message: '选择已发布成果前，需要先在对应会话里继续' };
  const conversation = await chatRepo.getConversation(context.db, input.conversationId);
  const slug = conversation
    ? await repo.agents.findAgentSlug(context.db, conversation.agentId)
    : null;
  if (!conversation || slug === null)
    return { code: 'NOT_FOUND', message: CONVERSATION_MISSING, resource: 'conversation' };
  try {
    await readWorkspaceOutput(context, {
      slug,
      conversationId: conversation.id,
      runId: input.output.runId,
      path: input.output.path,
    });
    return null;
  } catch (err) {
    const problem = outputSelectionProblem(err);
    if (problem !== null) return problem;
    throw err;
  }
}

async function closeSessionSandboxes(input: {
  targets: readonly SessionCleanupTarget[];
  redisUrl: string;
  timeoutMs?: number;
}) {
  const byConv = new Map<string, Set<string>>();
  for (const t of input.targets) {
    const ids = byConv.get(t.conversationId) ?? new Set<string>();
    for (const id of t.sandboxIds) ids.add(id);
    byConv.set(t.conversationId, ids);
  }
  const targets = [...byConv].map(([conversationId, ids]) => ({
    conversationId,
    sandboxIds: [...ids].sort(),
  }));
  if (targets.length === 0) return;
  const timeoutMs = input.timeoutMs ?? SESSION_CLEANUP_TIMEOUT_MS;
  const requestId = crypto.randomUUID();
  const channel = sessionCleanupAckChannel(requestId);
  const [subscriber, publisher] = [
    new RedisClient(input.redisUrl, { autoReconnect: false, connectionTimeout: 2_000 }),
    new RedisClient(input.redisUrl, { autoReconnect: false, connectionTimeout: 2_000 }),
  ];
  const unavailable = (message: string, cause?: unknown) =>
    new AppError('SERVICE_UNAVAILABLE', message, { cause, retryable: true });
  let timer: NodeJS.Timeout | undefined;
  const exchange = (async () => {
    const { promise, resolve } = Promise.withResolvers<SessionCleanupAck>();
    await subscriber.subscribe(channel, (payload, received) => {
      if (received !== channel) return;
      try {
        const parsed = sessionCleanupAckSchema.safeParse(JSON.parse(payload));
        if (parsed.success && parsed.data.requestId === requestId) resolve(parsed.data);
      } catch {}
    });
    await publisher.publish(
      SESSION_CLEANUP_REQUEST_CHANNEL,
      JSON.stringify({ requestId, deadline: Date.now() + timeoutMs, targets }),
    );
    const ack = await promise;
    if (!ack.ok) throw unavailable(`会话容器关闭失败：${ack.error}`);
  })();
  exchange.catch(() => undefined);
  try {
    await Promise.race([
      exchange,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(unavailable('等待会话容器关闭确认超时，删除未执行')),
          timeoutMs,
        );
        timer.unref();
      }),
    ]);
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw unavailable(`无法完成会话容器关闭确认：${errorText(err)}`, err);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    subscriber.close();
    publisher.close();
  }
}

export function deleteConversationWithSandboxes(input: {
  client: SQL;
  redisUrl: string;
  deletion: repo.chat.ConversationDeletionInput;
  sessionCleanupTimeoutMs?: number | undefined;
}): Promise<repo.chat.ConversationDeletionSnapshot | null> {
  return repo.locks.withAdvisoryLock(
    input.client,
    repo.locks.AGENT_BINDINGS_LOCK_KEY,
    async (lockedDb) => {
      const snapshot = await chatRepo.prepareConversationDeletion(lockedDb, input.deletion);
      if (snapshot === null) return null;
      await closeSessionSandboxes({
        redisUrl: input.redisUrl,
        targets: snapshot.targets,
        ...(input.sessionCleanupTimeoutMs === undefined
          ? {}
          : { timeoutMs: input.sessionCleanupTimeoutMs }),
      });
      return (await chatRepo.deleteConversation(lockedDb, {
        ...input.deletion,
        expected: snapshot,
      }))
        ? snapshot
        : null;
    },
    40_000,
  );
}

export function deleteCreatedConversation(
  context: { client: SQL; config: Config },
  conversationId: string,
  businessId: string,
) {
  return deleteConversationWithSandboxes({
    client: context.client,
    redisUrl: context.config.REDIS_URL,
    deletion: { id: conversationId, access: { businessId, scopes: ['own_data'] } },
  });
}

async function removeWrittenAttachments(input: {
  root: string;
  slug: string;
  conversationId: string;
  attachments: MessageAttachment[];
}) {
  const dir = resolve(conversationInputsDir(input));
  await Promise.all(
    input.attachments.map((a) => {
      const file = resolve(dir, `${a.id}${attachmentExtension(a.mimeType)}`);
      return file.startsWith(`${dir}${sep}`) ? rm(file, { force: true }) : Promise.resolve();
    }),
  );
}

async function prepareConversationAttachments(
  deps: StartRunDependencies,
  businessId: string,
  input: {
    agentId: string;
    conversationId: string | undefined;
    messageText: string;
    attachments: NonNullable<ChatRequest['attachments']>;
    finalAttachments: ReturnType<typeof decodeAttachmentInput>[];
  },
) {
  let createdConversationId: string | undefined;
  let conversationId = input.conversationId;
  if (conversationId === undefined) {
    createdConversationId = newId('conversation');
    const filename = displayAttachmentFilename(input.attachments[0]?.filename ?? '');
    const title =
      input.messageText.trim().length > 0
        ? input.messageText.slice(0, 80)
        : filename.length > 0
          ? filename.slice(0, 80)
          : '附件';
    await chatRepo.createConversation(deps.db, {
      id: createdConversationId,
      agentId: input.agentId,
      title,
      subject: { kind: 'user', businessId },
    });
    conversationId = createdConversationId;
  } else {
    const conversation = await chatRepo.getConversation(deps.db, conversationId);
    if (!conversation || conversation.agentId !== input.agentId)
      notFound('conversation', CONVERSATION_NOT_IN_AGENT_MESSAGE);
  }
  const cleanup = () =>
    createdConversationId === undefined
      ? Promise.resolve()
      : deleteCreatedConversation(deps, createdConversationId, businessId).catch(() => undefined);
  const agentSlug = await repo.agents.findAgentSlug(deps.db, input.agentId);
  if (agentSlug === null) {
    await cleanup();
    notFound('agent');
  }
  try {
    const writtenAttachments = await writeConversationAttachments({
      root: deps.config.WORKSPACES_DIR,
      slug: agentSlug,
      conversationId,
      attachments: input.finalAttachments,
    });
    return { createdConversationId, conversationId, agentSlug, writtenAttachments };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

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

export const runPolicyBase = (
  deps: StartRunDependencies,
  actor: string,
): {
  db: Database;
  log: Logger;
  requestId: string;
  actor: string;
  anthropicBaseUrl: string | undefined;
  sourceKind: 'run_prompt';
} => ({
  db: deps.db,
  log: deps.log,
  requestId: deps.requestId,
  actor,
  anthropicBaseUrl: deps.config.ANTHROPIC_BASE_URL,
  sourceKind: 'run_prompt',
});

export const auditRunRequested = (
  deps: StartRunDependencies,
  actor: string,
  target: string,
  input: Record<string, unknown>,
) =>
  repo.audit.writeAudit(deps.db, deps.log, {
    actor,
    action: 'agent.run.requested',
    target,
    input,
    status: 'ok',
    requestId: deps.requestId,
  });

async function replayExternalRun(
  deps: StartRunDependencies,
  businessId: string,
  run: repo.chat.AgentRun,
  request: repo.chat.ExternalRequest,
) {
  const replayed = (c: repo.chat.AgentRun) => ({
    runId: c.id,
    conversationId: c.conversationId,
    replayed: true as const,
  });
  const enqueueTarget = async (target: repo.chat.AgentRun, prompt: string) => {
    await enqueueRunJob(deps, {
      runId: target.id,
      agentId: target.agentId,
      conversationId: target.conversationId,
      prompt,
    });
    return replayed(target);
  };
  if (run.status === 'queued') {
    const prompt = await chatRepo.getRunUserMessageText(deps.db, run.id);
    if (prompt === null) failRunEnqueue();
    return enqueueTarget(run, prompt);
  }
  if (!repo.runPredicates.isNeverStartedFailure(run)) return replayed(run);
  const storedText = await chatRepo.getRunUserMessageText(deps.db, run.id);
  if (storedText === null) failRunEnqueue();
  const policyDecision = await enforceContentPolicy({
    ...runPolicyBase(deps, run.initiatedBy ?? businessId),
    texts: [storedText],
    payload: ([text]) => ({
      data: text,
      binding: { runId: run.id, idempotencyKey: request.idempotencyKey, text },
    }),
    agentId: run.agentId,
    origin: 'external',
    sourceId: `external:${request.sourceKind}:${request.sourceId}:${request.idempotencyKey}`,
    runId: run.id,
  });
  if (policyDecision.approvalId !== null) {
    const approval = await repo.security.getPolicyApproval(deps.db, policyDecision.approvalId);
    if (approval?.status !== 'approved')
      failContentApprovalRequired(policyDecision.approvalId, '审批后重试同一请求');
  }
  const prompt = policyDecision.payload;
  if (
    await chatRepo.requeueInfraFailedRun(
      deps.db,
      run.id,
      prompt,
      policyDecision.approvalId ?? undefined,
    )
  )
    return enqueueTarget(run, prompt);
  const latest = await chatRepo.getRun(deps.db, run.id);
  if (latest === null) failRunEnqueue();
  if (latest.status === 'queued') return enqueueTarget(latest, prompt);
  if (repo.runPredicates.isNeverStartedFailure(latest)) failRunEnqueue();
  return replayed(latest);
}

export async function startRun(
  principal: UserPrincipal,
  body: ChatRequest,
  deps: StartRunDependencies,
  options?: {
    trigger?: 'chat' | 'event';
    auditInput?: Record<string, unknown>;
    externalRequest?: repo.chat.ExternalRequest;
  },
) {
  const { openuiAction, attachments, message, output } = body;
  if (attachments !== undefined && openuiAction !== undefined)
    return fail('INVALID_INPUT', '附件与生成式 UI 动作不能同时发送，请只保留一种');
  const pairing = openuiAction === undefined ? null : sourcePairingProblem(openuiAction);
  if (pairing !== null) return fail('INVALID_INPUT', pairing);
  if (openuiAction?.type === 'open_url') return null;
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
    if (problem !== null)
      return fail(
        problem.code,
        problem.message,
        problem.resource ? { resource: problem.resource } : {},
      );
  }
  const agentId = body.agentId ?? (await repo.agents.getDefaultAgent(deps.db))?.id;
  if (agentId === undefined) return fail('SERVICE_UNAVAILABLE', '通用助手尚未初始化，请稍后重试');
  const acquireAgent = await loadEnabledAuthorizedAgent(deps, agentId, CHAT_AGENT_DISABLED_MESSAGE);
  if (body.conversationId === undefined) {
    await deps.authorize('conversations.create', { createdBy: principal.businessId });
    if (options?.trigger === 'event')
      await deps.authorize(
        'conversations.update',
        { createdBy: principal.businessId },
        CONVERSATION_MISSING,
      );
  } else {
    const conversation = await chatRepo.getConversation(deps.db, body.conversationId);
    if (!conversation || conversation.agentId !== agentId)
      notFound('conversation', CONVERSATION_NOT_IN_AGENT_MESSAGE);
    await deps.authorize(
      'conversations.update',
      { objectId: conversation.id, createdBy: conversation.createdBy, privateContent: true },
      CONVERSATION_MISSING,
    );
  }
  const externalRequest = options?.externalRequest;
  if (externalRequest !== undefined) {
    const existing = await chatRepo.findExternalRequestRun(deps.db, externalRequest);
    if (existing !== null)
      return replayExternalRun(deps, principal.businessId, existing, externalRequest);
  }
  const agent = await acquireAgent();
  const uploads = (attachments ?? []).map(decodeAttachmentInput).map((attachment) => ({
    attachment,
    text: isTextAttachment(attachment.mimeType) ? attachment.data.toString('utf8') : '',
  }));
  const actionPolicy = originalParts ? openUiActionPolicyInputs(originalParts[1]) : undefined;
  const actionValueCount = actionPolicy?.values.length ?? 0;
  const policyDecision = await enforceContentPolicy({
    ...runPolicyBase(deps, principal.businessId),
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
        if (data.length > attachmentByteLimit(attachment.mimeType))
          fail('PAYLOAD_TOO_LARGE', '脱敏后的附件超过文件大小上限，请缩小附件后重试');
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
      }).catch((cleanupErr: unknown) =>
        deps.log.warn({ err: cleanupErr }, 'attachment cleanup after admission failure failed'),
      );
      if (prepared.createdConversationId !== undefined)
        await deleteCreatedConversation(
          deps,
          prepared.createdConversationId,
          principal.businessId,
        ).catch(() => undefined);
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
  await auditRunRequested(
    deps,
    principal.businessId,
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
