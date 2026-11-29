import { runsContract } from '@agentport/contract/runs';
import { buildSkillDraft, fail, isAppError, notFound } from '@agentport/core';
import { repo } from '@agentport/db';
import { publicRunQuestion } from '@agentport/shared';
import { implement } from '@orpc/server';
import { accessFilter, auditOk, requireUser } from '../../http/access.js';
import { actorOf, type RequestContext } from '../../http/context.js';
import { isPgCode, RUN_NOT_FOUND_MESSAGE } from '../../http/errors.js';
import { cursorOption } from '../../http/pagination.js';
import { mapCursorPage, serializeDates } from '../../http/route-helpers.js';
import { readWorkspaceOutput } from '../../lib/outputs.js';
import { toSkillApi as toApiSkill } from '../skills/http.js';
import { recheckRunApproval } from './approval-policy.js';
import {
  answerRunQuestion,
  authorizeRun,
  authorizeRunFeedback,
  RUN_MISSING,
  toRunDetail,
  toRunItem,
} from './stream.js';

const runsRepo = repo.runs;

async function decideRunApproval(
  context: RequestContext,
  runId: string,
  approvalId: string,
  decision: 'approve' | 'deny',
) {
  await authorizeRun(context, runId, 'runs.approve');
  const result = await runsRepo.decideToolApproval(
    context.db,
    { runId, approvalId, businessId: actorOf(context), decision },
    recheckRunApproval(context.log),
  );
  if (result.kind === 'not_found') notFound('approval');
  if (result.kind === 'conflict')
    fail('CONFLICT', '工具审批已失效、被拒绝或运行已结束，请刷新后重试');
  const { serverId, toolName } = result.approval;
  await repo.notifications
    .markBySource(context.db, 'approval', `approval:${runId}:${approvalId}`)
    .catch((err: unknown) =>
      context.log.warn({ err, runId, approvalId }, 'approval notification mark-read failed'),
    );
  await auditOk(
    context,
    decision === 'approve' ? 'agent.run.approved' : 'agent.run.denied',
    runId,
    { approvalId, serverId, toolName },
  );
  return result;
}

const os = implement(runsContract).$context<RequestContext>();
export const runsRouter = os.router({
  list: os.list.handler(async ({ input: { query: q }, context }) =>
    mapCursorPage(
      await runsRepo.listRuns(context.db, {
        ...(q.agentId === undefined ? {} : { agentId: q.agentId }),
        ...(q.status === undefined ? {} : { status: q.status }),
        ...(q.trigger === undefined ? {} : { trigger: q.trigger }),
        ...(q.since === undefined ? {} : { since: new Date(q.since) }),
        ...cursorOption(q.cursor),
        limit: q.limit,
        access: accessFilter(context, 'runs.read'),
      }),
      toRunItem,
    ),
  ),
  detail: os.detail.handler(async ({ input, context }) => {
    await authorizeRun(context, input.params.id, 'runs.read');
    const detail = await runsRepo.getRunDetail(context.db, input.params.id);
    if (!detail) notFound('run', RUN_MISSING);
    return toRunDetail(detail);
  }),
  feedback: os.feedback.handler(async ({ input, context }) => {
    await authorizeRunFeedback(context, input.params.id, 'runs.read');
    return {
      items: (await repo.runFeedback.listRunFeedback(context.db, input.params.id)).map(
        serializeDates,
      ),
    };
  }),
  submitFeedback: os.submitFeedback.handler(async ({ input, context }) => {
    const { run } = await authorizeRunFeedback(context, input.params.id, 'runs.feedback');
    if (run.status === 'queued' || run.status === 'running')
      return fail('CONFLICT', '运行尚未结束，暂不能验收');
    const messageId = input.body.messageId ?? null;
    if (
      messageId !== null &&
      !(await repo.runFeedback.getRunMessage(context.db, run.id, messageId))
    ) {
      return fail('INVALID_INPUT', '验收消息不属于该运行');
    }
    const outputPath = input.body.outputPath ?? null;
    let outputSha256: string | null = null;
    if (outputPath !== null) {
      const slug = await repo.agents.findAgentSlug(context.db, run.agentId);
      if (slug === null) return fail('INVALID_INPUT', '验收成果不存在或不属于该运行');
      try {
        outputSha256 = (
          await readWorkspaceOutput(context, {
            slug,
            conversationId: run.conversationId,
            runId: run.id,
            path: outputPath,
          })
        ).file.sha256;
      } catch (error) {
        if (isAppError(error) && (error.code === 'NOT_FOUND' || error.code === 'INVALID_INPUT')) {
          return fail('INVALID_INPUT', '验收成果不存在或不属于该运行');
        }
        throw error;
      }
    }
    const row = await repo.runFeedback.createRunFeedback(context.db, {
      conversationId: run.conversationId,
      runId: run.id,
      messageId,
      outputPath,
      outputSha256,
      decision: input.body.decision,
      rating: input.body.rating ?? null,
      comment: input.body.comment,
      reason: input.body.reason,
      createdBy: requireUser(context).businessId,
    });
    await auditOk(context, 'agent.run.feedback', run.id, {
      feedbackId: row.id,
      decision: row.decision,
      rating: row.rating,
      hasMessage: messageId !== null,
      outputPath,
    });
    return serializeDates(row);
  }),
  approvals: os.approvals.handler(async ({ input, context }) => {
    await authorizeRun(context, input.params.id, 'runs.read');
    const now = Date.now();
    return {
      items: (await runsRepo.listApprovalRequests(context.db, input.params.id)).map((row) => ({
        ...serializeDates(row),
        waiting:
          row.approvedAt === null &&
          row.deniedAt === null &&
          row.expiresAt !== null &&
          row.expiresAt.getTime() > now,
      })),
    };
  }),
  approve: os.approve.handler(async ({ input, context }) => {
    const { approval, waiting } = await decideRunApproval(
      context,
      input.params.id,
      input.body.approvalId,
      'approve',
    );
    return {
      serverId: approval.serverId,
      toolName: approval.toolName,
      approvedAt: approval.approvedAt?.toISOString() ?? fail('CONFLICT', '工具审批未批准'),
      waiting,
    };
  }),
  deny: os.deny.handler(async ({ input, context }) => {
    const { approval, waiting } = await decideRunApproval(
      context,
      input.params.id,
      input.body.approvalId,
      'deny',
    );
    return {
      serverId: approval.serverId,
      toolName: approval.toolName,
      deniedAt: approval.deniedAt?.toISOString() ?? fail('CONFLICT', '工具审批未拒绝'),
      waiting,
    };
  }),
  skillDraft: os.skillDraft.handler(async ({ input, context }) => {
    await authorizeRun(context, input.params.id, 'runs.read');
    const detail = await runsRepo.getRunDetail(context.db, input.params.id);
    if (!detail) return fail('NOT_FOUND', RUN_NOT_FOUND_MESSAGE);
    const draft = buildSkillDraft({
      agentName: detail.run.agentName ?? '专家',
      runId: detail.run.id,
      steps: detail.steps.map((s) =>
        s.kind === 'tool'
          ? { kind: 'tool' as const, name: s.name }
          : { kind: s.kind, text: s.text },
      ),
    });
    try {
      const row = await repo.skills.createSkill(context.db, {
        ...draft,
        ownerBusinessId: requireUser(context).businessId,
        status: 'draft',
      });
      await auditOk(context, 'skill.draft.created', row.id, {
        fromRun: detail.run.id,
        slug: row.slug,
        status: row.status,
      });
      return toApiSkill(row);
    } catch (err) {
      if (isPgCode(err, '23505')) return fail('CONFLICT', '同名技能已存在，请先重命名或删除后重试');
      throw err;
    }
  }),
  questions: os.questions.handler(async ({ input, context }) => {
    await authorizeRun(context, input.params.id, 'runs.read');
    return {
      items: (await repo.questions.listQuestions(context.db, input.params.id)).map(
        publicRunQuestion,
      ),
    };
  }),
  respondToQuestion: os.respondToQuestion.handler(async ({ input, context }) => {
    await authorizeRun(context, input.params.id, 'runs.questions.answer');
    return answerRunQuestion(context, input.params.id, input.params.requestId, input.body);
  }),
});
