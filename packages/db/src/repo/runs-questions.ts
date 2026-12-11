import { fail } from '@agentport/core';
import {
  type NativeQuestions,
  type PublicQuestionResponse,
  questionPhase,
  questionResponseSchema,
  type RunQuestion,
} from '@agentport/shared';
import { and, asc, eq, lte } from 'drizzle-orm';

import type { Database } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import * as C from './crud.js';

const { agentRuns: ar, runQuestions: rq } = S;

const expiredQuestion = (now: Date) => ({ status: 'expired' as const, closeReason: '超时未回答', resolvedAt: now });
const toRunQuestion = (r: typeof rq.$inferSelect): RunQuestion => ({
  ...C.pickCols(r, 'requestId', 'runId', 'toolUseId', 'questions', 'status', 'answers', 'closeReason'),
  createdAt: r.createdAt.toISOString(),
  resolvedAt: r.resolvedAt?.toISOString() ?? null,
  expiresAt: r.expiresAt.toISOString(),
});

export const createQuestion = async (
  db: Database,
  i: { runId: string; requestId: string; toolUseId: string; questions: NativeQuestions; expiresAt: Date },
) => {
  const row =
    (await C.insertIgnore(db, rq, { id: newId('question'), ...i })) ??
    (await C.getOne(db, rq, eq(rq.runId, i.runId), eq(rq.requestId, i.requestId)));
  if (!row) fail('INTERNAL_ERROR', '提问记录写入失败');
  return toRunQuestion(row);
};

export const listQuestions = async (db: Database, runId: string) =>
  (await C.listRows(db, rq, { where: [eq(rq.runId, runId)], orderBy: [asc(rq.createdAt), asc(rq.id)] })).map(
    toRunQuestion,
  );

export async function expireStaleQuestions(db: Database, i: { runId: string; now?: Date }) {
  const now = i.now ?? new Date();
  return (
    await db
      .update(rq)
      .set(expiredQuestion(now))
      .where(and(eq(rq.runId, i.runId), eq(rq.status, 'pending'), lte(rq.expiresAt, now)))
      .returning()
  ).map(toRunQuestion);
}

export function buildQuestionAnswers(
  questions: NativeQuestions,
  response: Extract<PublicQuestionResponse, { answers: Record<string, string> }>,
) {
  const choices = response.choices ?? {};
  const expected = new Set(questions.map((_, i) => String(i)));
  const keys = new Set([...Object.keys(response.answers), ...Object.keys(choices)]);
  if (keys.size !== expected.size || [...keys].some((k) => !expected.has(k)))
    fail('CONFLICT', '回答必须对应本次提问的每个问题，不能缺项或夹带额外问题');
  const answers = Object.fromEntries(
    questions.map((item, idx) => {
      const key = String(idx);
      const text = response.answers[key];
      const selected = choices[key] ?? [];
      if (text !== undefined && text.trim().length === 0) fail('CONFLICT', '回答不能为空');
      const labels = selected.map((val) => {
        const opt = item.options.find((_, oi) => String(oi) === val);
        if (!opt) fail('CONFLICT', '选项必须对应本次提问的有效选项');
        return opt.label;
      });
      if (new Set(selected).size !== selected.length) fail('CONFLICT', '选项不能重复');
      if (!item.multiSelect && (selected.length > 1 || (selected.length > 0 && text !== undefined)))
        fail('CONFLICT', '单选问题只能选择一个选项或填写其他回答');
      const answer = [...labels, ...(text === undefined ? [] : [text])].join(', ');
      if (!answer) fail('CONFLICT', '回答不能为空');
      return [item.question, answer];
    }),
  );
  const parsed = questionResponseSchema.safeParse({ answers });
  if (!parsed.success) fail('CONFLICT', parsed.error.issues[0]?.message ?? '回答内容超出大小限制');
  return answers;
}

export async function respondToQuestion(
  db: Database,
  runId: string,
  requestId: string,
  response: PublicQuestionResponse,
): Promise<RunQuestion | null> {
  const res = await db.transaction(async (tx) => {
    const run = await C.forUpd(tx, ar, eq(ar.id, runId));
    if (!run) return null;
    const row = await C.forUpd(tx, rq, eq(rq.runId, runId), eq(rq.requestId, requestId));
    if (!row) return null;
    const answers = 'decline' in response ? null : buildQuestionAnswers(row.questions, response);
    const same =
      'decline' in response
        ? row.status === 'declined'
        : row.status === 'answered' &&
          answers !== null &&
          row.answers !== null &&
          Object.keys(row.answers).length === Object.keys(answers).length &&
          Object.keys(answers).every((k) => row.answers?.[k] === answers[k]);
    if (row.status !== 'pending') {
      if (same) return { question: toRunQuestion(row) };
      fail(
        'CONFLICT',
        row.status === 'closed'
          ? '这次提问已关闭，无法回答'
          : row.status === 'expired'
            ? '这次提问已过期，无法回答'
            : '这次提问已经回答过，不能覆盖',
      );
    }
    if (run.status !== 'running') fail('CONFLICT', '运行已结束，无法回答这次提问');
    if (questionPhase(row) !== 'pending') {
      await tx
        .update(rq)
        .set(expiredQuestion(new Date()))
        .where(and(eq(rq.id, row.id), eq(rq.status, 'pending')));
      return { expired: true as const };
    }
    const updated = await C.updateById(tx, rq, row.id, {
      status: answers === null ? 'declined' : 'answered',
      answers,
      resolvedAt: new Date(),
      closeReason: null,
    });
    if (!updated) fail('INTERNAL_ERROR', '回答写入失败');
    return { question: toRunQuestion(updated) };
  });
  if (res === null) return null;
  if ('expired' in res) fail('CONFLICT', '这次提问已过期，无法回答');
  return res.question;
}

export function closeQuestions(db: Database, runId: string, reason: string, requestId?: string) {
  const now = new Date();
  const matching = and(eq(rq.runId, runId), eq(rq.status, 'pending'), C.optEq(rq.requestId, requestId));
  return db.transaction(async (tx) => {
    const expired = await tx
      .update(rq)
      .set(expiredQuestion(now))
      .where(and(matching, lte(rq.expiresAt, now)))
      .returning();
    const closed = await tx
      .update(rq)
      .set({ status: 'closed', closeReason: reason, resolvedAt: now })
      .where(matching)
      .returning();
    return [...expired, ...closed].map(toRunQuestion);
  });
}
