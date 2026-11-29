import { channelsContract } from '@agentport/contract/channels';
import { repo } from '@agentport/db';
import { implement } from '@orpc/server';
import { requireUser } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { CHANNEL_MEMBER_MISSING_MESSAGE } from '../../http/errors.js';
import { serializeDates } from '../../http/route-helpers.js';
import { recheckRunApproval } from '../runs/approval-policy.js';
import { auditChannel, unwrapChannelResult } from './result.js';

const approvalsRepo = repo.channelApprovals;
const APPROVAL_NOT_FOUND = '审批请求不存在或不属于该频道';
const CONFLICT_MESSAGE = {
  decided: '该审批请求已被其他成员处理，请刷新后重试',
  decision_changed: '工具审批判定已变更，请让智能体重新发起',
  expired: '该审批请求已过期，请让智能体重新发起',
  run_inactive: '运行已结束或尚未开始，无法批准；请刷新运行状态',
} as const;
const DECISION_CONFIG = {
  approve: {
    action: 'agent.run.approved',
    forbidden: '当前频道角色无权批准该请求',
    warnLabel: 'approval notification mark-read failed',
    conflicts: CONFLICT_MESSAGE,
  },
  deny: {
    action: 'agent.run.denied',
    forbidden: '当前频道角色无权拒绝该请求',
    warnLabel: 'deny notification mark-read failed',
    conflicts: {
      ...CONFLICT_MESSAGE,
      run_inactive: '运行已结束或尚未开始，无法拒绝；请刷新运行状态',
    },
  },
} as const;

async function handleApprovalDecision(
  context: RequestContext,
  channelId: string,
  approvalId: string,
  mode: 'approve' | 'deny',
) {
  const cfg = DECISION_CONFIG[mode];
  const fn =
    mode === 'approve' ? approvalsRepo.approveChannelApproval : approvalsRepo.denyChannelApproval;
  const { approval } = unwrapChannelResult(
    await fn(
      context.db,
      { channelId, approvalId, businessId: requireUser(context).businessId },
      recheckRunApproval(context.log),
    ),
    {
      not_found: APPROVAL_NOT_FOUND,
      forbidden: cfg.forbidden,
      conflict: (r) => cfg.conflicts[r.reason],
    },
  );
  await repo.notifications
    .markBySource(context.db, 'approval', `channel-approval:${approval.id}`)
    .catch((err: unknown) => context.log.warn({ err, approvalId: approval.id }, cfg.warnLabel));
  await auditChannel(context, {
    action: cfg.action,
    target: approval.runId,
    input: { approvalId: approval.id, serverId: approval.serverId, toolName: approval.toolName },
  });
  return serializeDates(approval);
}

const os = implement(channelsContract).$context<RequestContext>();
export const channelsApprovalsRouter = {
  approvals: os.approvals.handler(async ({ input, context }) => {
    const { items } = unwrapChannelResult(
      await approvalsRepo.listChannelApprovals(context.db, {
        channelId: input.params.id,
        businessId: requireUser(context).businessId,
      }),
      { not_found: CHANNEL_MEMBER_MISSING_MESSAGE },
    );
    return { items: items.map(serializeDates) };
  }),
  approve: os.approve.handler(({ input, context }) =>
    handleApprovalDecision(context, input.params.id, input.params.approvalId, 'approve'),
  ),
  deny: os.deny.handler(({ input, context }) =>
    handleApprovalDecision(context, input.params.id, input.params.approvalId, 'deny'),
  ),
};
