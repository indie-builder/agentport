import { runsContract } from '@agentport/contract/runs';
import { buildSkillDraft, fail, isAppError, notFound } from '@agentport/core';
import { repo } from '@agentport/db';
import { publicRunQuestion } from '@agentport/shared';

import { requireUser } from '../../http/access.js';
import { auditedMutation, domainAudit } from '../../http/audit.js';
import { actorOf, type RequestContext as Ctx } from '../../http/context.js';
import { RUN_NOT_FOUND_MESSAGE } from '../../http/errors.js';
import { routerFor } from '../../http/orpc.js';
import { requireCursorPage } from '../../http/pagination.js';
import { statWorkspaceOutput } from '../../lib/outputs.js';
import { publishApprovalWake, publishUserEvent } from '../../queue/producer.js';
import { toApi as toApiSkill } from '../skills/api.js';
import { answerRunQuestion, authorizeRun, authorizeRunFeedback, RUN_MISSING, runListOpts } from './access.js';
import { recheckRunApproval } from './approval-policy.js';

const runs = repo.runs;
const os = routerFor(runsContract);
const auditRun = domainAudit('agent.run');

async function decide(c: Ctx, id: string, aprId: string, dec: 'approve' | 'deny') {
  const run = await authorizeRun(c, id, 'runs.approve');
  const actor = actorOf(c);
  const args = { runId: id, approvalId: aprId, businessId: actor, decision: dec };
  const res = await runs.decideToolApproval(c.db, args, recheckRunApproval(c.log, c.config.APP_SECRET_KEY));
  if (res.kind === 'not_found') notFound('approval');
  if (res.kind === 'conflict') fail('CONFLICT', '工具审批已失效、被拒绝或运行已结束，请刷新后重试');
  const { serverId, toolName, approvedAt, deniedAt } = res.approval;
  await publishApprovalWake(aprId);
  const warn = (err: unknown) =>
    c.log.warn({ err, runId: id, approvalId: aprId }, 'approval notification mark-read failed');
  await repo.notifications.markBySource(c.db, 'approval', `approval:${id}:${aprId}`).catch(warn);
  for (const target of new Set([actor, ...(run.initiatedBy ? [run.initiatedBy] : [])]))
    void publishUserEvent(target, { type: 'notification_unread' });
  await auditRun(c, dec === 'approve' ? 'approved' : 'denied', id, { approvalId: aprId, serverId, toolName });
  const ts = dec === 'approve' ? approvedAt : deniedAt;
  if (!ts) fail('CONFLICT', dec === 'approve' ? '工具审批未批准' : '工具审批未拒绝');
  return { serverId, toolName, waiting: res.waiting, ts };
}

export const runsRouter = os.router({
  list: os.list.handler(async ({ input: { query: q }, context: c }) =>
    requireCursorPage(await runs.listRuns(c.db, runListOpts(c, q, 'runs.read'))),
  ),
  detail: os.detail.handler(async ({ input: { params: p }, context: c }) => {
    await authorizeRun(c, p.id, 'runs.read');
    return (await runs.getRunDetail(c.db, p.id)) ?? notFound('run', RUN_MISSING);
  }),
  feedback: os.feedback.handler(async ({ input: { params: p }, context: c }) => {
    await authorizeRunFeedback(c, p.id, 'runs.read');
    return { items: await runs.listRunFeedback(c.db, p.id) };
  }),
  submitFeedback: os.submitFeedback.handler(async ({ input: i, context: c }) => {
    const b = i.body;
    const { run } = await authorizeRunFeedback(c, i.params.id, 'runs.feedback');
    if (run.status === 'queued' || run.status === 'running') fail('CONFLICT', '运行尚未结束，暂不能验收');
    const [messageId, outputPath] = [b.messageId ?? null, b.outputPath ?? null];
    if (messageId !== null && !(await runs.getRunMessage(c.db, run.id, messageId)))
      fail('INVALID_INPUT', '验收消息不属于该运行');
    let outputSha256: string | null = null;
    if (outputPath !== null) {
      const [slug, badMsg] = [await repo.agents.findAgentSlug(c.db, run.agentId), '验收成果不存在或不属于该运行'];
      if (slug === null) fail('INVALID_INPUT', badMsg);
      try {
        outputSha256 = (
          await statWorkspaceOutput(c, { slug, conversationId: run.conversationId, runId: run.id, path: outputPath })
        ).file.sha256;
      } catch (e) {
        if (isAppError(e) && (e.code === 'NOT_FOUND' || e.code === 'INVALID_INPUT')) fail('INVALID_INPUT', badMsg);
        throw e;
      }
    }
    const { decision, comment, reason } = b;
    const [rating, createdBy] = [b.rating ?? null, requireUser(c).businessId];
    const f1 = { conversationId: run.conversationId, runId: run.id, messageId, outputPath, outputSha256 };
    const row = await runs.createRunFeedback(c.db, { ...f1, decision, rating, comment, reason, createdBy });
    await auditRun(c, 'feedback', run.id, {
      feedbackId: row.id,
      decision,
      rating,
      hasMessage: messageId !== null,
      outputPath,
    });
    return row;
  }),
  approvals: os.approvals.handler(async ({ input: { params: p }, context: c }) => {
    await authorizeRun(c, p.id, 'runs.read');
    const now = Date.now();
    const rows = await runs.listApprovalRequests(c.db, p.id);
    return {
      items: rows.map((r) => ({ ...r, waiting: !r.approvedAt && !r.deniedAt && (r.expiresAt?.getTime() ?? 0) > now })),
    };
  }),
  approve: os.approve.handler(async ({ input: i, context: c }) => {
    const { ts: approvedAt, ...rest } = await decide(c, i.params.id, i.body.approvalId, 'approve');
    return { ...rest, approvedAt };
  }),
  deny: os.deny.handler(async ({ input: i, context: c }) => {
    const { ts: deniedAt, ...rest } = await decide(c, i.params.id, i.body.approvalId, 'deny');
    return { ...rest, deniedAt };
  }),
  skillDraft: os.skillDraft.handler(async ({ input: { params: p }, context: c }) => {
    await authorizeRun(c, p.id, 'runs.read');
    const d = (await runs.getRunDetail(c.db, p.id)) ?? fail('NOT_FOUND', RUN_NOT_FOUND_MESSAGE);
    if (await repo.chat.isConversationDataDomainRestricted(c.db, d.run.conversationId))
      fail('FORBIDDEN', '该会话包含受限数据域查询结果，禁止生成技能草稿');
    const steps = d.steps.map((s) =>
      s.kind === 'tool' ? { kind: 'tool' as const, name: s.name } : { kind: s.kind, text: s.text },
    );
    const draft = buildSkillDraft({ agentName: d.run.agentName ?? '专家', runId: d.run.id, steps });
    const row = await auditedMutation(
      c,
      {
        domain: 'skill.draft',
        action: 'created',
        target: (r: { id: string }) => r.id,
        input: (r: { slug: string; status: string }) => ({ fromRun: d.run.id, slug: r.slug, status: r.status }),
        conflict: { unique: '同名技能已存在，请先重命名或删除后重试' },
      },
      (tx) => repo.servers.createSkill(tx, { ...draft, ownerBusinessId: requireUser(c).businessId, status: 'draft' }),
    );
    return toApiSkill(row);
  }),
  questions: os.questions.handler(async ({ input: { params: p }, context: c }) => {
    await authorizeRun(c, p.id, 'runs.read');
    return { items: (await runs.listQuestions(c.db, p.id)).map(publicRunQuestion) };
  }),
  respondToQuestion: os.respondToQuestion.handler(async ({ input: i, context: c }) => {
    await authorizeRun(c, i.params.id, 'runs.questions.answer');
    return answerRunQuestion(c, i.params.id, i.params.requestId, i.body);
  }),
});
