import { cp, rm } from 'node:fs/promises';
import { chatContract } from '@agentport/contract/chat';
import {
  copyConversationInputs,
  copyConversationOutputs,
  fail,
  notFound,
  removeConversationInputs,
  removeConversationOutputs,
  sdkSessionDir,
  sessionSandboxDir,
} from '@agentport/core';
import { newId, repo } from '@agentport/db';
import { implement } from '@orpc/server';
import { accessFilter, authorize, authorizeObject, requireUser } from '../../http/access.js';
import { actorOf, type RequestContext } from '../../http/context.js';
import { cursorOption, invalidCursor } from '../../http/pagination.js';
import { mapCursorPage, serializeDates } from '../../http/route-helpers.js';
import { authorizeRun } from '../runs/access.js';
import { cancelAgentRun } from '../runs/cancel-run.js';
import { terminalRunEvent } from '../runs/events.js';
import { loadReadableConversation, loadWritableConversation } from './access.js';
import { chatStateRouter } from './openui-state.js';
import { chatToolsRouter } from './openui-tools.js';
import { chatOutputsRouter } from './outputs.js';
import { regenerateLastRun } from './regenerate.js';
import {
  deleteConversationWithSandboxes,
  deleteCreatedConversation,
  type StartRunDependencies,
  startRun,
} from './use-cases.js';

const chatRepo = repo.chat;

function startRunDeps(context: RequestContext): StartRunDependencies {
  return {
    db: context.db,
    client: context.client,
    config: context.config,
    log: context.log,
    requestId: context.requestId,
    authorize: (permissionId, resource, message) =>
      message === undefined
        ? authorize(context, permissionId, resource)
        : authorizeObject(context, permissionId, resource, message),
  };
}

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
  const rollback = async (reason: string, err: unknown): Promise<void> => {
    context.log.warn({ err, conversationId: targetId }, reason);
    const compensated = await deleteCreatedConversation(
      context,
      targetId,
      principalBusinessId,
    ).catch((compensationErr: unknown) => {
      context.log.warn(
        { err: compensationErr, conversationId: targetId },
        'branch rollback deletion failed; keeping runtime files',
      );
      return null;
    });
    if (compensated === null) return;
    await Promise.all([
      rm(targetDir, { recursive: true, force: true }).catch(() => undefined),
      removeConversationOutputs({ root, slug: agentSlug, conversationId: targetId }).catch(
        () => undefined,
      ),
      removeConversationInputs({ root, slug: agentSlug, conversationId: targetId }).catch(
        () => undefined,
      ),
    ]);
  };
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
      await rollback(reason, err);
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
    await repo.audit.writeAudit(context.db, context.log, {
      actor: actorOf(context),
      action: 'conversation.renamed',
      target: conversation.id,
      input: { fields: ['title'] },
      status: 'ok',
      requestId: context.requestId,
    });
    return toConversationSummary(conversation);
  }),
  cancelRun: os.cancelRun.handler(async ({ input, context }) => {
    const { runId } = input.params;
    const run = await authorizeRun(context, runId, 'runs.cancel');
    if (terminalRunEvent(run) === null && (await cancelAgentRun(context, runId)) !== null) {
      await repo.audit.writeAudit(context.db, context.log, {
        actor: actorOf(context),
        action: 'agent.run.cancelled',
        target: runId,
        status: 'ok',
        requestId: context.requestId,
      });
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
    await repo.audit.writeAudit(context.db, context.log, {
      actor: actorOf(context),
      action: 'conversation.branched',
      target: result.conversation.id,
      input: { source: input.params.id, fromMessageId: input.body.fromMessageId ?? null },
      status: 'ok',
      requestId: context.requestId,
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
      await repo.audit.writeAudit(context.db, context.log, {
        actor: actorOf(context),
        action: 'conversation.deleted',
        target: input.params.id,
        input: { fields: [] },
        status: 'ok',
        requestId: context.requestId,
      });
      return undefined;
    }),
    ...chatStateRouter,
    ...chatToolsRouter,
    ...chatOutputsRouter,
  };
}
