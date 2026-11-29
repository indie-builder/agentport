import type { AgentSummary } from '../../../lib/api.js';
import {
  buildReviewTarget,
  type CreateMemoryReviewFormValues,
  formatTimeout,
  targetDisplay,
} from './review-shared.js';

export function ReviewSummaryStep({
  values,
  agents,
}: {
  values: CreateMemoryReviewFormValues;
  agents: AgentSummary[];
}) {
  const sourceAgent = agents.find((agent) => agent.id === values.sourceExpertId);
  const modelAgent = agents.find((agent) => agent.id === values.modelAgentId);
  const target = targetDisplay(buildReviewTarget(values), agents);

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h3 className="text-base font-medium text-fg">确认生成</h3>
        <p className="mt-0.5 text-sm text-muted-foreground">
          核对来源、写入目标与执行专家后再生成；生成结果仍需审核才会写入。
        </p>
      </div>
      <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-3 text-sm">
        <dt className="text-muted-foreground">来源专家</dt>
        <dd className="min-w-0 text-fg">
          {sourceAgent?.name ?? values.sourceExpertId}
          <ul className="mt-1 flex flex-col gap-1 text-muted-foreground">
            {values.sources.map((source) => (
              <li key={source.conversationId} className="break-words">
                {source.title || source.conversationId}
              </li>
            ))}
          </ul>
        </dd>

        <dt className="text-muted-foreground">写入目标</dt>
        <dd className="min-w-0 text-fg">
          {target.label}
          {target.detail ? (
            <span className="ml-1.5 text-muted-foreground">{target.detail}</span>
          ) : null}
          {target.shared ? (
            <p className="mt-1 text-xs text-muted-foreground">这是专家的共享目标，不是个人记忆。</p>
          ) : null}
        </dd>

        <dt className="text-muted-foreground">执行专家</dt>
        <dd className="min-w-0 text-fg">
          {modelAgent?.name ?? values.modelAgentId}
          {modelAgent?.model ? (
            <span className="ml-1.5 text-muted-foreground">{modelAgent.model}</span>
          ) : null}
          {modelAgent?.maxBudgetUsd === undefined ? null : (
            <span className="ml-1.5 text-muted-foreground">
              单次预算上限 ${modelAgent.maxBudgetUsd}
            </span>
          )}
          {modelAgent?.timeoutMs === undefined ? null : (
            <span className="ml-1.5 text-muted-foreground">
              超时 {formatTimeout(modelAgent.timeoutMs)}
            </span>
          )}
        </dd>

        <dt className="text-muted-foreground">可选要求</dt>
        <dd className="min-w-0 whitespace-pre-wrap text-fg">
          {values.instruction.trim() === '' ? '无' : values.instruction}
        </dd>
      </dl>
    </div>
  );
}
