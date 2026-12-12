import { fail } from '@agentport/core';
import * as SH from '@agentport/shared';
import { and, eq, lte, type SQL } from 'drizzle-orm';

import type { Database, DbHandle } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import * as C from './crud.js';

const { agentRuns: ar, runQuestions: rq } = S;
const expiredQuestion = (now: Date) => ({ status: 'expired' as const, closeReason: '超时未回答', resolvedAt: now });
const toRunQuestion = (r: typeof rq.$inferSelect): SH.RunQuestion => ({
  ...C.pickCols(r, 'requestId', 'runId', 'toolUseId', 'questions', 'status', 'answers', 'closeReason'),
  createdAt: r.createdAt.toISOString(),
  resolvedAt: r.resolvedAt?.toISOString() ?? null,
  expiresAt: r.expiresAt.toISOString(),
});
const expirePending = (db: DbHandle, now: Date, ...where: (SQL | undefined)[]) =>
  db
    .update(rq)
    .set(expiredQuestion(now))
    .where(and(eq(rq.status, 'pending'), lte(rq.expiresAt, now), ...where))
    .returning();

export const createQuestion = async (
  db: Database,
  i: { runId: string; requestId: string; toolUseId: string; questions: SH.NativeQuestions; expiresAt: Date },
) => {
  const row =
    (await C.insertIgnore(db, rq, { id: newId('question'), ...i })) ??
    (await C.getOne(db, rq, eq(rq.runId, i.runId), eq(rq.requestId, i.requestId)));
  return row ? toRunQuestion(row) : fail('INTERNAL_ERROR', '提问记录写入失败');
};

export const listQuestions = async (db: Database, runId: string) =>
  (await C.listRows(db, rq, { where: [eq(rq.runId, runId)], orderBy: C.orderPair(rq.createdAt, rq.id, 'asc') })).map(
    toRunQuestion,
  );

export const expireStaleQuestions = async (db: Database, i: { runId: string; now?: Date }) =>
  (await expirePending(db, i.now ?? new Date(), eq(rq.runId, i.runId))).map(toRunQuestion);

export function buildQuestionAnswers(
  questions: SH.NativeQuestions,
  response: Extract<SH.PublicQuestionResponse, { answers: Record<string, string> }>,
) {
  const choices = response.choices ?? {};
  const keys = new Set([...Object.keys(response.answers), ...Object.keys(choices)]);
  if (keys.size !== questions.length || [...keys].some((k) => !questions[Number(k)] || String(Number(k)) !== k))
    fail('CONFLICT', '回答必须对应本次提问的每个问题，不能缺项或夹带额外问题');
  const answers = Object.fromEntries(
    questions.map((item, idx) => {
      const [text, selected] = [response.answers[String(idx)], choices[String(idx)] ?? []];
      if (text !== undefined && text.trim().length === 0) fail('CONFLICT', '回答不能为空');
      const labels = selected.map(
        (v) =>
          item.options.find((_, oi) => String(oi) === v)?.label ?? fail('CONFLICT', '选项必须对应本次提问的有效选项'),
      );
      if (new Set(selected).size !== selected.length) fail('CONFLICT', '选项不能重复');
      if (!item.multiSelect && (selected.length > 1 || (selected.length > 0 && text !== undefined)))
        fail('CONFLICT', '单选问题只能选择一个选项或填写其他回答');
      const answer = [...labels, ...(text === undefined ? [] : [text])].join(', ');
      return answer ? [item.question, answer] : fail('CONFLICT', '回答不能为空');
    }),
  );
  const parsed = SH.questionResponseSchema.safeParse({ answers });
  if (!parsed.success) fail('CONFLICT', parsed.error.issues[0]?.message ?? '回答内容超出大小限制');
  return answers;
}

const CLOSED_MSG: Partial<Record<SH.RunQuestion['status'], string>> = {
  closed: '这次提问已关闭，无法回答',
  expired: '这次提问已过期，无法回答',
};
const sameAnswers = (a: Record<string, string> | null, b: Record<string, string> | null) =>
  a !== null &&
  b !== null &&
  Object.keys(a).length === Object.keys(b).length &&
  Object.keys(b).every((k) => a[k] === b[k]);

export async function respondToQuestion(
  db: Database,
  runId: string,
  requestId: string,
  response: SH.PublicQuestionResponse,
): Promise<SH.RunQuestion | null> {
  const res = await db.transaction(async (tx) => {
    const run = await C.forUpd(tx, ar, eq(ar.id, runId));
    const row = run && (await C.forUpd(tx, rq, eq(rq.runId, runId), eq(rq.requestId, requestId)));
    if (!run || !row) return null;
    const answers = 'decline' in response ? null : buildQuestionAnswers(row.questions, response);
    if (row.status !== 'pending') {
      const same =
        'decline' in response
          ? row.status === 'declined'
          : row.status === 'answered' && sameAnswers(row.answers, answers);
      return same
        ? { question: toRunQuestion(row) }
        : fail('CONFLICT', CLOSED_MSG[row.status] ?? '这次提问已经回答过，不能覆盖');
    }
    if (run.status !== 'running') fail('CONFLICT', '运行已结束，无法回答这次提问');
    if (SH.questionPhase(row) !== 'pending') {
      await C.updateById(tx, rq, row.id, expiredQuestion(new Date()), eq(rq.status, 'pending'));
      return { expired: true as const };
    }
    const updated = await C.updateById(tx, rq, row.id, {
      status: answers === null ? 'declined' : 'answered',
      answers,
      resolvedAt: new Date(),
      closeReason: null,
    });
    return updated ? { question: toRunQuestion(updated) } : fail('INTERNAL_ERROR', '回答写入失败');
  });
  if (res === null) return null;
  return 'expired' in res ? fail('CONFLICT', '这次提问已过期，无法回答') : res.question;
}

export const closeQuestions = (db: Database, runId: string, reason: string, requestId?: string) => {
  const now = new Date();
  const where = [eq(rq.runId, runId), C.optEq(rq.requestId, requestId)];
  return db.transaction(async (tx) =>
    [
      ...(await expirePending(tx, now, ...where)),
      ...(await tx
        .update(rq)
        .set({ status: 'closed', closeReason: reason, resolvedAt: now })
        .where(and(eq(rq.status, 'pending'), ...where))
        .returning()),
    ].map(toRunQuestion),
  );
};
