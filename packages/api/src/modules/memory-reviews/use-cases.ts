import {
  AGENT_SELECTION_MISSING_MESSAGE,
  canonicalJson,
  fail,
  isAppError,
  sha256Hex,
} from '@agentport/core';
import { idSuffix, repo } from '@agentport/db';
import {
  MEMORY_REVIEW_NOT_FOUND_MESSAGE,
  MEMORY_REVIEW_REJECTED_MESSAGE,
  type MemoryChange,
  type MemoryReview,
  type MemoryReviewSource,
  type MemoryReviewTarget,
  memoryContentSnapshotSchema,
  memoryReviewAfter,
  memoryReviewHasChanges,
  memoryReviewTargetSchema,
} from '@agentport/shared';
import { authorizeObject, requireUser } from '../../http/access.js';
import { actorOf, type RequestContext } from '../../http/context.js';
import { isPgCode } from '../../http/errors.js';
import {
  assertNoPendingReviewWrite,
  discardReviewWriteJournal,
  memorySnapshot,
  readMemoryTarget,
  withMemoryTargetLock,
  writeMemoryTargetLocked,
} from '../memory/changes.js';
import { enqueueRunJob } from '../runs/enqueue.js';
import {
  assertProposalAllowed,
  authorizeReviewInput,
  authorizeReviewTarget,
  loadConversationInScope,
  messagesInSource,
  readReview,
  resolveModelAgent,
  type SnapshotMessage,
  validatedProposal,
  validateProposalAfter,
} from './proposal.js';

const MEMORY_REVIEW_MAX_BYTES = 256 * 1024;
const MEMORY_REVIEW_PROMPT = '记忆审核';
const REVIEW_ENQUEUE_FAILED_MESSAGE = '记忆审核入队失败，请稍后重试';

async function enqueueReviewRun(
  context: RequestContext,
  run: { id: string; agentId: string; conversationId: string },
): Promise<void> {
  try {
    await enqueueRunJob(
      { db: context.db, log: context.log, requestId: context.requestId },
      {
        runId: run.id,
        agentId: run.agentId,
        conversationId: run.conversationId,
        prompt: MEMORY_REVIEW_PROMPT,
      },
    );
  } catch (error) {
    if (isAppError(error)) throw error;
    fail('SERVICE_UNAVAILABLE', REVIEW_ENQUEUE_FAILED_MESSAGE, { cause: error });
  }
}

async function writeReviewCreatedAudit(
  context: RequestContext,
  runId: string,
  body: { modelAgentId: string; target: MemoryReviewTarget; sources: MemoryReviewSource[] },
): Promise<void> {
  await repo.audit.writeAudit(context.db, context.log, {
    actor: actorOf(context),
    action: 'review.created',
    target: runId,
    input: {
      modelAgentId: body.modelAgentId,
      target: body.target,
      sourceCount: body.sources.length,
    },
    status: 'ok',
    requestId: context.requestId,
    dedupeKey: `aud_memrev_${idSuffix(runId)}`,
  });
}

async function replayReview(
  context: RequestContext,
  review: repo.memoryReviews.MemoryReviewRow,
  hash: string,
  body: { modelAgentId: string; target: MemoryReviewTarget; sources: MemoryReviewSource[] },
  scope: 'own' | undefined,
): Promise<{ runId: string }> {
  if (review.requestHash !== hash) fail('CONFLICT', '幂等键已用于不同的审核请求');
  await writeReviewCreatedAudit(context, review.runId, body);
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
      else if (latest === null || repo.runPredicates.isNeverStartedFailure(latest)) {
        fail('SERVICE_UNAVAILABLE', REVIEW_ENQUEUE_FAILED_MESSAGE);
      }
    }
  }
  return { runId: review.runId };
}

export async function createMemoryReview(
  context: RequestContext,
  input: {
    key: string;
    scope: 'own' | undefined;
    body: {
      modelAgentId: string;
      target: MemoryReviewTarget;
      sources: MemoryReviewSource[];
      instruction: string;
    };
  },
): Promise<{ runId: string }> {
  const businessId = requireUser(context).businessId;
  const hash = sha256Hex(canonicalJson(input.body));

  if (input.scope === 'own') {
    for (const source of input.body.sources) {
      await loadConversationInScope(context.db, businessId, source.conversationId, 'own');
    }
  }

  const existing = await repo.memoryReviews.findByRequest(context.db, businessId, input.key);
  if (existing) return replayReview(context, existing, hash, input.body, input.scope);

  const modelAgent = await resolveModelAgent(context.db, input.body.modelAgentId, businessId);
  await authorizeObject(
    context,
    'agents.use',
    { agentId: input.body.modelAgentId },
    AGENT_SELECTION_MISSING_MESSAGE,
  );
  const authorized = await authorizeReviewInput(context, {
    scope: input.scope,
    sources: input.body.sources,
    target: input.body.target,
  });
  await assertProposalAllowed(context, input.body.target);

  const loaded: Array<{ source: MemoryReviewSource; messages: SnapshotMessage[] }> = [];
  for (const { source, conversation } of authorized) {
    if (
      input.body.target.kind !== 'personal' &&
      conversation.agentId !== input.body.target.agentId
    ) {
      fail('INVALID_INPUT', '所选会话不属于目标专家，无法用于该专家的记忆审核');
    }
    loaded.push({ source, messages: await messagesInSource(context.db, source) });
  }

  const snapshot = loaded.flatMap(({ messages }) => messages);
  if (snapshot.length === 0) fail('INVALID_INPUT', '所选会话没有可审核的用户或助手文本消息');

  const before = memorySnapshot(
    await readMemoryTarget(
      context.db,
      context.config.WORKSPACES_DIR,
      input.body.target,
      businessId,
    ),
    input.body.target,
  );
  const bytes =
    snapshot.reduce((total, message) => total + Buffer.byteLength(message.text, 'utf8'), 0) +
    Buffer.byteLength(before.content ?? '', 'utf8') +
    Buffer.byteLength(before.index?.content ?? '', 'utf8');
  if (bytes > MEMORY_REVIEW_MAX_BYTES) {
    fail(
      'PAYLOAD_TOO_LARGE',
      `审核快照与目标内容合计不能超过 ${MEMORY_REVIEW_MAX_BYTES / 1024} KiB`,
    );
  }

  const sources: MemoryReviewSource[] = loaded.map(({ source, messages }) => {
    const first = messages[0];
    const last = messages.at(-1);
    return first === undefined || last === undefined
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
      modelAgentId: input.body.modelAgentId,
      requestKey: input.key,
      requestHash: hash,
      target: input.body.target,
      sources,
      instruction: input.body.instruction,
      before,
      agentVersion: modelAgent.publishedVersion,
    });
  } catch (error) {
    if (!isPgCode(error, '23505')) throw error;
    const raced = await repo.memoryReviews.findByRequest(context.db, businessId, input.key);
    if (!raced) throw error;
    return replayReview(context, raced, hash, input.body, input.scope);
  }

  const first = sources[0];
  if (!first) throw new Error('memory review needs at least one source');
  await enqueueReviewRun(context, {
    id: review.runId,
    agentId: input.body.modelAgentId,
    conversationId: first.conversationId,
  });
  await writeReviewCreatedAudit(context, review.runId, input.body);
  return { runId: review.runId };
}

async function loadOwnedReview(db: RequestContext['db'], businessId: string, runId: string) {
  const review = await repo.memoryReviews.find(db, runId);
  if (!review || review.businessId !== businessId) {
    fail('NOT_FOUND', MEMORY_REVIEW_NOT_FOUND_MESSAGE);
  }
  return review;
}

export async function applyMemoryReview(
  context: RequestContext,
  runId: string,
): Promise<MemoryChange> {
  const businessId = requireUser(context).businessId;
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
    if (!memoryReviewHasChanges(target, before.data, proposal)) {
      fail('CONFLICT', '该审核没有需要写入的内容');
    }
    const after = memoryReviewAfter(target, before.data, proposal.proposedContent);
    validateProposalAfter(target, after);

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
}

export async function decideMemoryReview(
  context: RequestContext,
  runId: string,
): Promise<MemoryReview> {
  const businessId = requireUser(context).businessId;
  const initial = await loadOwnedReview(context.db, businessId, runId);
  const parsedTarget = memoryReviewTargetSchema.safeParse(initial.target);
  if (parsedTarget.success) {
    await authorizeReviewTarget(context, parsedTarget.data, 'personal_memory.review');
  }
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
}
