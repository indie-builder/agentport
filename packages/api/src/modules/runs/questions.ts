import { fail } from '@agentport/core';
import { repo } from '@agentport/db';
import { publicRunQuestion } from '@agentport/shared';
import { domainAudit } from '../../http/audit.js';
import { actorOf, type RequestContext as Ctx } from '../../http/context.js';
import { isRunCancelRequested } from '../../queue/producer.js';
import { enforceContentPolicy } from '../security/policy-gate.js';

const QUESTION_MISSING = '这次提问不存在，可能已失效；请刷新后重试';
const audit = domainAudit('agent.run.question');
export async function answerRunQuestion(
  c: Ctx,
  runId: string,
  reqId: string,
  body: Parameters<typeof repo.runs.respondToQuestion>[3],
) {
  if (await isRunCancelRequested(runId)) fail('CONFLICT', '运行正在停止，无法回答这次提问');
  const sourceId = `question:${runId}:${reqId}`;
  if ('answers' in body) {
    const p = [repo.chat.getRun(c.db, runId), repo.runs.listQuestions(c.db, runId)] as const;
    const [run, qs] = await Promise.all(p);
    const q = qs.find((i) => i.requestId === reqId);
    if (!run || !q) fail('NOT_FOUND', QUESTION_MISSING);
    const answers = repo.runs.buildQuestionAnswers(q.questions, body);
    const orig = q.questions.map((i) => answers[i.question] ?? '');
    if (orig[0] !== undefined) {
      const { db, log, requestId } = c;
      const b1 = { db, log, requestId, actor: actorOf(c), agentId: run.agentId, runId };
      const b2 = { anthropicBaseUrl: c.config.ANTHROPIC_BASE_URL, origin: 'question' as const };
      const b3 = { sourceKind: 'run_prompt' as const, sourceId };
      const payload = (texts: [string, ...string[]]) => {
        const changed = texts.some((t, i) => t !== orig[i]);
        const redacted = Object.fromEntries(texts.map((t, i) => [String(i), t]));
        const data = changed ? { ...body, choices: {}, answers: redacted } : body;
        return { data, binding: { runId, requestId: reqId, answers } };
      };
      const texts: [string, ...string[]] = [orig[0], ...orig.slice(1)];
      body = (await enforceContentPolicy({ ...b1, ...b2, ...b3, texts, payload })).payload;
    }
  }
  const q = await repo.runs.respondToQuestion(c.db, runId, reqId, body);
  if (!q) fail('NOT_FOUND', QUESTION_MISSING);
  const warn = (err: unknown) =>
    c.log.warn({ err, runId, requestId: reqId }, 'question notification mark-read failed');
  await repo.notifications.markBySource(c.db, 'question', sourceId).catch(warn);
  await audit(c, 'responded', runId, { requestId: reqId, status: q.status });
  return publicRunQuestion(q);
}
