import { envProviderDestination, fail, notFound, providerRouteDestination } from '@agentport/core';
import { repo } from '@agentport/db';
import {
  isActiveRunStatus,
  type PermissionId,
  type PolicySourceKind,
  publicRunQuestion,
  type RunStatus,
  type RunTrigger,
} from '@agentport/shared';

import { accessFilter, authorizeObject, requireUser } from '../../http/access.js';
import { domainAudit } from '../../http/audit.js';
import { actorOf, type RequestContext as Ctx } from '../../http/context.js';
import { requireFound } from '../../http/orpc.js';
import { cursorOption } from '../../http/pagination.js';
import { isRunCancelRequested, publishRunWake, publishUserEvent } from '../../queue/producer.js';
import { enforceContentPolicy } from '../security/policy-gate.js';

export const RUN_MISSING = '运行记录不存在，可能已被清理；请刷新运行列表';
const QUESTION_MISSING = '这次提问不存在，可能已失效；请刷新后重试';
const auditQ = domainAudit('agent.run.question');
type RunPerm = 'runs.read' | 'runs.approve' | 'runs.cancel' | 'runs.export' | 'runs.feedback' | 'runs.questions.answer';
const authPriv = (c: Ctx, r: { id: string; initiatedBy: string | null }, p: RunPerm) =>
  authorizeObject(c, p, { objectId: r.id, createdBy: r.initiatedBy, privateContent: true }, RUN_MISSING, 'run');

export async function authorizeRun(c: Ctx, runId: string, perm: RunPerm) {
  const run = await repo.chat.getRun(c.db, runId);
  if (!run || run.channelId !== null) notFound('run');
  await authPriv(c, run, perm);
  return run;
}
export async function authorizeRunFeedback(c: Ctx, runId: string, perm: 'runs.read' | 'runs.feedback') {
  const run = (await repo.chat.getRun(c.db, runId)) ?? notFound('run', RUN_MISSING);
  if (run.channelId === null) {
    await authPriv(c, run, perm);
    return { run, channelRole: null };
  }
  const acc = await repo.channels.getChannelRunForMember(c.db, requireUser(c).businessId, run.channelId, run.id);
  if (!acc) notFound('run', RUN_MISSING);
  if (perm === 'runs.feedback' && acc.role === 'viewer') fail('FORBIDDEN', '当前频道角色无权验收');
  return { run, channelRole: acc.role };
}
type ListIn = {
  agentId?: string | undefined;
  status?: RunStatus | undefined;
  trigger?: RunTrigger | undefined;
  since?: string | undefined;
  cursor?: string | undefined;
  limit: number;
};
export const runListOpts = (c: Ctx, q: ListIn, perm: PermissionId) => {
  const f1 = { ...(q.agentId && { agentId: q.agentId }), ...(q.status && { status: q.status }) };
  const f2 = { ...(q.trigger && { trigger: q.trigger }), ...(q.since && { since: new Date(q.since) }) };
  return { ...f1, ...f2, ...cursorOption(q.cursor), limit: q.limit, access: accessFilter(c, perm) };
};
type PolicyOpt<T> = Omit<
  Parameters<typeof enforceContentPolicy<T>>[0],
  'db' | 'log' | 'requestId' | 'anthropicBaseUrl' | 'sourceKind'
> & { sourceKind?: PolicySourceKind; requestId?: string };
export const checkPromptPolicy = <T>(c: Pick<Ctx, 'db' | 'log' | 'config'> & { requestId?: string }, o: PolicyOpt<T>) =>
  enforceContentPolicy({
    db: c.db,
    log: c.log,
    anthropicBaseUrl: c.config.ANTHROPIC_BASE_URL,
    sourceKind: 'run_prompt',
    ...o,
    requestId: o.requestId ?? c.requestId ?? '',
  });
export async function answerRunQuestion(
  c: Ctx,
  runId: string,
  reqId: string,
  body: Parameters<typeof repo.runs.respondToQuestion>[3],
) {
  if (await isRunCancelRequested(runId)) fail('CONFLICT', '运行正在停止，无法回答这次提问');
  const sourceId = `question:${runId}:${reqId}`;
  if ('answers' in body) {
    const [run, qs] = await Promise.all([repo.chat.getRun(c.db, runId), repo.runs.listQuestions(c.db, runId)]);
    const q = qs.find((i) => i.requestId === reqId);
    if (!run || !q) fail('NOT_FOUND', QUESTION_MISSING);
    const answers = repo.runs.buildQuestionAnswers(q.questions, body);
    const orig = q.questions.map((i) => answers[i.question] ?? '');
    if (orig[0] !== undefined) {
      const payload = (texts: [string, ...string[]]) => {
        const changed = texts.some((t, i) => t !== orig[i]);
        const data = changed
          ? { ...body, choices: {}, answers: Object.fromEntries(texts.map((t, i) => [String(i), t])) }
          : body;
        return { data, binding: { runId, requestId: reqId, answers } };
      };
      const opt = { actor: actorOf(c), agentId: run.agentId, runId, origin: 'question' as const, sourceId };
      body = (await checkPromptPolicy(c, { ...opt, texts: [orig[0], ...orig.slice(1)], payload })).payload;
    }
  }
  const q = (await repo.runs.respondToQuestion(c.db, runId, reqId, body)) ?? fail('NOT_FOUND', QUESTION_MISSING);
  await publishRunWake(runId);
  const warn = (err: unknown) => c.log.warn({ err, runId, requestId: reqId }, 'question notification mark-read failed');
  await repo.notifications.markBySource(c.db, 'question', sourceId).catch(warn);
  void publishUserEvent(actorOf(c), { type: 'notification_unread' });
  await auditQ(c, 'responded', runId, { requestId: reqId, status: q.status });
  return publicRunQuestion(q);
}

export interface AppendRunInstructionDeps {
  checkPromptPolicy?: typeof checkPromptPolicy;
  createInstruction?: typeof repo.runs.createExternalRunInstruction;
  publishWake?: typeof publishRunWake;
}

export async function appendRunInstruction(
  c: Pick<Ctx, 'db' | 'log' | 'config' | 'requestId'>,
  i: {
    run: Pick<repo.chat.AgentRun, 'id' | 'agentId' | 'conversationId' | 'status'>;
    actor: string;
    content: string;
    origin: 'chat' | 'external';
    audit: (instructionId: string) => Promise<void>;
  },
  deps?: AppendRunInstructionDeps,
) {
  const { run, actor, content, origin, audit } = i;
  if (!isActiveRunStatus(run.status)) fail('CONFLICT', '运行已结束，不能追加指令');
  const runPolicy = deps?.checkPromptPolicy ?? checkPromptPolicy;
  const createInstruction = deps?.createInstruction ?? repo.runs.createExternalRunInstruction;
  const wake = deps?.publishWake ?? publishRunWake;
  const policy = await runPolicy(c, {
    actor,
    agentId: run.agentId,
    runId: run.id,
    conversationId: run.conversationId,
    origin,
    sourceId: `instruction:${run.id}:${c.requestId}`,
    texts: [content],
    payload: ([text]) => ({ data: text, binding: { runId: run.id, content: text } }),
  });
  const fallbackDestination = providerRouteDestination(envProviderDestination(c.config.ANTHROPIC_BASE_URL));
  const ins = { runId: run.id, body: policy.payload, createdBy: actor, fallbackDestination };
  const apr = policy.approvalId !== null ? { consumePolicyApprovalId: policy.approvalId } : {};
  const created = requireFound(await createInstruction(c.db, { ...ins, ...apr }), 'run');
  await wake(run.id);
  await audit(created.id);
  return { id: created.id, runId: created.runId, createdAt: created.createdAt.toISOString() };
}
