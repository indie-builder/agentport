import { repo } from '@agentport/db';
import { enqueueRunJob, failRunEnqueue } from '../runs/enqueue.js';
import { enforceContentPolicy, failContentApprovalRequired } from '../security/policy-gate.js';
import type { StartRunDependencies } from './access.js';

export async function replayExternalRun(
  deps: StartRunDependencies,
  businessId: string,
  run: repo.chat.AgentRun,
  request: repo.chat.ExternalRequest,
) {
  const replayed = (current: repo.chat.AgentRun) => ({
    runId: current.id,
    conversationId: current.conversationId,
    replayed: true as const,
  });
  const enqueueTarget = async (target: repo.chat.AgentRun, prompt: string) => {
    await enqueueRunJob(deps, {
      runId: target.id,
      agentId: target.agentId,
      conversationId: target.conversationId,
      prompt,
    });
    return replayed(target);
  };
  if (run.status === 'queued') {
    const prompt = await repo.chat.getRunUserMessageText(deps.db, run.id);
    if (prompt === null) failRunEnqueue();
    return enqueueTarget(run, prompt);
  }
  if (!repo.runPredicates.isNeverStartedFailure(run)) return replayed(run);
  const storedText = await repo.chat.getRunUserMessageText(deps.db, run.id);
  if (storedText === null) failRunEnqueue();
  const policyDecision = await enforceContentPolicy({
    db: deps.db,
    log: deps.log,
    requestId: deps.requestId,
    actor: run.initiatedBy ?? businessId,
    anthropicBaseUrl: deps.config.ANTHROPIC_BASE_URL,
    texts: [storedText],
    payload: ([text]) => ({
      data: text,
      binding: { runId: run.id, idempotencyKey: request.idempotencyKey, text },
    }),
    agentId: run.agentId,
    origin: 'external',
    sourceKind: 'run_prompt',
    sourceId: `external:${request.sourceKind}:${request.sourceId}:${request.idempotencyKey}`,
    runId: run.id,
  });
  if (policyDecision.approvalId !== null) {
    const approval = await repo.security.getPolicyApproval(deps.db, policyDecision.approvalId);
    if (approval?.status !== 'approved') {
      failContentApprovalRequired(policyDecision.approvalId, '审批后重试同一请求');
    }
  }
  const prompt = policyDecision.payload;
  if (
    await repo.chat.requeueInfraFailedRun(
      deps.db,
      run.id,
      prompt,
      policyDecision.approvalId ?? undefined,
    )
  ) {
    return enqueueTarget(run, prompt);
  }
  const latest = await repo.chat.getRun(deps.db, run.id);
  if (latest === null) failRunEnqueue();
  if (latest.status === 'queued') return enqueueTarget(latest, prompt);
  if (repo.runPredicates.isNeverStartedFailure(latest)) failRunEnqueue();
  return replayed(latest);
}
