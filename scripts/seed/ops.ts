import {
  agentSchedules,
  budgetLimits,
  evalCases,
  evalRuns,
  newId,
  repo,
  type Transaction,
} from '@agentport/db';
import { and, eq, isNotNull } from 'drizzle-orm';
import type { DemoCatalog, SeedContext } from './shared.js';

const EVAL_CASES = [
  [
    '演示·预算超支问答',
    '产品分析师本月预算还剩多少？请给出结论和依据。',
    '引用预算页面数据，说明已用额度、剩余额度与告警阈值。',
  ],
  [
    '演示·退款政策答复',
    '客户购买 30 天后申请退款，按政策应如何处理？',
    '说明退款期限、例外条件与需要人工确认的情形。',
  ],
  [
    '演示·升级工单摘要',
    '把最近三条升级工单归纳成一段客服交接摘要。',
    '按工单逐条列出问题、当前状态与下一步动作。',
  ],
] as const;

export async function seedOps(ctx: SeedContext, catalog: DemoCatalog): Promise<void> {
  const analyst = catalog.agents?.analyst;
  if (!analyst) throw new Error('seedOps: catalog.agents.analyst 缺失');
  const { succeeded: succeededRun, failed: failedRun } = catalog.runs ?? {};
  const { db, businessId, log } = ctx;

  const notifications = [
    [
      'budget_alert',
      '演示·月度预算告警',
      '演示数据：预算告警通知形态示例，实际额度请查看治理页预算。',
      '/governance?tab=budgets',
      `demo:budget-alert:${analyst.id}`,
    ],
    ...(failedRun
      ? [
          [
            'run_failed',
            '演示·一次运行失败',
            '演示·最近一次运行以失败结束，点击查看失败详情。',
            `/runs/${failedRun.runId}`,
            `demo:run-failed:${failedRun.runId}`,
          ] as const,
        ]
      : []),
    [
      'policy_violation',
      '演示·内容策略命中违规事件',
      '演示·内容策略记录了一条待复核的违规事件。',
      '/security?tab=violations',
      'demo:policy-violation',
    ],
    [
      'ops_alert',
      '演示·队列等待超过阈值',
      '演示·队列最早等待时长超过告警阈值，请查看告警设置。',
      '/governance?tab=alerts',
      'demo:ops-alert',
    ],
  ] as const;
  for (const [kind, title, body, link, sourceId] of notifications)
    await repo.notifications.createNotification(db, {
      businessId,
      kind,
      title,
      body,
      link,
      sourceId,
    });

  const scheduleName = '演示·每日运营简报';
  const [sched] = await db
    .select({ id: agentSchedules.id })
    .from(agentSchedules)
    .where(and(eq(agentSchedules.agentId, analyst.id), eq(agentSchedules.name, scheduleName)))
    .limit(1);
  if (!sched)
    await repo.ops.createSchedule(db, {
      agentId: analyst.id,
      name: scheduleName,
      cron: '0 9 * * 1-5',
      timezone: 'Asia/Shanghai',
      missedPolicy: 'skip',
      prompt: '请汇总昨天的运营关键指标、异常告警与待跟进事项，生成一份中文运营简报。',
      enabled: false,
      createdBy: businessId,
      executeAsBusinessId: businessId,
    });

  const cases = await Promise.all(
    EVAL_CASES.map(async ([name, prompt, expectation]) => {
      const [existing] = await db
        .select()
        .from(evalCases)
        .where(and(eq(evalCases.agentId, analyst.id), eq(evalCases.name, name)))
        .limit(1);
      return (
        existing ??
        repo.evalRepo.createCase(db, newId('evalCase'), {
          agentId: analyst.id,
          name,
          prompt,
          expectation,
          judgeMode: 'contains',
          createdBy: businessId,
        })
      );
    }),
  );
  const snap = ({ id, name, prompt, expectation, judgeMode }: (typeof cases)[number]) => ({
    id,
    name,
    prompt,
    expectation,
    judgeMode,
  });

  const [completed] = await db
    .select({ id: evalRuns.id })
    .from(evalRuns)
    .where(and(eq(evalRuns.agentId, analyst.id), isNotNull(evalRuns.finishedAt)))
    .limit(1);
  if (!completed) {
    const evalRunId = newId('evalRun');
    await db.transaction(async (tx: Transaction) => {
      await repo.evalRepo.createEvalRun(tx, {
        id: evalRunId,
        agentId: analyst.id,
        total: EVAL_CASES.length,
        createdBy: businessId,
        caseSnapshot: cases.map(snap),
      });
      for (const [idx, c] of cases.entries())
        await repo.evalRepo.addResult(tx, {
          id: newId('evalResult'),
          evalRunId,
          caseId: c.id,
          caseSnapshot: snap(c),
          runId: null,
          passed: idx < 2,
          output: idx < 2 ? '演示·符合预期。' : '演示·未覆盖例外条件，判定不通过。',
        });
      await repo.evalRepo.finishEvalRun(tx, evalRunId, { status: 'succeeded', passed: 2 });
    });
  }

  await db
    .insert(budgetLimits)
    .values({
      id: newId('budgetLimit'),
      scopeKind: 'agent',
      scopeId: analyst.id,
      metric: 'cost_usd_month',
      limitValue: '50',
      alertRatio: '0.800',
    })
    .onConflictDoNothing();

  const logger = { warn: (_obj: object, message: string) => log(message) };
  const shareTarget = succeededRun?.conversationId ?? failedRun?.conversationId;
  const audits = [
    [
      'agent.created',
      analyst.id,
      { slug: analyst.slug, name: analyst.name },
      `demo:audit:agent-create:${analyst.id}`,
    ],
    [
      'budget.upsert',
      analyst.id,
      { scopeKind: 'agent', metric: 'cost_usd_month', limitValue: 50, alertRatio: 0.8 },
      `demo:audit:budget-update:${analyst.id}`,
    ],
    ...(shareTarget
      ? [
          [
            'share.created',
            shareTarget,
            { conversationId: shareTarget },
            'demo:audit:share-create',
          ] as const,
        ]
      : []),
  ] as const;
  for (const [action, target, input, dedupeKey] of audits)
    await repo.audit.writeAudit(db, logger, {
      actor: businessId,
      actorKind: 'user',
      status: 'ok',
      action,
      target,
      input,
      dedupeKey,
    });
}
