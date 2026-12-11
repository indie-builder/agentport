import { cp, rm } from 'node:fs/promises';

import { chatContract } from '@agentport/contract/chat';
import * as C from '@agentport/core';
import { fail, notFound } from '@agentport/core';
import { newId, repo } from '@agentport/db';

import { accessFilter, authorize, authorizeObject, requireUser } from '../../http/access.js';
import { domainAudit } from '../../http/audit.js';
import type { RequestContext as Ctx } from '../../http/context.js';
import { withIdempotency } from '../../http/idempotency.js';
import { requireFound, routerFor } from '../../http/orpc.js';
import { cursorOption, invalidCursor, mapPage, requireCursorPage } from '../../http/pagination.js';
import { isoDates, omitIso, pickIso, toIso } from '../../lib/iso.js';
import * as O from '../../lib/outputs.js';
import { authorizeRun } from '../runs/access.js';
import { cancelAgentRun } from '../runs/cancel-run.js';
import { terminalRunEvent } from '../runs/events.js';
import * as A from './access.js';
import { chatOpenuiRouter } from './openui.js';
import * as U from './use-cases.js';

const chat = repo.chat;
const os = routerFor(chatContract);
const [auditConv, auditRun] = [domainAudit('conversation'), domainAudit('agent.run')];
const CONV_KEYS = ['id', 'agentId', 'title', 'createdAt'] as const;
const MSG_OMIT = ['senderBusinessId', 'sdkMessageUuid', 'channelMessageId', 'searchText'] as const;
const RM_OPT = { recursive: true, force: true };

const runDeps = (c: Ctx): U.StartRunDependencies => {
  const { db, client, config, log, requestId } = c;
  const auth: U.StartRunDependencies['authorize'] = (p, r, m) =>
    m === undefined ? authorize(c, p, r) : authorizeObject(c, p, r, m);
  return { db, client, config, log, requestId, authorize: auth };
};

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
        const msg = 'branch rollback deletion failed; keeping runtime files';
        c.log.warn({ err: e, conversationId: tid }, msg);
        return null;
      };
      if ((await U.deleteCreatedConversation(c, tid, uid).catch(onErr)) !== null) {
        const drop = { root, slug, conversationId: tid };
        await rm(C.sdkSessionDir(root, slug, tid), RM_OPT).catch(() => {});
        await C.removeConversationOutputs(drop).catch(() => {});
        O.invalidateWorkspaceOutputsCache(drop.root, drop.slug, drop.conversationId);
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
    const payload = body.attachments
      ? {
          ...body,
          attachments: body.attachments.map((a) => ({
            filename: a.filename,
            sha256: C.sha256Hex(a.dataBase64),
          })),
        }
      : body;
    const res = await withIdempotency<Awaited<ReturnType<typeof U.startRun>>, U.StartRunRecovery>(
      c,
      { scope: 'chat.start', actor: user.businessId, payload },
      ({ recovery, checkpoint }) =>
        U.startRun(user, body, runDeps(c), {
          ...(recovery ? { recovery } : {}),
          onAdmitted: checkpoint,
        }),
    );
    return res === null ? { status: 204 as const, body: undefined } : { status: 202 as const, body: res };
  }),
  regenerate: os.regenerate.handler(async ({ input: i, context: c }) => {
    const user = requireUser(c);
    const body = await withIdempotency(
      c,
      { scope: 'chat.regenerate', actor: user.businessId, payload: { conversationId: i.params.conversationId } },
      () => U.regenerateLastRun(user, i.params.conversationId, runDeps(c)),
    );
    return { status: 202 as const, body };
  }),
  searchConversations: os.searchConversations.handler(async ({ input: i, context: c }) => {
    const { cursor, ...rest } = i.query;
    const access = accessFilter(c, 'conversations.read');
    const bef = cursor ? { before: cursor } : {};
    const res = await chat.searchConversations(c.db, { ...rest, ...bef, access });
    if (!res) invalidCursor();
    return { items: res.items.map((x) => isoDates(x)), nextCursor: res.nextBefore };
  }),
  conversation: os.conversation.handler(async ({ input: i, context: c }) => {
    const conv = await A.loadReadableConversation(c, i.params.id);
    const page = await chat.listMessagePage(c.db, conv.id, i.query);
    const { items, nextCursor } = requireCursorPage(page);
    const msgs = items.reverse();
    const runIds = [...new Set(msgs.flatMap((m) => (m.runId ? [m.runId] : [])))];
    const runMetrics = (await chat.listRunMetrics(c.db, runIds)).map((r) => {
      const { id: runId, status, turns, latencyMs: durationMs, error } = r;
      const [inp, out] = [r.inputTokens, r.outputTokens];
      const tokens = inp === null && out === null ? null : (inp ?? 0) + (out ?? 0);
      const [costUsd, endedAt] = [r.costUsd === null ? null : Number(r.costUsd), toIso(r.endedAt)];
      return { runId, status, turns, durationMs, tokens, costUsd, error, endedAt };
    });
    const conversation = pickIso(conv, CONV_KEYS);
    const messages = msgs.map((m) => omitIso(m, MSG_OMIT));
    return { conversation, messages, runMetrics, nextCursor };
  }),
  renameConversation: os.renameConversation.handler(async ({ input: i, context: c }) => {
    await A.loadWritableConversation(c, i.params.id);
    const access = accessFilter(c, 'conversations.update');
    const opts = { id: i.params.id, title: i.body.title, access };
    const conv = requireFound(await chat.renameConversation(c.db, opts), 'conversation');
    await auditConv(c, 'renamed', conv.id, { fields: ['title'] });
    return pickIso(conv, CONV_KEYS);
  }),
  cancelRun: os.cancelRun.handler(async ({ input: { params: p }, context: c }) => {
    const run = await authorizeRun(c, p.runId, 'runs.cancel');
    if (terminalRunEvent(run) === null && (await cancelAgentRun(c, p.runId)) !== null)
      await auditRun(c, 'cancelled', p.runId);
    return { ok: true };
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
    const info = { source: conversationId, fromMessageId: fromMessageId ?? null };
    await auditConv(c, 'branched', res.conversation.id, info);
    return pickIso(res.conversation, [...CONV_KEYS, 'parentId', 'branchOfMessageId']);
  }),
  listConversations: os.listConversations.handler(async ({ input: { query: q }, context: c }) => {
    const [access, limit] = [accessFilter(c, 'conversations.read'), q.limit];
    const f = { ...(q.agentId && { agentId: q.agentId }), ...cursorOption(q.cursor) };
    const page = await chat.listConversations(c.db, { ...f, limit, access });
    return mapPage(page, (r) => isoDates(r, { lastMessage: r.lastMessage && isoDates(r.lastMessage) }));
  }),
  listOutputs: os.listOutputs.handler(async ({ input: i, context: c }) =>
    A.listConvOutputs(c, await A.loadReadableConversation(c, i.params.id), i.query),
  ),
  output: os.output.handler(async ({ input: i, context: c }) => {
    const conv = await A.loadReadableConversation(c, i.params.id);
    const { file } = await A.readConvOutput(c, conv, i.params.runId, i.query.path, 'selection');
    return { file };
  }),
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
      const drop = [
        rm(C.sdkSessionDir(root, slug, id), RM_OPT).catch(warn('sdk session cleanup failed')),
        rm(C.sessionSandboxDir(root, slug, id), RM_OPT).catch(warn('session sandbox cleanup failed')),
        C.removeConversationOutputs(dir).catch(warn('output cleanup failed')),
        Promise.resolve(O.invalidateWorkspaceOutputsCache(dir.root, dir.slug, dir.conversationId)),
        C.removeConversationInputs(dir).catch(warn('input cleanup failed')),
      ];
      await Promise.all(drop);
      await auditConv(c, 'deleted', i.params.id, { fields: [] });
      return undefined;
    }),
    ...chatOpenuiRouter,
  });
}
