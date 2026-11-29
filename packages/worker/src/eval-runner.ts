import { join } from 'node:path';
import { type Database, newId, repo } from '@agentport/db';
import { errorText, redactSecrets } from '@agentport/shared';
import type { Logger } from 'pino';
import { resolveAgentExecutionConfig } from './agent-snapshot.js';
import {
  closeEvalRunQueue,
  evalFailureDiagnostics,
  publicEvalFailureMessage,
  runOneEvalCase,
} from './eval-case-runner.js';
import { type GradeDeps, gradeCase, gradeTrajectory } from './eval-judge.js';
import { loadUserAgentAccess } from './runs/run-access.js';
import { resolveTmpDir } from './tmp.js';

export { closeEvalRunQueue, evalFailureDiagnostics, publicEvalFailureMessage };

const evalRepo = repo.evalRepo;
const LLM_JUDGE_OUTBOUND_POLICY_REASON =
  '该专家配置了出站内容策略，LLM 判分暂不可用，请改用 contains 判分';

export interface EvalJudgeConfig {
  knowledgeDir: string;
  evalJudgeModel?: string | undefined;
  summaryModel?: string | undefined;
  anthropicBaseUrl?: string | undefined;
}

export async function executeEvalRun(input: {
  db: Database;
  logger: Logger;
  redisUrl: string;
  evalRunId: string;
  judgeConfig?: EvalJudgeConfig;
}): Promise<void> {
  const { db, logger, redisUrl, evalRunId } = input;
  const gradeDeps: GradeDeps = {
    model: input.judgeConfig?.evalJudgeModel ?? input.judgeConfig?.summaryModel,
    knowledgeDir: input.judgeConfig?.knowledgeDir ?? join(resolveTmpDir(), 'agentport-eval-judge'),
    anthropicBaseUrl: input.judgeConfig?.anthropicBaseUrl,
  };

  const evalRun = await evalRepo.getEvalRun(db, evalRunId);
  if (evalRun?.status !== 'running') {
    logger.info({ evalRunId }, 'eval run no longer running, skipping');
    return;
  }
  const claimed = await evalRepo.claimEvalRun(db, evalRunId);
  if (!claimed) {
    const current = await evalRepo.getEvalRun(db, evalRunId);
    logger.info(
      { evalRunId },
      current?.status === 'running' && current.claimedAt !== null
        ? 'eval run already claimed by a live worker, skipping duplicate delivery'
        : 'eval run no longer running, skipping duplicate delivery',
    );
    return;
  }

  const { definition, effectiveAgent } = await resolveAgentExecutionConfig(db, {
    agentId: evalRun.agentId,
    agentVersion: evalRun.agentVersion,
    definitionSnapshot: evalRun.definitionSnapshot,
  });
  if ((await evalRepo.getEvalRun(db, evalRunId))?.status !== 'running') return;

  const { denial, grants } = await loadUserAgentAccess(db, {
    businessId: evalRun.createdBy,
    agentId: evalRun.agentId,
    permissions: ['agents.use', 'eval.execute'],
  });
  if (denial !== null) {
    await evalRepo.finishEvalRun(db, evalRunId, {
      status: 'failed',
      passed: 0,
      error: denial.message,
    });
    await repo.audit.writeAudit(db, logger, {
      actor: 'worker',
      actorKind: 'service',
      action: 'eval.denied',
      target: evalRunId,
      status: 'denied',
      input: { reason: denial.reason, businessId: evalRun.createdBy },
    });
    return;
  }
  const accessFilter = {
    businessId: evalRun.createdBy,
    scopes: [
      ...new Set(
        grants.filter((grant) => grant.permissionId === 'eval.read').map((grant) => grant.scope),
      ),
    ],
  };

  const cases =
    evalRun.caseSnapshot ?? (await evalRepo.listAllCases(db, accessFilter, evalRun.agentId));
  let passed = 0;
  let crashed: string | null = null;

  try {
    for (const testCase of cases) {
      if ((await evalRepo.getEvalRun(db, evalRunId))?.status !== 'running') break;
      let output = '';
      let ok = false;
      let judgeReason: string | null = null;
      let trajectory: { passed: boolean; reason: string | null } = { passed: true, reason: null };
      const runContext: { runId: string | null } = { runId: null };
      const runResult = await runOneEvalCase(
        db,
        redisUrl,
        logger,
        {
          agentId: evalRun.agentId,
          evalRunId,
          businessId: evalRun.createdBy,
          prompt: testCase.prompt,
          timeoutMs: effectiveAgent.timeoutMs,
          title: `eval: ${testCase.name}`.slice(0, 80),
          agentVersion: evalRun.agentVersion,
          definitionSnapshot: definition,
        },
        runContext,
      );
      if (runResult.ok) {
        output = runResult.output;
        trajectory = gradeTrajectory(testCase, runResult.actualTools);
        if ((await evalRepo.getEvalRun(db, evalRunId))?.status !== 'running') break;
        const outboundPolicies =
          testCase.judgeMode === 'llm'
            ? (await repo.security.listEnabledContentPolicies(db, evalRun.agentId)).filter(
                (policy) => policy.direction === 'outbound',
              )
            : [];
        if (outboundPolicies.length > 0) {
          judgeReason = LLM_JUDGE_OUTBOUND_POLICY_REASON;
        } else {
          try {
            const graded = await gradeCase(gradeDeps, {
              prompt: runResult.prompt,
              output,
              expectation: testCase.expectation,
              judgeMode: testCase.judgeMode,
            });
            ok = graded.passed;
            judgeReason = graded.reason;
          } catch (err) {
            judgeReason = `评判出错：${errorText(err)}`;
          }
        }
      } else {
        output = runResult.output;
      }
      ok = ok && trajectory.passed;
      if (!trajectory.passed) {
        judgeReason =
          judgeReason === null ? trajectory.reason : `${judgeReason}；${trajectory.reason}`;
      }
      if ((await evalRepo.getEvalRun(db, evalRunId))?.status !== 'running') break;

      await evalRepo.addResult(
        db,
        {
          id: newId('evalResult'),
          evalRunId,
          caseId: testCase.id,
          runId: runContext.runId,
          passed: ok,
          output,
          judgeReason: judgeReason === null ? null : redactSecrets(judgeReason),
          caseSnapshot: {
            id: testCase.id,
            name: testCase.name,
            prompt: testCase.prompt,
            expectation: testCase.expectation,
            judgeMode: testCase.judgeMode,
            ...(testCase.expectedTools == null ? {} : { expectedTools: testCase.expectedTools }),
            ...(testCase.forbiddenTools == null ? {} : { forbiddenTools: testCase.forbiddenTools }),
          },
        },
        { recordProgress: true },
      );
      if (ok) passed += 1;
    }
  } catch (err) {
    crashed = publicEvalFailureMessage(err);
    logger.error({ evalRunId, ...evalFailureDiagnostics(err) }, 'eval run crashed');
  }

  if ((await evalRepo.getEvalRun(db, evalRunId))?.status !== 'running') return;
  await evalRepo.finishEvalRun(db, evalRunId, {
    status: crashed === null && passed === cases.length ? 'succeeded' : 'failed',
    passed,
    error: crashed,
  });
}
