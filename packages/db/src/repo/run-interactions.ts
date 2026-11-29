import { fail, providerRouteDestination } from '@agentport/core';
import {
  isActiveRunStatus,
  type NativeQuestions,
  type PublicQuestionResponse,
  questionPhase,
  questionResponseSchema,
  type RunQuestion,
} from '@agentport/shared';
import { and, asc, eq, inArray, isNull, lte, type SQL } from 'drizzle-orm';
import type { Database, DbHandle } from '../client.js';
import { newId } from '../id.js';
import * as s from '../schema.js';
import { markChannelWakeEnqueued } from './channel-wakes.js';
import * as c from './crud.js';
import { getModelProvider } from './model-providers.js';
import {
  consumePolicyApproval,
  getApprovedPolicyApprovalForConversation,
  getApprovedPolicyApprovalForRun,
  linkPolicyApprovalToRun,
  POLICY_APPROVAL_STALE_MESSAGE,
} from './security.js';

export const neverStartedFailureFilter = () =>
  and(
    eq(s.agentRuns.status, 'failed'),
    eq(s.agentRuns.errorKind, 'infra'),
    isNull(s.agentRuns.startedAt),
  );

const isNeverStartedFailure = (
  run: { status: string; errorKind: string | null; startedAt: Date | null } | null | undefined,
) => run?.status === 'failed' && run.errorKind === 'infra' && run.startedAt === null;

export const runPredicates = { neverStartedFailureFilter, isNeverStartedFailure };

const toRunQuestion = (row: typeof s.runQuestions.$inferSelect): RunQuestion => ({
  requestId: row.requestId,
  runId: row.runId,
  toolUseId: row.toolUseId,
  questions: row.questions,
  status: row.status,
  answers: row.answers,
  createdAt: row.createdAt.toISOString(),
  resolvedAt: row.resolvedAt?.toISOString() ?? null,
  expiresAt: row.expiresAt.toISOString(),
  closeReason: row.closeReason,
});

async function expirePendingQuestions(db: DbHandle, now: Date, where: SQL | undefined) {
  const rows = await db
    .update(s.runQuestions)
    .set({ status: 'expired', closeReason: '超时未回答', resolvedAt: now })
    .where(and(where, eq(s.runQuestions.status, 'pending'), lte(s.runQuestions.expiresAt, now)))
    .returning();
  return rows.map(toRunQuestion);
}

function sameAnswers(stored: Record<string, string> | null, incoming: Record<string, string>) {
  if (stored === null) return false;
  const keys = Object.keys(incoming);
  return Object.keys(stored).length === keys.length && keys.every((k) => stored[k] === incoming[k]);
}

function buildQuestionAnswers(
  questionsList: NativeQuestions,
  response: Extract<PublicQuestionResponse, { answers: Record<string, string> }>,
) {
  const choices = response.choices ?? {};
  const expected = new Set(questionsList.map((_, index) => String(index)));
  const keys = new Set([...Object.keys(response.answers), ...Object.keys(choices)]);
  if (keys.size !== expected.size || [...keys].some((key) => !expected.has(key)))
    fail('CONFLICT', '回答必须对应本次提问的每个问题，不能缺项或夹带额外问题');
  const answers = Object.fromEntries(
    questionsList.map((item, index) => {
      const key = String(index);
      const text = response.answers[key];
      const selected = choices[key] ?? [];
      if (text !== undefined && text.trim().length === 0) fail('CONFLICT', '回答不能为空');
      const labels = selected.map((value) => {
        const option = item.options.find((_, optionIndex) => String(optionIndex) === value);
        if (option === undefined) fail('CONFLICT', '选项必须对应本次提问的有效选项');
        return option.label;
      });
      if (new Set(selected).size !== selected.length) fail('CONFLICT', '选项不能重复');
      if (!item.multiSelect && (selected.length > 1 || (selected.length > 0 && text !== undefined)))
        fail('CONFLICT', '单选问题只能选择一个选项或填写其他回答');
      const answer = [...labels, ...(text === undefined ? [] : [text])].join(', ');
      if (answer.length === 0) fail('CONFLICT', '回答不能为空');
      return [item.question, answer];
    }),
  );
  const parsed = questionResponseSchema.safeParse({ answers });
  if (!parsed.success) fail('CONFLICT', parsed.error.issues[0]?.message ?? '回答内容超出大小限制');
  return answers;
}

export const questions = {
  buildQuestionAnswers,
  async createQuestion(
    db: Database,
    input: {
      runId: string;
      requestId: string;
      toolUseId: string;
      questions: NativeQuestions;
      expiresAt: Date;
    },
  ) {
    const [inserted] = await db
      .insert(s.runQuestions)
      .values({ id: newId('question'), ...input })
      .onConflictDoNothing()
      .returning();
    if (inserted) return toRunQuestion(inserted);
    const existing = await c.getOneWhere(
      db,
      s.runQuestions,
      and(eq(s.runQuestions.runId, input.runId), eq(s.runQuestions.requestId, input.requestId)),
    );
    if (!existing) fail('INTERNAL_ERROR', '提问记录写入失败');
    return toRunQuestion(existing);
  },
  listQuestions: async (db: Database, runId: string) =>
    (
      await c.listWhere(
        db,
        s.runQuestions,
        eq(s.runQuestions.runId, runId),
        asc(s.runQuestions.createdAt),
        asc(s.runQuestions.id),
      )
    ).map(toRunQuestion),
  expireStaleQuestions: (db: Database, input: { runId: string; now?: Date }) =>
    expirePendingQuestions(db, input.now ?? new Date(), eq(s.runQuestions.runId, input.runId)),
  async respondToQuestion(
    db: Database,
    runId: string,
    requestId: string,
    response: PublicQuestionResponse,
  ) {
    const result = await db.transaction(async (tx) => {
      const run = await c.lockById(tx, s.agentRuns, runId);
      if (!run) return null;
      const row = await c.lockWhere(
        tx,
        s.runQuestions,
        and(eq(s.runQuestions.runId, runId), eq(s.runQuestions.requestId, requestId)),
      );
      if (!row) return null;
      const answers = 'decline' in response ? null : buildQuestionAnswers(row.questions, response);
      const unchanged =
        'decline' in response
          ? row.status === 'declined'
          : row.status === 'answered' && answers !== null && sameAnswers(row.answers, answers);
      if (row.status !== 'pending') {
        if (unchanged) return { question: toRunQuestion(row) };
        if (row.status === 'closed') fail('CONFLICT', '这次提问已关闭，无法回答');
        if (row.status === 'expired') fail('CONFLICT', '这次提问已过期，无法回答');
        fail('CONFLICT', '这次提问已经回答过，不能覆盖');
      }
      if (run.status !== 'running') fail('CONFLICT', '运行已结束，无法回答这次提问');
      if (questionPhase(row) !== 'pending') {
        await c.updateAny(
          tx,
          s.runQuestions,
          and(eq(s.runQuestions.id, row.id), eq(s.runQuestions.status, 'pending')),
          { status: 'expired', closeReason: '超时未回答', resolvedAt: new Date() },
        );
        return { expired: true as const };
      }
      const updated = await c.updateOne(tx, s.runQuestions, eq(s.runQuestions.id, row.id), {
        status: answers === null ? 'declined' : 'answered',
        answers,
        resolvedAt: new Date(),
        closeReason: null,
      });
      if (!updated) fail('INTERNAL_ERROR', '回答写入失败');
      return { question: toRunQuestion(updated) };
    });
    if (result === null) return null;
    if ('expired' in result) fail('CONFLICT', '这次提问已过期，无法回答');
    return result.question;
  },
  closeQuestions(db: Database, runId: string, reason: string, requestId?: string) {
    const now = new Date();
    const matching = c.whereAll(
      eq(s.runQuestions.runId, runId),
      c.eqIf(s.runQuestions.requestId, requestId),
    );
    return db.transaction(async (tx) => {
      const expired = await expirePendingQuestions(tx, now, matching);
      const closed = await tx
        .update(s.runQuestions)
        .set({ status: 'closed', closeReason: reason, resolvedAt: now })
        .where(and(matching, eq(s.runQuestions.status, 'pending')))
        .returning();
      return [...expired, ...closed.map(toRunQuestion)];
    });
  },
};

export const runFeedbackRepo = {
  createRunFeedback: (
    db: DbHandle,
    input: Omit<typeof s.runFeedback.$inferInsert, 'id' | 'createdAt'>,
  ) => c.insertRow(db, s.runFeedback, { id: newId('runFeedback'), ...input }, 'run feedback'),
  listRunFeedback: (db: DbHandle, runId: string) =>
    c.listWhere(
      db,
      s.runFeedback,
      eq(s.runFeedback.runId, runId),
      asc(s.runFeedback.createdAt),
      asc(s.runFeedback.id),
    ),
  getRunFeedback: (db: DbHandle, id: string) => c.getById(db, s.runFeedback, id),
  setRunFeedbackEvalCase: (db: DbHandle, id: string, evalCaseId: string) =>
    c.updateOne(
      db,
      s.runFeedback,
      and(eq(s.runFeedback.id, id), isNull(s.runFeedback.evalCaseId)),
      {
        evalCaseId,
      },
    ),
  getRunMessage: (db: DbHandle, runId: string, messageId: string) =>
    c.pickOne(
      db,
      s.messages,
      { id: s.messages.id },
      and(
        eq(s.messages.id, messageId),
        eq(s.messages.runId, runId),
        eq(s.messages.role, 'assistant'),
      ),
    ),
};

export async function requeueUndeliveredInstructionWakes(
  db: DbHandle,
  input: { runId: string; agentId: string },
) {
  const rows = await db
    .select({ channelMessageId: s.runInstructions.channelMessageId })
    .from(s.runInstructions)
    .where(and(eq(s.runInstructions.runId, input.runId), isNull(s.runInstructions.deliveredAt)));
  if (rows.length === 0) return 0;
  const updated = await db
    .update(s.channelWakes)
    .set({
      status: 'pending',
      claimedAt: null,
      nextAttemptAt: new Date(),
      updatedAt: new Date(),
      lastError: '运行已结束，追加指令未送达，已重新唤醒',
    })
    .where(
      and(
        eq(s.channelWakes.agentId, input.agentId),
        inArray(
          s.channelWakes.channelMessageId,
          rows.map((r) => r.channelMessageId),
        ),
        eq(s.channelWakes.status, 'enqueued'),
      ),
    )
    .returning({ id: s.channelWakes.id });
  return updated.length;
}

export const runInstructionsRepo = {
  requeueUndeliveredInstructionWakes,
  createRunInstruction: (
    db: Database,
    input: {
      runId: string;
      channelMessageId: string;
      body: string;
      createdBy: string;
      fallbackDestination: string;
      consumePolicyApprovalId?: string;
      wake: { id: string; claimedAt: Date };
    },
  ): Promise<'enqueued' | 'run_ended' | 'claim_lost'> =>
    db.transaction(async (tx) => {
      const [run] = await tx
        .select({
          status: s.agentRuns.status,
          conversationId: s.agentRuns.conversationId,
          providerId: s.agentRuns.providerId,
          servedProviderId: s.agentRuns.servedProviderId,
        })
        .from(s.agentRuns)
        .where(eq(s.agentRuns.id, input.runId))
        .for('update');
      if (run === undefined || !isActiveRunStatus(run.status)) return 'run_ended';
      if (!(await markChannelWakeEnqueued(tx, input.wake))) return 'claim_lost';
      if (input.consumePolicyApprovalId !== undefined) {
        const lockedRoute = await getApprovedPolicyApprovalForConversation(tx, run.conversationId);
        let destination = lockedRoute?.destination ?? null;
        if (destination === null) {
          if (run.servedProviderId === null && run.providerId !== null)
            fail('CONTENT_BLOCKED', '运行尚未开始使用模型供应商，请稍后重试');
          const provider =
            run.servedProviderId === null ? null : await getModelProvider(tx, run.servedProviderId);
          if (run.servedProviderId !== null && provider === null)
            fail('CONTENT_BLOCKED', '追加指令审批的目标与当前运行不一致');
          destination =
            provider === null ? input.fallbackDestination : providerRouteDestination(provider);
        }
        const approvedRoute = await getApprovedPolicyApprovalForRun(tx, input.runId);
        if (approvedRoute !== null && approvedRoute.destination !== destination)
          fail('CONTENT_BLOCKED', '追加指令审批的目标与当前运行不一致');
        const consumed = await consumePolicyApproval(
          tx,
          input.consumePolicyApprovalId,
          destination,
        );
        if (consumed === null || consumed.runId !== input.runId)
          fail('CONTENT_APPROVAL_REQUIRED', POLICY_APPROVAL_STALE_MESSAGE);
        await linkPolicyApprovalToRun(tx, input.consumePolicyApprovalId, input.runId);
      }
      await tx
        .insert(s.runInstructions)
        .values({
          id: newId('runInstruction'),
          runId: input.runId,
          channelMessageId: input.channelMessageId,
          body: input.body,
          createdBy: input.createdBy,
        })
        .onConflictDoNothing();
      return 'enqueued';
    }),
  resetInstructionDeliveryForRun: async (db: DbHandle, runId: string) => {
    await db
      .update(s.runInstructions)
      .set({ deliveredAt: null })
      .where(eq(s.runInstructions.runId, runId));
  },
  listPendingRunInstructions: (db: Database, runId: string) =>
    db
      .select({ id: s.runInstructions.id, body: s.runInstructions.body })
      .from(s.runInstructions)
      .where(and(eq(s.runInstructions.runId, runId), isNull(s.runInstructions.deliveredAt)))
      .orderBy(asc(s.runInstructions.createdAt), asc(s.runInstructions.id)),
  markRunInstructionDelivered: async (db: DbHandle, id: string) => {
    await db
      .update(s.runInstructions)
      .set({ deliveredAt: new Date() })
      .where(and(eq(s.runInstructions.id, id), isNull(s.runInstructions.deliveredAt)));
  },
};
