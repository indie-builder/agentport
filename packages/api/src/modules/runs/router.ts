import { runsContract } from '@agentport/contract/runs';
import { buildSkillDraft, fail, isAppError, notFound } from '@agentport/core';
import { repo } from '@agentport/db';
import { publicRunQuestion } from '@agentport/shared';

import { requireUser } from '../../http/access.js';
import { domainAudit } from '../../http/audit.js';
import { actorOf, type RequestContext as Ctx } from '../../http/context.js';
import { rethrowConflict, RUN_NOT_FOUND_MESSAGE } from '../../http/errors.js';
import { routerFor } from '../../http/orpc.js';
import { isoPage } from '../../http/pagination.js';
import { isoDates } from '../../lib/iso.js';
import { readWorkspaceOutput } from '../../lib/outputs.js';
import { toApi as toApiSkill } from '../skills/api.js';
import { authorizeRun, authorizeRunFeedback, RUN_MISSING, runListOpts } from './access.js';
import { recheckRunApproval } from './approval-policy.js';
import { toRunDetail } from './events.js';
import { answerRunQuestion } from './questions.js';

const runs = repo.runs;
const os = routerFor(runsContract);
const [auditRun, auditSkill] = [domainAudit('agent.run'), domainAudit('skill.draft')];

async function decide(c: Ctx, id: string, aprId: string, dec: 'approve' | 'deny') {
  await authorizeRun(c, id, 'runs.approve');
  const args = { runId: id, approvalId: aprId, businessId: actorOf(c), decision: dec };
  const res = await runs.decideToolApproval(c.db, args, recheckRunApproval(c.log, c.config.APP_SECRET_KEY));
  if (res.kind === 'not_found') notFound('approval');
  if (res.kind === 'conflict') fail('CONFLICT', '工具审批已失效、被拒绝或运行已结束，请刷新后重试');
  const { serverId, toolName, approvedAt, deniedAt } = res.approval;
  const warn = (err: unknown) =>
    c.log.warn({ err, runId: id, approvalId: aprId }, 'approval notification mark-read failed');
  await repo.notifications.markBySource(c.db, 'approval', `approval:${id}:${aprId}`).catch(warn);
  await auditRun(c, dec === 'approve' ? 'approved' : 'denied', id, {
    approvalId: aprId,
    serverId,
    toolName,
  });
  const ts = (dec === 'approve' ? approvedAt : deniedAt)?.toISOString();
  if (!ts) fail('CONFLICT', dec === 'approve' ? '工具审批未批准' : '工具审批未拒绝');
  return { serverId, toolName, waiting: res.waiting, ts };
}

export const runsRouter = os.router({
  list: os.list.handler(async ({ input: { query: q }, context: c }) =>
    isoPage(await runs.listRuns(c.db, runListOpts(c, q, 'runs.read'))),
  ),
  detail: os.detail.handler(async ({ input: { params: p }, context: c }) => {
    await authorizeRun(c, p.id, 'runs.read');
    const d = await runs.getRunDetail(c.db, p.id);
    if (!d) notFound('run', RUN_MISSING);
    return toRunDetail(d);
  }),
  feedback: os.feedback.handler(async ({ input: { params: p }, context: c }) => {
    await authorizeRunFeedback(c, p.id, 'runs.read');
    return { items: (await runs.listRunFeedback(c.db, p.id)).map((r) => isoDates(r)) };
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
      const slug = await repo.agents.findAgentSlug(c.db, run.agentId);
      const badMsg = '验收成果不存在或不属于该运行';
      if (slug === null) fail('INVALID_INPUT', badMsg);
      try {
        const o = { slug, conversationId: run.conversationId, runId: run.id, path: outputPath };
        outputSha256 = (await readWorkspaceOutput(c, o)).file.sha256;
      } catch (e) {
        if (isAppError(e) && (e.code === 'NOT_FOUND' || e.code === 'INVALID_INPUT')) fail('INVALID_INPUT', badMsg);
        throw e;
      }
    }
    const { decision, comment, reason } = b;
    const [rating, createdBy] = [b.rating ?? null, requireUser(c).businessId];
    const { conversationId, id: runId } = run;
    const f1 = { conversationId, runId, messageId, outputPath, outputSha256 };
    const f2 = { decision, rating, comment, reason, createdBy };
    const row = await runs.createRunFeedback(c.db, { ...f1, ...f2 });
    const aud = {
      feedbackId: row.id,
      decision,
      rating,
      hasMessage: messageId !== null,
      outputPath,
    };
    await auditRun(c, 'feedback', runId, aud);
    return isoDates(row);
  }),
  approvals: os.approvals.handler(async ({ input: { params: p }, context: c }) => {
    await authorizeRun(c, p.id, 'runs.read');
    const now = Date.now();
    const rows = await runs.listApprovalRequests(c.db, p.id);
    const items = rows.map((r) =>
      isoDates(r, { waiting: !r.approvedAt && !r.deniedAt && (r.expiresAt?.getTime() ?? 0) > now }),
    );
    return { items };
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
    const d = await runs.getRunDetail(c.db, p.id);
    if (!d) fail('NOT_FOUND', RUN_NOT_FOUND_MESSAGE);
    if (await repo.chat.isConversationDataDomainRestricted(c.db, d.run.conversationId)) {
      fail('FORBIDDEN', '该会话包含受限数据域查询结果，禁止生成技能草稿');
    }
    const steps = d.steps.map((s) =>
      s.kind === 'tool' ? { kind: 'tool' as const, name: s.name } : { kind: s.kind, text: s.text },
    );
    const runId = d.run.id;
    const draft = buildSkillDraft({ agentName: d.run.agentName ?? '专家', runId, steps });
    try {
      const ownerBusinessId = requireUser(c).businessId;
      const row = await repo.servers.createSkill(c.db, {
        ...draft,
        ownerBusinessId,
        status: 'draft' as const,
      });
      await auditSkill(c, 'created', row.id, {
        fromRun: runId,
        slug: row.slug,
        status: row.status,
      });
      return toApiSkill(row);
    } catch (err) {
      rethrowConflict(err, '同名技能已存在，请先重命名或删除后重试');
    }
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
