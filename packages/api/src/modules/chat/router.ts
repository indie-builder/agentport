import { cp, rm } from 'node:fs/promises';

import { chatContract } from '@agentport/contract/chat';
import * as C from '@agentport/core';
import { fail, notFound } from '@agentport/core';
import { newId, repo } from '@agentport/db';

import { accessFilter, authorize, requireUser } from '../../http/access.js';
import { domainAudit } from '../../http/audit.js';
import type { RequestContext as Ctx } from '../../http/context.js';
import { withIdempotency } from '../../http/idempotency.js';
import { requireFound, routerFor } from '../../http/orpc.js';
import { cursorOption, invalidCursor, requireCursorPage } from '../../http/pagination.js';
import * as O from '../../lib/outputs.js';
import { publishUserEvent } from '../../queue/producer.js';
import { appendRunInstruction, authorizeRun } from '../runs/access.js';
import { cancelAgentRun } from '../runs/enqueue.js';
import { terminalRunEvent } from '../runs/stream.js';
import * as A from './access.js';
import { exportConversation, getFollowUpSuggestions, saveChatToKnowledge } from './enhancements.js';
import { chatOpenuiRouter } from './openui.js';
import { prewarmChat } from './prewarm.js';
import * as U from './use-cases.js';

const chat = repo.chat;
const os = routerFor(chatContract);
const [auditConv, auditRun] = [domainAudit('conversation'), domainAudit('agent.run')];
const RM_OPT = { recursive: true, force: true };

async function copyBranchFiles(
  c: Ctx,
  uid: string,
  srcId: string,
  res: NonNullable<Awaited<ReturnType<typeof chat.branchConversation>>>,
) {
  const [root, tid] = [c.config.WORKSPACES_DIR, res.conversation.id];
  const slug = await repo.agents.findAgentSlug(c.db, res.conversation.agentId);
  if (slug === null) return;
  const base = { root, slug, sourceConversationId: srcId, targetConversationId: tid };
  const runStep = async (reason: string, errMsg: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (err) {
      c.log.warn({ err, conversationId: tid }, reason);
      const onErr = (e: unknown) => {
        c.log.warn({ err: e, conversationId: tid }, 'branch rollback deletion failed; keeping runtime files');
        return null;
      };
      if ((await U.deleteCreatedConversation(c, tid, uid).catch(onErr)) !== null) {
        const drop = { root, slug, conversationId: tid };
        await rm(C.sdkSessionDir(root, slug, tid), RM_OPT).catch(() => {});
        await C.removeConversationOutputs(drop).catch(() => {});
        O.invalidateWorkspaceOutputsCache(root, slug, tid);
        await C.removeConversationInputs(drop).catch(() => {});
      }
      fail('CONFLICT', errMsg);
    }
  };
  if (res.copied > 0) {
    const m = '该会话的 SDK 会话记录不可用，无法按历史点分支；请重新对话后再试';
    const [sDir, tDir] = [C.sdkSessionDir(root, slug, srcId), C.sdkSessionDir(root, slug, tid)];
    await runStep('sdk session copy failed', m, () => cp(sDir, tDir, RM_OPT));
  }
  const mOut = '该会话的历史成果不可用，无法按历史点分支；请稍后重试';
  await runStep('conversation output copy failed', mOut, () =>
    C.copyConversationOutputs({ ...base, messageIds: res.messageIds }),
  );
  const mIn = '该会话的历史附件不可用，无法按历史点分支；请稍后重试';
  await runStep('conversation input copy failed', mIn, async () => {
    const attachmentIds = await chat.attachmentIdsForMessages(c.db, Object.keys(res.messageIds));
    if (attachmentIds.length) await C.copyConversationInputs({ ...base, attachmentIds });
  });
}

const chatMainRouter = {
  startRun: os.startRun.handler(async ({ input: { body }, context: c }) => {
    const user = requireUser(c);
    const res = await withIdempotency<Awaited<ReturnType<typeof U.startRun>>, U.StartRunRecovery>(
      c,
      { scope: 'chat.start', actor: user.businessId, payload: body },
      ({ recovery, checkpoint }) =>
        U.startRun(user, body, c, { ...(recovery && { recovery }), onAdmitted: checkpoint }),
    );
    return res === null ? { status: 204 as const, body: undefined } : { status: 202 as const, body: res };
  }),
  prewarm: os.prewarm.handler(async ({ input: { body }, context: c }) => prewarmChat(requireUser(c), body, c)),
  regenerate: os.regenerate.handler(async ({ input: i, context: c }) => {
    const user = requireUser(c);
    const body = await withIdempotency(
      c,
      { scope: 'chat.regenerate', actor: user.businessId, payload: { conversationId: i.params.conversationId } },
      () => U.regenerateLastRun(user, i.params.conversationId, c),
    );
    return { status: 202 as const, body };
  }),
  searchConversations: os.searchConversations.handler(async ({ input: i, context: c }) => {
    const { cursor, ...rest } = i.query;
    const opts = { ...rest, ...(cursor && { before: cursor }), access: accessFilter(c, 'conversations.read') };
    const res = (await chat.searchConversations(c.db, opts)) ?? invalidCursor();
    return { items: res.items, nextCursor: res.nextBefore };
  }),
  conversation: os.conversation.handler(async ({ input: i, context: c }) => {
    const conv = await A.loadReadableConversation(c, i.params.id);
    const { items, nextCursor } = requireCursorPage(await chat.listMessagePage(c.db, conv.id, i.query));
    const messages = items.reverse();
    const runIds = [...new Set(messages.flatMap((m) => (m.runId ? [m.runId] : [])))];
    const runMetrics = (await chat.listRunMetrics(c.db, runIds)).map((r) => {
      const { id: runId, status, turns, latencyMs: durationMs, error, endedAt } = r;
      const [inp, out] = [r.inputTokens, r.outputTokens];
      const tokens = inp === null && out === null ? null : (inp ?? 0) + (out ?? 0);
      return {
        runId,
        status,
        turns,
        durationMs,
        tokens,
        costUsd: r.costUsd === null ? null : Number(r.costUsd),
        error,
        endedAt,
      };
    });
    return { conversation: conv, messages, runMetrics, nextCursor };
  }),
  renameConversation: os.renameConversation.handler(async ({ input: i, context: c }) => {
    await A.loadWritableConversation(c, i.params.id);
    const opts = { id: i.params.id, title: i.body.title, access: accessFilter(c, 'conversations.update') };
    const conv = requireFound(await chat.renameConversation(c.db, opts), 'conversation');
    await auditConv(c, 'renamed', conv.id, { fields: ['title'] });
    return conv;
  }),
  cancelRun: os.cancelRun.handler(async ({ input: { params: p }, context: c }) => {
    const run = await authorizeRun(c, p.runId, 'runs.cancel');
    if (terminalRunEvent(run) === null) {
      const cancelled = await cancelAgentRun(c, p.runId);
      if (cancelled !== null) {
        if (cancelled === 'queued' && run.initiatedBy)
          void publishUserEvent(run.initiatedBy, {
            type: 'run_status',
            conversationId: run.conversationId,
            runId: run.id,
            status: 'cancelled',
          });
        await auditRun(c, 'cancelled', p.runId);
      }
    }
    return { ok: true };
  }),
  addInstruction: os.addInstruction.handler(async ({ input: { params: p, body }, context: c }) => {
    const user = requireUser(c);
    const run = await authorizeRun(c, p.runId, 'runs.read');
    if (run.initiatedBy !== user.businessId) notFound('run');
    const conv = await A.loadWritableConversation(c, run.conversationId);
    if (conv.createdBy !== user.businessId) notFound('run');
    return withIdempotency(
      c,
      { scope: 'chat.addInstruction', actor: user.businessId, payload: { runId: run.id, content: body.content } },
      () =>
        appendRunInstruction(c, {
          run,
          actor: user.businessId,
          content: body.content,
          origin: 'chat',
          audit: (instructionId) =>
            auditRun(c, 'instruction_added', run.id, { instructionId, conversationId: run.conversationId }),
        }),
    );
  }),
  branchConversation: os.branchConversation.handler(async ({ input: i, context: c }) => {
    const [conversationId, fromMessageId] = [i.params.id, i.body.fromMessageId];
    await A.loadReadableConversation(c, conversationId);
    const uid = requireUser(c).businessId;
    await authorize(c, 'conversations.create', { createdBy: uid });
    const [id, subject] = [newId('conversation'), { kind: 'user' as const, businessId: uid }];
    const fm = fromMessageId ? { fromMessageId } : {};
    const res = await chat.branchConversation(c.db, { id, conversationId, subject, ...fm });
    if (!res) notFound('conversation', '会话或分支点不存在，可能已被删除；请刷新后重试');
    await copyBranchFiles(c, uid, conversationId, res);
    await auditConv(c, 'branched', res.conversation.id, {
      source: conversationId,
      fromMessageId: fromMessageId ?? null,
    });
    return res.conversation;
  }),
  listConversations: os.listConversations.handler(async ({ input: { query: q }, context: c }) => {
    const f = { ...(q.agentId && { agentId: q.agentId }), ...cursorOption(q.cursor), limit: q.limit };
    return requireCursorPage(
      await chat.listConversations(c.db, { ...f, access: accessFilter(c, 'conversations.read') }),
    );
  }),
  listOutputs: os.listOutputs.handler(async ({ input: i, context: c }) =>
    A.listConvOutputs(c, await A.loadReadableConversation(c, i.params.id), i.query),
  ),
  output: os.output.handler(async ({ input: i, context: c }) => {
    const conv = await A.loadReadableConversation(c, i.params.id);
    const { file } = await A.statConvOutput(c, conv, i.params.runId, i.query.path, 'selection');
    return { file };
  }),
  saveToKnowledge: os.saveToKnowledge.handler(async ({ input: { body }, context: c }) => saveChatToKnowledge(c, body)),
  followUpSuggestions: os.followUpSuggestions.handler(async ({ input: { params }, context: c }) =>
    getFollowUpSuggestions(c, params.conversationId),
  ),
  exportConversation: os.exportConversation.handler(async ({ input: { params }, context: c }) =>
    exportConversation(c, params.conversationId),
  ),
};

export function createChatRouter(options?: { sessionCleanupTimeoutMs?: number | undefined }) {
  return os.router({
    ...chatMainRouter,
    deleteConversation: os.deleteConversation.handler(async ({ input: i, context: c }) => {
      await A.loadReadableConversation(c, i.params.id);
      const tmo = options?.sessionCleanupTimeoutMs;
      const deletion = { id: i.params.id, access: accessFilter(c, 'conversations.delete') };
      const base = { client: c.client, redisUrl: c.config.REDIS_URL, deletion };
      const opt = tmo !== undefined ? { sessionCleanupTimeoutMs: tmo } : {};
      const del = requireFound(await U.deleteConversationWithSandboxes({ ...base, ...opt }), 'conversation');
      const [root, slug, id] = [c.config.WORKSPACES_DIR, del.agentSlug, del.id];
      const warn = (msg: string) => (err: unknown) => c.log.warn({ err, conversationId: id }, msg);
      const dir = { root, slug, conversationId: id };
      await Promise.all([
        rm(C.sdkSessionDir(root, slug, id), RM_OPT).catch(warn('sdk session cleanup failed')),
        rm(C.sessionSandboxDir(root, slug, id), RM_OPT).catch(warn('session sandbox cleanup failed')),
        C.removeConversationOutputs(dir).catch(warn('output cleanup failed')),
        Promise.resolve(O.invalidateWorkspaceOutputsCache(root, slug, id)),
        C.removeConversationInputs(dir).catch(warn('input cleanup failed')),
      ]);
      await auditConv(c, 'deleted', i.params.id, { fields: [] });
      return undefined;
    }),
    ...chatOpenuiRouter,
  });
}
