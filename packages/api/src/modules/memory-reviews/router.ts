import { memoryReviewsContract } from '@agentport/contract/memory-reviews';
import {
  AGENT_SELECTION_MISSING_MESSAGE,
  canonicalJson,
  fail,
  isAppError,
  notFound,
  reviewAnchorMissingMessage,
  selectReviewWindow,
  sha256Hex,
} from '@agentport/core';
import { type Database, idSuffix, repo } from '@agentport/db';
import {
  type AccessResource,
  DEFAULT_MEMORY_POLICY,
  INDEX_FILE_NAME,
  MEMORY_FILE_MAX_BYTES,
  MEMORY_FILE_TOO_LARGE_MESSAGE,
  MEMORY_REVIEW_NOT_FOUND_MESSAGE,
  MEMORY_REVIEW_REJECTED_MESSAGE,
  type MemoryReview,
  type MemoryReviewProposal,
  type MemoryReviewSource,
  type MemoryReviewTarget,
  memoryContentSnapshotSchema,
  memoryReviewAfter,
  memoryReviewHasChanges,
  memoryReviewProposalSchema,
  memoryReviewTargetSchema,
  type PermissionId,
  validateMemoryContent,
} from '@agentport/shared';
import { implement } from '@orpc/server';
import { auditOk, authorizeObject, requireUser } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { isPgCode } from '../../http/errors.js';
import { cursorOption, requireCursorPage } from '../../http/pagination.js';
import {
  assertNoPendingReviewWrite,
  assertTopicCapacity,
  discardReviewWriteJournal,
  memorySnapshot,
  readMemoryTarget,
  withMemoryTargetLock,
  writeMemoryTargetLocked,
} from '../memory/changes.js';
import { listMemoryFiles } from '../memory/memory-files.js';
import { enqueueRunJob } from '../runs/enqueue.js';

const CONVERSATION_MISSING_MESSAGE = '会话不存在，可能已被删除';
const MEMORY_REVIEW_MAX_BYTES = 256 * 1024;
const REVIEW_ENQUEUE_FAILED_MESSAGE = '记忆审核入队失败，请稍后重试';
type PersonalReviewPerm = 'personal_memory.review' | 'personal_memory.write';
type SnapshotMessage = { id: string; role: string; text: string };

const REVIEW_TARGET_PERMS: Record<
  MemoryReviewTarget['kind'],
  (
    businessId: string,
    target: MemoryReviewTarget,
    personalPerm: PersonalReviewPerm,
  ) => {
    permissions: readonly PermissionId[];
    object: AccessResource;
    message: string;
  }
> = {
  personal: (businessId, _t, personalPerm) => ({
    permissions: [personalPerm],
    object: { objectId: businessId, createdBy: businessId, privateContent: true },
    message: MEMORY_REVIEW_NOT_FOUND_MESSAGE,
  }),
  agent_memory: (_b, t) => ({
    permissions: ['agents.memory.read', 'agents.memory.write'],
    object: {
      objectId: t.kind === 'personal' ? '' : t.agentId,
      agentId: t.kind === 'personal' ? '' : t.agentId,
    },
    message: AGENT_SELECTION_MISSING_MESSAGE,
  }),
  agent_rule: (_b, t) => ({
    permissions: ['agents.rules.read', 'agents.rules.write'],
    object: {
      objectId: t.kind === 'personal' ? '' : t.agentId,
      agentId: t.kind === 'personal' ? '' : t.agentId,
    },
    message: AGENT_SELECTION_MISSING_MESSAGE,
  }),
};

async function authorizeReviewTarget(
  context: RequestContext,
  target: MemoryReviewTarget,
  personalPerm: PersonalReviewPerm,
) {
  const spec = REVIEW_TARGET_PERMS[target.kind](
    requireUser(context).businessId,
    target,
    personalPerm,
  );
  for (const permissionId of spec.permissions)
    await authorizeObject(context, permissionId, spec.object, spec.message);
}

async function messagesInSource(
  db: Database,
  source: MemoryReviewSource,
): Promise<SnapshotMessage[]> {
  const rows = await repo.chat.listMessages(db, source.conversationId);
  const window = selectReviewWindow(
    rows.map((r) => ({ id: r.id, role: r.role, text: repo.chat.messageText(r.content) ?? '' })),
    source,
  );
  if (window.kind === 'missing') fail('INVALID_INPUT', reviewAnchorMissingMessage(window.anchor));
  if (window.from > window.through) fail('INVALID_INPUT', '审核起止消息顺序颠倒');
  return window.messages;
}

const sourceSummaries = (
  db: Database,
  sources: MemoryReviewSource[],
): Promise<MemoryReview['sources']> =>
  Promise.all(
    sources.map(async (s) => {
      const conv = await repo.chat.getConversation(db, s.conversationId);
      let messageCount = 0;
      try {
        messageCount = (await messagesInSource(db, s)).length;
      } catch (e) {
        if (!isAppError(e)) throw e;
      }
      return { conversationId: s.conversationId, title: conv?.title ?? '', messageCount };
    }),
  );

const toReview = (
  d: repo.memoryReviews.MemoryReviewDetail,
  sources: MemoryReview['sources'],
): MemoryReview => ({
  runId: d.runId,
  modelAgentId: d.modelAgentId,
  target: d.target,
  status: d.status,
  decision: d.decision,
  createdAt: d.createdAt.toISOString(),
  sources,
  before: d.before,
  proposal: d.proposal ?? null,
  appliedChangeId: d.appliedChangeId ?? null,
  costUsd: d.costUsd ?? null,
  error: d.error ?? null,
});

async function readReview(db: Database, businessId: string, runId: string): Promise<MemoryReview> {
  const detail = await repo.memoryReviews.findForUser(db, businessId, runId);
  if (!detail) fail('NOT_FOUND', MEMORY_REVIEW_NOT_FOUND_MESSAGE);
  return toReview(detail, await sourceSummaries(db, detail.sources));
}

async function validatedProposal(
  db: Database,
  review: { proposal: unknown; sources: MemoryReviewSource[] },
): Promise<MemoryReviewProposal> {
  const parsed = memoryReviewProposalSchema.safeParse(review.proposal);
  if (!parsed.success) fail('INVALID_INPUT', '记忆提案格式非法，无法采纳');
  const proposal = parsed.data;
  if (proposal.proposedContent === null) return proposal;
  const messages = new Map<string, SnapshotMessage>();
  for (const s of review.sources) {
    try {
      for (const m of await messagesInSource(db, s)) messages.set(m.id, m);
    } catch (e) {
      if (!isAppError(e)) throw e;
    }
  }
  let hasUserBasis = false;
  for (const ev of proposal.evidence) {
    const m = messages.get(ev.messageId);
    if (!m) fail('INVALID_INPUT', '记忆提案引用了来源窗口之外的消息，无法采纳');
    if (!m.text.includes(ev.quote))
      fail('INVALID_INPUT', '记忆提案的引用不是消息原文的连续片段，无法采纳');
    if (ev.kind === 'assistant_suggestion') {
      if (m.role !== 'assistant') fail('INVALID_INPUT', '助手建议必须引用助手消息，无法采纳');
    } else {
      if (m.role !== 'user')
        fail('INVALID_INPUT', '用户事实与已确认决定必须引用用户消息，无法采纳');
      hasUserBasis = true;
    }
  }
  if (!hasUserBasis) fail('INVALID_INPUT', '记忆提案没有用户事实或已确认决定作为依据，无法采纳');
  return proposal;
}

async function loadConversationInScope(
  db: Database,
  businessId: string,
  conversationId: string,
  scope: 'own' | undefined,
) {
  const conv = await repo.chat.getConversation(db, conversationId);
  if (!conv) {
    if (scope === 'own') fail('NOT_FOUND', CONVERSATION_MISSING_MESSAGE);
    notFound('conversation');
  }
  if (scope === 'own' && conv.createdBy !== businessId)
    fail('NOT_FOUND', CONVERSATION_MISSING_MESSAGE);
  return conv;
}

async function authorizeReviewInput(
  context: RequestContext,
  input: { scope: 'own' | undefined; sources: MemoryReviewSource[]; target: MemoryReviewTarget },
) {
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

async function enqueueReviewRun(
  context: RequestContext,
  run: { id: string; agentId: string; conversationId: string },
) {
  try {
    await enqueueRunJob(
      { db: context.db, log: context.log, requestId: context.requestId },
      {
        runId: run.id,
        agentId: run.agentId,
        conversationId: run.conversationId,
        prompt: '记忆审核',
      },
    );
  } catch (error) {
    if (isAppError(error)) throw error;
    fail('SERVICE_UNAVAILABLE', REVIEW_ENQUEUE_FAILED_MESSAGE, { cause: error });
  }
}

const auditReviewCreated = (
  context: RequestContext,
  runId: string,
  body: { modelAgentId: string; target: MemoryReviewTarget; sources: MemoryReviewSource[] },
) =>
  auditOk(
    context,
    'review.created',
    runId,
    { modelAgentId: body.modelAgentId, target: body.target, sourceCount: body.sources.length },
    { dedupeKey: `aud_memrev_${idSuffix(runId)}` },
  );

async function replayReview(
  context: RequestContext,
  review: repo.memoryReviews.MemoryReviewRow,
  hash: string,
  body: { modelAgentId: string; target: MemoryReviewTarget; sources: MemoryReviewSource[] },
  scope: 'own' | undefined,
): Promise<{ runId: string }> {
  if (review.requestHash !== hash) fail('CONFLICT', '幂等键已用于不同的审核请求');
  await auditReviewCreated(context, review.runId, body);
  if (review.decision !== 'pending') return { runId: review.runId };
  const run = await repo.chat.getRun(context.db, review.runId);
  if (run === null) fail('SERVICE_UNAVAILABLE', REVIEW_ENQUEUE_FAILED_MESSAGE);
  if (run.status === 'queued' || repo.runPredicates.isNeverStartedFailure(run)) {
    await authorizeReviewInput(context, { scope, sources: body.sources, target: body.target });
    if (run.status === 'queued' || (await repo.chat.requeueInfraFailedRun(context.db, run.id))) {
      await enqueueReviewRun(context, run);
    } else {
      const latest = await repo.chat.getRun(context.db, run.id);
      if (latest?.status === 'queued') await enqueueReviewRun(context, latest);
      else if (latest === null || repo.runPredicates.isNeverStartedFailure(latest))
        fail('SERVICE_UNAVAILABLE', REVIEW_ENQUEUE_FAILED_MESSAGE);
    }
  }
  return { runId: review.runId };
}

async function loadOwnedReview(db: RequestContext['db'], businessId: string, runId: string) {
  const review = await repo.memoryReviews.find(db, runId);
  if (!review || review.businessId !== businessId)
    fail('NOT_FOUND', MEMORY_REVIEW_NOT_FOUND_MESSAGE);
  return review;
}

const os = implement(memoryReviewsContract).$context<RequestContext>();
export const memoryReviewsRouter = os.router({
  create: os.create.handler(async ({ input, context }) => {
    const [key, scope, body, businessId] = [
      input.headers['idempotency-key'],
      input.query.scope,
      input.body,
      requireUser(context).businessId,
    ];
    const hash = sha256Hex(canonicalJson(body));
    if (scope === 'own') {
      for (const s of body.sources)
        await loadConversationInScope(context.db, businessId, s.conversationId, 'own');
    }
    const existing = await repo.memoryReviews.findByRequest(context.db, businessId, key);
    if (existing) return replayReview(context, existing, hash, body, scope);

    const modelAgent = await repo.agents.getAgent(context.db, body.modelAgentId);
    if (!modelAgent) notFound('agent');
    if (!modelAgent.enabled) fail('AGENT_DISABLED', '该智能体已停用，无法执行记忆审核');
    const version =
      modelAgent.publishedVersion === null
        ? null
        : await repo.agentVersions.getAgentVersion(
            context.db,
            body.modelAgentId,
            modelAgent.publishedVersion,
          );
    await context.db.transaction((tx) =>
      repo.governance.assertRunBudget(tx, {
        agentId: body.modelAgentId,
        initiatedBy: businessId,
        definition: version?.definition ?? null,
      }),
    );
    await authorizeObject(
      context,
      'agents.use',
      { agentId: body.modelAgentId },
      AGENT_SELECTION_MISSING_MESSAGE,
    );
    const authorized = await authorizeReviewInput(context, {
      scope,
      sources: body.sources,
      target: body.target,
    });
    const target = body.target;
    if (target.kind === 'agent_memory') {
      const policy =
        (await repo.agents.getAgentMemoryPolicy(context.db, target.agentId)) ??
        DEFAULT_MEMORY_POLICY;
      if (!policy.enabled) fail('CONFLICT', '该专家的记忆已停用，暂不接受新的记忆提案');
      if (target.name !== INDEX_FILE_NAME) {
        const slug =
          (await repo.agents.findAgentSlug(context.db, target.agentId)) ?? notFound('agent');
        const files = (await listMemoryFiles(context.config.WORKSPACES_DIR, slug)).files;
        if (!files.some((f) => f.name === target.name)) {
          await assertTopicCapacity(
            context.db,
            context.config.WORKSPACES_DIR,
            slug,
            target.agentId,
          );
        }
      }
    }
    const loaded: Array<{ source: MemoryReviewSource; messages: SnapshotMessage[] }> = [];
    for (const { source, conversation } of authorized) {
      if (body.target.kind !== 'personal' && conversation.agentId !== body.target.agentId) {
        fail('INVALID_INPUT', '所选会话不属于目标专家，无法用于该专家的记忆审核');
      }
      loaded.push({ source, messages: await messagesInSource(context.db, source) });
    }
    const snapshot = loaded.flatMap(({ messages }) => messages);
    if (snapshot.length === 0) fail('INVALID_INPUT', '所选会话没有可审核的用户或助手文本消息');
    const before = memorySnapshot(
      await readMemoryTarget(context.db, context.config.WORKSPACES_DIR, body.target, businessId),
      body.target,
    );
    const bytes =
      snapshot.reduce((t, m) => t + Buffer.byteLength(m.text, 'utf8'), 0) +
      Buffer.byteLength(before.content ?? '', 'utf8') +
      Buffer.byteLength(before.index?.content ?? '', 'utf8');
    if (bytes > MEMORY_REVIEW_MAX_BYTES)
      fail(
        'PAYLOAD_TOO_LARGE',
        `审核快照与目标内容合计不能超过 ${MEMORY_REVIEW_MAX_BYTES / 1024} KiB`,
      );
    const sources: MemoryReviewSource[] = loaded.map(({ source, messages }) => {
      const [first, last] = [messages[0], messages.at(-1)];
      return !first || !last
        ? source
        : {
            conversationId: source.conversationId,
            fromMessageId: first.id,
            throughMessageId: last.id,
          };
    });
    let review: Awaited<ReturnType<typeof repo.memoryReviews.createWithRun>>;
    try {
      review = await repo.memoryReviews.createWithRun(context.db, {
        businessId,
        modelAgentId: body.modelAgentId,
        requestKey: key,
        requestHash: hash,
        target: body.target,
        sources,
        instruction: body.instruction,
        before,
        agentVersion: modelAgent.publishedVersion,
      });
    } catch (error) {
      if (!isPgCode(error, '23505')) throw error;
      const raced = await repo.memoryReviews.findByRequest(context.db, businessId, key);
      if (!raced) throw error;
      return replayReview(context, raced, hash, body, scope);
    }
    const first = sources[0];
    if (!first) throw new Error('memory review needs at least one source');
    await enqueueReviewRun(context, {
      id: review.runId,
      agentId: body.modelAgentId,
      conversationId: first.conversationId,
    });
    await auditReviewCreated(context, review.runId, body);
    return { runId: review.runId };
  }),
  list: os.list.handler(async ({ input, context }) => {
    const { limit, cursor, conversationId, agentId } = input.query;
    const page = requireCursorPage(
      await repo.memoryReviews.listForUser(context.db, requireUser(context).businessId, {
        limit,
        ...(conversationId === undefined ? {} : { conversationId }),
        ...(agentId === undefined ? {} : { agentId }),
        ...cursorOption(cursor),
      }),
    );
    return {
      items: await Promise.all(
        page.items.map(async (d) => toReview(d, await sourceSummaries(context.db, d.sources))),
      ),
      nextCursor: page.nextCursor,
    };
  }),
  detail: os.detail.handler(({ input, context }) =>
    readReview(context.db, requireUser(context).businessId, input.params.runId),
  ),
  apply: os.apply.handler(async ({ input, context }) => {
    const [runId, businessId] = [input.params.runId, requireUser(context).businessId];
    const initial = await loadOwnedReview(context.db, businessId, runId);
    const parsedTarget = memoryReviewTargetSchema.safeParse(initial.target);
    if (!parsedTarget.success) fail('INVALID_INPUT', '记忆审核目标非法，无法采纳');
    const target = parsedTarget.data;
    await authorizeReviewTarget(context, target, 'personal_memory.write');
    return withMemoryTargetLock(context.client, target, initial.businessId, async () => {
      const review = await repo.memoryReviews.find(context.db, runId);
      if (!review) fail('NOT_FOUND', MEMORY_REVIEW_NOT_FOUND_MESSAGE);
      if (review.decision === 'applied') {
        const existing = review.appliedChangeId
          ? await repo.memoryChanges.find(context.db, review.appliedChangeId)
          : null;
        if (!existing) fail('CONFLICT', '该审核已采纳，但变更记录不存在');
        await discardReviewWriteJournal(
          context.db,
          context.config.WORKSPACES_DIR,
          review,
          context.log,
        );
        return repo.memoryChanges.toMemoryChange(existing);
      }
      if (review.decision === 'rejected') fail('CONFLICT', MEMORY_REVIEW_REJECTED_MESSAGE);
      const run = await repo.chat.getRun(context.db, review.runId);
      if (run?.status !== 'succeeded') fail('CONFLICT', '审核尚未成功完成，暂时不能采纳');
      const before = memoryContentSnapshotSchema.safeParse(review.before);
      if (!before.success) fail('INVALID_INPUT', '记忆审核基线非法，无法采纳');
      const proposal = await validatedProposal(context.db, review);
      if (!memoryReviewHasChanges(target, before.data, proposal))
        fail('CONFLICT', '该审核没有需要写入的内容');
      const after = memoryReviewAfter(target, before.data, proposal.proposedContent);
      if (
        after.content !== null &&
        Buffer.byteLength(after.content, 'utf8') > MEMORY_FILE_MAX_BYTES
      )
        fail('PAYLOAD_TOO_LARGE', MEMORY_FILE_TOO_LARGE_MESSAGE);
      for (const [name, content] of [
        [target.kind === 'agent_memory' ? target.name : '', after.content],
        [INDEX_FILE_NAME, after.index?.content],
      ] as const) {
        if (content != null) {
          const problem = validateMemoryContent(name, content);
          if (problem) fail('INVALID_INPUT', problem);
        }
      }
      const change = await writeMemoryTargetLocked(context.db, {
        workspacesDir: context.config.WORKSPACES_DIR,
        businessId: review.businessId,
        target,
        before: before.data,
        after,
        sourceReviewRunId: review.runId,
        logger: context.log,
      });
      if (!change) throw new Error('memory apply produced no change');
      return repo.memoryChanges.toMemoryChange(change);
    });
  }),
  decide: os.decide.handler(async ({ input, context }) => {
    const [runId, businessId] = [input.params.runId, requireUser(context).businessId];
    const initial = await loadOwnedReview(context.db, businessId, runId);
    const parsedTarget = memoryReviewTargetSchema.safeParse(initial.target);
    if (parsedTarget.success)
      await authorizeReviewTarget(context, parsedTarget.data, 'personal_memory.review');
    const rejectReview = async () => {
      if (initial.decision === 'pending' && parsedTarget.success) {
        await assertNoPendingReviewWrite(context.db, context.config.WORKSPACES_DIR, {
          runId: initial.runId,
          target: parsedTarget.data,
          businessId,
        });
      }
      const outcome = await repo.memoryReviews.rejectIfRunNotActive(context.db, initial.runId);
      if (outcome === 'missing') fail('NOT_FOUND', MEMORY_REVIEW_NOT_FOUND_MESSAGE);
      if (outcome === 'applied') fail('CONFLICT', '已采纳的审核不能改为拒绝');
      if (outcome === 'run_active') fail('CONFLICT', '审核尚未完成，暂时不能拒绝，请稍候');
      return readReview(context.db, businessId, runId);
    };
    return parsedTarget.success
      ? withMemoryTargetLock(context.client, parsedTarget.data, initial.businessId, rejectReview)
      : rejectReview();
  }),
});
