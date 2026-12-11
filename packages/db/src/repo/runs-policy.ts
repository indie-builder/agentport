import { envProviderDestination, fail, providerRouteDestination } from '@agentport/core';

import type { Transaction } from '../client.js';
import { getModelProvider } from './platform.js';
import {
  consumePolicyApproval,
  getApprovedPolicyApprovalForConversation,
  getApprovedPolicyApprovalForRun,
  linkPolicyApprovalToRun,
  POLICY_APPROVAL_STALE_MESSAGE,
} from './security.js';

export async function consumeInstructionPolicyApproval(
  tx: Transaction,
  run: { id: string; conversationId: string; servedProviderId: string | null; providerId: string | null },
  i: { approvalId: string; fallbackDestination?: string | undefined },
): Promise<void> {
  let destination = (await getApprovedPolicyApprovalForConversation(tx, run.conversationId))?.destination ?? null;
  if (destination === null) {
    if (run.servedProviderId === null && run.providerId !== null) {
      fail('CONTENT_BLOCKED', '运行尚未开始使用模型供应商，请稍后重试');
    }
    const provider = run.servedProviderId === null ? null : await getModelProvider(tx, run.servedProviderId);
    if (run.servedProviderId !== null && provider === null) {
      fail('CONTENT_BLOCKED', '追加指令审批的目标与当前运行不一致');
    }
    destination =
      provider === null
        ? (i.fallbackDestination ?? providerRouteDestination(envProviderDestination()))
        : providerRouteDestination(provider);
  }
  const approvedRoute = await getApprovedPolicyApprovalForRun(tx, run.id);
  if (approvedRoute !== null && approvedRoute.destination !== destination) {
    fail('CONTENT_BLOCKED', '追加指令审批的目标与当前运行不一致');
  }
  const consumed = await consumePolicyApproval(tx, i.approvalId, destination);
  if (consumed === null || consumed.runId !== run.id) {
    fail('CONTENT_APPROVAL_REQUIRED', POLICY_APPROVAL_STALE_MESSAGE);
  }
  await linkPolicyApprovalToRun(tx, i.approvalId, run.id);
}
