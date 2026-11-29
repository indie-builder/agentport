import { cp, rm } from 'node:fs/promises';
import { chatContract } from '@agentport/contract/chat';
import {
  copyConversationInputs,
  copyConversationOutputs,
  fail,
  notFound,
  readConversationAttachment,
  removeConversationInputs,
  removeConversationOutputs,
  sdkSessionDir,
  sessionSandboxDir,
  sha256Hex,
} from '@agentport/core';
import { newId, repo } from '@agentport/db';
import {
  isTextAttachment,
  messageAttachments,
  type Principal,
  REGENERATE_MISSING_MESSAGE,
} from '@agentport/shared';
import { implement } from '@orpc/server';
import {
  accessFilter,
  auditOk,
  authorize,
  authorizeObject,
  requireUser,
} from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { cursorOption, invalidCursor } from '../../http/pagination.js';
import { mapCursorPage, serializeDates } from '../../http/route-helpers.js';
import {
  listWorkspaceOutputs,
  OUTPUT_MISSING_MESSAGE,
  readWorkspaceOutput,
} from '../../lib/outputs.js';
import { cancelAgentRun } from '../runs/cancel-run.js';
import { enqueueRunOrRollback } from '../runs/enqueue.js';
import { authorizeRun, terminalRunEvent } from '../runs/stream.js';
import { enforceContentPolicy } from '../security/policy-gate.js';
import { chatOpenuiRouter, openUiActionContentSchema, openUiActionPolicyInputs } from './openui.js';
import {
  applyActionPolicyParts,
  auditRunRequested,
  CONVERSATION_MISSING,
  deleteConversationWithSandboxes,
  deleteCreatedConversation,
  loadEnabledAuthorizedAgent,
  loadReadableConversation,
  loadWritableConversation,
  outputSelectionProblem,
  runPolicyBase,
  type StartRunDependencies,
  startRun,
} from './use-cases.js';

const chatRepo = repo.chat;

async function regenerateLastRun(
  principal: Extract<Principal, { kind: 'user' }>,
  conversationId: string,
  deps: StartRunDependencies,
) {
  const conversation = await chatRepo.getConversation(deps.db, conversationId);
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
  const last = await chatRepo.getLastUserMessage(deps.db, conversationId);
  if (last === null || last.runId === null) return fail('CONFLICT', REGENERATE_MISSING_MESSAGE);
  const originalText = chatRepo.messageText(last.content) ?? '';
  const parsedParts = openUiActionContentSchema.safeParse(last.content);
  const originalParts = parsedParts.success ? parsedParts.data : undefined;
  const attachments = messageAttachments(last.content);
  const attachmentTexts = await Promise.all(
    attachments
      .filter(({ mimeType }) => isTextAttachment(mimeType))
      .map(async (attachment) =>
        (
          await readConversationAttachment({
            root: deps.config.WORKSPACES_DIR,
            slug: agent.slug,
            conversationId,
            attachment,
          })
        ).data.toString('utf8'),
      ),
  );
  const actionPolicy = originalParts ? openUiActionPolicyInputs(originalParts[1]) : undefined;
  const policyDecision = await enforceContentPolicy({
    ...runPolicyBase(deps, principal.businessId),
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
  const admitted = await chatRepo.admitChatRun(deps.db, {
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
  await auditRunRequested(deps, principal.businessId, run.id, {
    agentId,
    regenerateOf: regenerate.replacesRunId,
  });
  return { runId: run.id, conversationId };
}

const startRunDeps = (context: RequestContext): StartRunDependencies => ({
  db: context.db,
  client: context.client,
  config: context.config,
  log: context.log,
  requestId: context.requestId,
  authorize: (permissionId, resource, message) =>
    message === undefined
      ? authorize(context, permissionId, resource)
      : authorizeObject(context, permissionId, resource, message),
});

const toConversationSummary = (c: {
  id: string;
  agentId: string;
  title: string;
  createdAt: Date;
}) => serializeDates({ id: c.id, agentId: c.agentId, title: c.title, createdAt: c.createdAt });

async function copyBranchFiles(
  context: RequestContext,
  principalBusinessId: string,
  sourceConversationId: string,
  result: NonNullable<Awaited<ReturnType<typeof chatRepo.branchConversation>>>,
) {
  const agentSlug = await repo.agents.findAgentSlug(context.db, result.conversation.agentId);
  if (agentSlug === null) return;
  const root = context.config.WORKSPACES_DIR;
  const targetId = result.conversation.id;
  const targetDir = sdkSessionDir(root, agentSlug, targetId);
  const steps: Array<[boolean, string, string, () => Promise<void>]> = [
    [
      result.copied > 0,
      'sdk session copy failed',
      '该会话的 SDK 会话记录不可用，无法按历史点分支；请重新对话后再试',
      () =>
        cp(sdkSessionDir(root, agentSlug, sourceConversationId), targetDir, {
          recursive: true,
          force: true,
        }),
    ],
    [
      true,
      'conversation output copy failed',
      '该会话的历史成果不可用，无法按历史点分支；请稍后重试',
      () =>
        copyConversationOutputs({
          root,
          slug: agentSlug,
          sourceConversationId,
          targetConversationId: targetId,
          messageIds: result.messageIds,
        }),
    ],
    [
      true,
      'conversation input copy failed',
      '该会话的历史附件不可用，无法按历史点分支；请稍后重试',
      async () => {
        const attachmentIds = await chatRepo.attachmentIdsForMessages(
          context.db,
          Object.keys(result.messageIds),
        );
        if (attachmentIds.length > 0) {
          await copyConversationInputs({
            root,
            slug: agentSlug,
            sourceConversationId,
            targetConversationId: targetId,
            attachmentIds,
          });
        }
      },
    ],
  ];
  for (const [enabled, reason, errorMessage, fn] of steps) {
    if (!enabled) continue;
    try {
      await fn();
    } catch (err) {
      context.log.warn({ err, conversationId: targetId }, reason);
      const compensated = await deleteCreatedConversation(
        context,
        targetId,
        principalBusinessId,
      ).catch((e: unknown) => {
        context.log.warn(
          { err: e, conversationId: targetId },
          'branch rollback deletion failed; keeping runtime files',
        );
        return null;
      });
      if (compensated !== null) {
        await Promise.all([
          rm(targetDir, { recursive: true, force: true }).catch(() => undefined),
          removeConversationOutputs({ root, slug: agentSlug, conversationId: targetId }).catch(
            () => undefined,
          ),
          removeConversationInputs({ root, slug: agentSlug, conversationId: targetId }).catch(
            () => undefined,
          ),
        ]);
      }
      fail('CONFLICT', errorMessage);
    }
  }
}

const os = implement(chatContract).$context<RequestContext>();
const chatMainRouter = {
  startRun: os.startRun.handler(async ({ input, context }) => {
    const result = await startRun(requireUser(context), input.body, startRunDeps(context));
    return result === null
      ? { status: 204 as const, body: undefined }
      : { status: 202 as const, body: result };
  }),
  regenerate: os.regenerate.handler(async ({ input, context }) => ({
    status: 202 as const,
    body: await regenerateLastRun(
      requireUser(context),
      input.params.conversationId,
      startRunDeps(context),
    ),
  })),
  searchConversations: os.searchConversations.handler(async ({ input, context }) => {
    const { cursor, ...query } = input.query;
    const result = await chatRepo.searchConversations(context.db, {
      ...query,
      ...(cursor === undefined ? {} : { before: cursor }),
      access: accessFilter(context, 'conversations.read'),
    });
    if (result === null) invalidCursor();
    return { items: result.items.map(serializeDates), nextCursor: result.nextBefore };
  }),
  conversation: os.conversation.handler(async ({ input, context }) => {
    const conversation = await loadReadableConversation(context, input.params.id);
    const page = mapCursorPage(
      await chatRepo.listMessagePage(context.db, conversation.id, input.query),
      (m) => ({
        ...serializeDates({
          id: m.id,
          conversationId: m.conversationId,
          role: m.role,
          content: m.content,
          runId: m.runId,
          createdAt: m.createdAt,
          uiProgram: m.uiProgram,
          uiState: m.uiState,
        }),
        uiFormat: m.uiFormat as 'markdown' | 'openui',
      }),
    );
    const messages = page.items.reverse();
    const runIds = [...new Set(messages.flatMap((m) => (m.runId ? [m.runId] : [])))];
    const runMetrics = (await chatRepo.listRunMetrics(context.db, runIds)).map((run) => ({
      runId: run.id,
      status: run.status,
      turns: run.turns,
      durationMs: run.latencyMs,
      tokens:
        run.inputTokens === null && run.outputTokens === null
          ? null
          : (run.inputTokens ?? 0) + (run.outputTokens ?? 0),
      costUsd: run.costUsd === null ? null : Number(run.costUsd),
      error: run.error,
      endedAt: run.endedAt?.toISOString() ?? null,
    }));
    return {
      conversation: toConversationSummary(conversation),
      messages,
      runMetrics,
      nextCursor: page.nextCursor,
    };
  }),
  renameConversation: os.renameConversation.handler(async ({ input, context }) => {
    await loadWritableConversation(context, input.params.id);
    const conversation = await chatRepo.renameConversation(context.db, {
      id: input.params.id,
      title: input.body.title,
      access: accessFilter(context, 'conversations.update'),
    });
    if (!conversation) notFound('conversation');
    await auditOk(context, 'conversation.renamed', conversation.id, { fields: ['title'] });
    return toConversationSummary(conversation);
  }),
  cancelRun: os.cancelRun.handler(async ({ input, context }) => {
    const run = await authorizeRun(context, input.params.runId, 'runs.cancel');
    if (
      terminalRunEvent(run) === null &&
      (await cancelAgentRun(context, input.params.runId)) !== null
    ) {
      await auditOk(context, 'agent.run.cancelled', input.params.runId);
    }
    return { ok: true };
  }),
  branchConversation: os.branchConversation.handler(async ({ input, context }) => {
    await loadReadableConversation(context, input.params.id);
    const principal = requireUser(context);
    await authorize(context, 'conversations.create', { createdBy: principal.businessId });
    const result = await chatRepo.branchConversation(context.db, {
      id: newId('conversation'),
      conversationId: input.params.id,
      subject: { kind: 'user', businessId: principal.businessId },
      ...(input.body.fromMessageId === undefined
        ? {}
        : { fromMessageId: input.body.fromMessageId }),
    });
    if (!result) notFound('conversation', '会话或分支点不存在，可能已被删除；请刷新后重试');
    await copyBranchFiles(context, principal.businessId, input.params.id, result);
    await auditOk(context, 'conversation.branched', result.conversation.id, {
      source: input.params.id,
      fromMessageId: input.body.fromMessageId ?? null,
    });
    return serializeDates({
      id: result.conversation.id,
      agentId: result.conversation.agentId,
      title: result.conversation.title,
      createdAt: result.conversation.createdAt,
      parentId: result.conversation.parentId,
      branchOfMessageId: result.conversation.branchOfMessageId,
    });
  }),
  listConversations: os.listConversations.handler(async ({ input, context }) => {
    const { agentId, limit, cursor } = input.query;
    return mapCursorPage(
      await chatRepo.listConversations(context.db, {
        ...(agentId === undefined ? {} : { agentId }),
        ...cursorOption(cursor),
        limit,
        access: accessFilter(context, 'conversations.read'),
      }),
      (row) => ({
        ...serializeDates(row),
        lastMessage: row.lastMessage && serializeDates(row.lastMessage),
      }),
    );
  }),
  listOutputs: os.listOutputs.handler(async ({ input, context }) => {
    const conversation = await loadReadableConversation(context, input.params.id);
    const slug = await repo.agents.findAgentSlug(context.db, conversation.agentId);
    const { limit, cursor, runId } = input.query;
    if (slug === null) {
      if (cursor !== undefined) invalidCursor();
      return { items: [], nextCursor: null };
    }
    return listWorkspaceOutputs(context, {
      slug,
      conversationId: conversation.id,
      limit,
      ...(cursor === undefined ? {} : { before: cursor }),
      ...(runId === undefined ? {} : { runId }),
    });
  }),
  output: os.output.handler(async ({ input, context }) => {
    const conversation = await loadReadableConversation(context, input.params.id);
    const slug = await repo.agents.findAgentSlug(context.db, conversation.agentId);
    if (slug === null) return fail('NOT_FOUND', OUTPUT_MISSING_MESSAGE);
    try {
      const { file } = await readWorkspaceOutput(context, {
        slug,
        conversationId: conversation.id,
        runId: input.params.runId,
        path: input.query.path,
      });
      return { file };
    } catch (err) {
      const problem = outputSelectionProblem(err);
      if (problem !== null) return fail(problem.code, problem.message);
      throw err;
    }
  }),
};

export function createChatRouter(options?: { sessionCleanupTimeoutMs?: number | undefined }) {
  return {
    ...chatMainRouter,
    deleteConversation: os.deleteConversation.handler(async ({ input, context }) => {
      await loadReadableConversation(context, input.params.id);
      const deleted = await deleteConversationWithSandboxes({
        client: context.client,
        redisUrl: context.config.REDIS_URL,
        deletion: { id: input.params.id, access: accessFilter(context, 'conversations.delete') },
        ...(options?.sessionCleanupTimeoutMs === undefined
          ? {}
          : { sessionCleanupTimeoutMs: options.sessionCleanupTimeoutMs }),
      });
      if (deleted === null) notFound('conversation');
      const root = context.config.WORKSPACES_DIR;
      const slug = deleted.agentSlug;
      const cleanup = (label: string, task: Promise<unknown>) =>
        task.catch((err: unknown) => context.log.warn({ err, conversationId: deleted.id }, label));
      await Promise.all([
        cleanup(
          'sdk session cleanup failed',
          rm(sdkSessionDir(root, slug, deleted.id), { recursive: true, force: true }),
        ),
        cleanup(
          'session sandbox cleanup failed',
          rm(sessionSandboxDir(root, slug, deleted.id), { recursive: true, force: true }),
        ),
        cleanup(
          'output cleanup failed',
          removeConversationOutputs({ root, slug, conversationId: deleted.id }),
        ),
        cleanup(
          'input cleanup failed',
          removeConversationInputs({ root, slug, conversationId: deleted.id }),
        ),
      ]);
      await auditOk(context, 'conversation.deleted', input.params.id, { fields: [] });
      return undefined;
    }),
    ...chatOpenuiRouter,
  };
}
