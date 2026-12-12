import type { PublicRunQuestion } from '@agentport/shared';
import { CircleAlert, ListChecks, LoaderCircle, Wrench } from 'lucide-react';
import { lazy, memo, type ReactNode, Suspense, useEffect, useState } from 'react';

import type { ApprovalRequest } from '../../../lib/api.js';
import { type ChatItem, toolFailed } from '../../../lib/chat-state.js';
import { cn } from '../../../lib/cn.js';
import { dataDomainPendingApprovalFromTool, dataDomainResultFromTool } from '../../../lib/data-domain-result.js';
import { formatDuration } from '../../../lib/format.js';
import { JsonBlock } from '../../code-block.js';
import { KnowledgeCitations, knowledgeHitsFromTool } from '../../knowledge/knowledge-citations.js';
import { RunQuestionCard } from '../../run/run-question.js';
import { Skeleton } from '../../ui/skeleton.js';
import * as T from '../../ui/trace.js';
import { ApprovalCard, type ApprovalOps } from './parts.js';

const DataDomainResultView = lazy(() =>
  import('./data-domain-result.js').then((m) => ({ default: m.DataDomainResultView })),
);
const DataDomainPendingApprovalCard = lazy(() =>
  import('./data-domain-result.js').then((m) => ({ default: m.DataDomainPendingApprovalCard })),
);

export type ToolItem = Extract<ChatItem, { kind: 'tool' }>;
export const NO_KIDS: ToolItem[] = [];
export type ToolCtx = {
  approvalHosts: ReadonlyMap<string, ApprovalRequest>;
  approvals?: ApprovalOps | undefined;
  questions?: ReadonlyMap<string, PublicRunQuestion> | undefined;
  liveRunId: string | null;
};

const toolRunning = (i: ToolItem) => i.result === undefined && i.startedAt !== undefined && i.endedAt === undefined;
const hasDataDomain = (i: ToolItem) =>
  dataDomainResultFromTool(i.name, i.result) !== null || dataDomainPendingApprovalFromTool(i.name, i.result) !== null;

function useAutoOpen(shouldOpen: boolean) {
  const [open, setOpen] = useState(shouldOpen);
  useEffect(() => setOpen(shouldOpen), [shouldOpen]);
  return [open, setOpen] as const;
}

function needsAttention(item: ToolItem, kids: ToolItem[], ctx: ToolCtx): boolean {
  return (
    ctx.approvalHosts.has(item.toolUseId) ||
    Boolean(ctx.questions?.get(item.toolUseId) ?? item.question) ||
    dataDomainPendingApprovalFromTool(item.name, item.result) !== null ||
    (item.result === undefined ? !toolRunning(item) : toolFailed(item.result)) ||
    kids.some((k) => needsAttention(k, NO_KIDS, ctx))
  );
}

export const foldableToolRoots = (items: ChatItem[], s: ReturnType<typeof buildStructure>, ctx: ToolCtx) =>
  items.filter(
    (i): i is ToolItem =>
      i.kind === 'tool' && !s.root.has(i.toolUseId) && !needsAttention(i, s.kids.get(i.toolUseId) ?? NO_KIDS, ctx),
  );

export const TurnTrace = memo(function TurnTrace({
  roots,
  kids,
  ctx,
  live,
}: {
  roots: ToolItem[];
  kids: ReadonlyMap<string, ToolItem[]>;
  ctx: ToolCtx;
  live: boolean;
}) {
  const anyOf = (fn: (i: ToolItem) => boolean) =>
    roots.some((r) => fn(r) || (kids.get(r.toolUseId) ?? NO_KIDS).some(fn));
  const anyRunning = anyOf(toolRunning);
  const [open, setOpen] = useAutoOpen(live || anyRunning || anyOf(hasDataDomain));
  return (
    <T.Trace>
      <T.TraceCollapsible open={open} onOpenChange={setOpen}>
        <T.TraceCollapsibleTrigger>
          <T.TraceLine status={anyRunning ? 'running' : undefined}>
            <T.TraceIcon>
              {anyRunning ? (
                <span className="quiet-dots" aria-hidden="true">
                  <span />
                  <span />
                  <span />
                </span>
              ) : (
                <ListChecks />
              )}
            </T.TraceIcon>
            <T.TraceTitle>执行过程</T.TraceTitle>
            <T.TraceDescription>{anyRunning ? '运行中' : '已完成'}</T.TraceDescription>
          </T.TraceLine>
        </T.TraceCollapsibleTrigger>
        <T.TraceCollapsibleContent>
          <div className="flex flex-col gap-1">
            {roots.map((r) => (
              <ToolGroup key={r.toolUseId} tool={r} kids={kids.get(r.toolUseId) ?? NO_KIDS} ctx={ctx} />
            ))}
          </div>
        </T.TraceCollapsibleContent>
      </T.TraceCollapsible>
    </T.Trace>
  );
});

export const ToolGroup = memo(function ToolGroup({
  tool,
  kids,
  ctx,
}: {
  tool: ToolItem;
  kids: ToolItem[];
  ctx: ToolCtx;
}) {
  return (
    <>
      {[tool, ...kids].map((item, i) => {
        const approval = ctx.approvalHosts.get(item.toolUseId);
        const q = ctx.questions?.get(item.toolUseId) ?? item.question;
        return (
          <div key={i === 0 ? item.toolUseId : `${item.toolUseId}-child`} className="flex flex-col gap-1.5">
            {q ? (
              <RunQuestionCard
                key={q.requestId}
                question={q}
                live={ctx.liveRunId !== null && q.runId === ctx.liveRunId}
              />
            ) : (
              <ToolRow
                item={item}
                nested={i > 0 || item.parentToolUseId !== undefined}
                childCount={i === 0 ? kids.length : 0}
              />
            )}
            {approval && ctx.approvals && <ApprovalCard item={approval} ops={ctx.approvals} />}
          </div>
        );
      })}
    </>
  );
});

export function assignApprovals(tools: ToolItem[], approvals: ApprovalRequest[]) {
  const hosts = new Map<string, ApprovalRequest>();
  for (const a of approvals) {
    const cands = tools.filter((t) =>
      a.serverName
        ? t.name === `mcp__${a.serverName}__${a.toolName}`
        : t.name === a.toolName || t.name.endsWith(`__${a.toolName}`),
    );
    const awaiting = cands.filter((t) => t.result === undefined);
    const host = cands.length === 1 ? cands[0] : awaiting.length === 1 ? awaiting[0] : undefined;
    if (host) hosts.set(host.toolUseId, a);
  }
  return hosts;
}

export function stableTools(items: ChatItem[], prev: ToolItem[]) {
  const tools = items.filter((i): i is ToolItem => i.kind === 'tool');
  return tools.length !== prev.length || tools.some((t, i) => t !== prev[i]) ? tools : prev;
}

export function buildStructure(tools: ToolItem[]) {
  const byId = new Map(tools.map((t) => [t.toolUseId, t]));
  const root = new Map<string, string>();
  const kids = new Map<string, ToolItem[]>();
  for (const item of tools) {
    if (!item.parentToolUseId) continue;
    let node = byId.get(item.parentToolUseId);
    for (let d = 0; node?.parentToolUseId && d < 8; d += 1) {
      const up = byId.get(node.parentToolUseId);
      if (!up) break;
      node = up;
    }
    if (!node) continue;
    root.set(item.toolUseId, node.toolUseId);
    kids.set(node.toolUseId, [...(kids.get(node.toolUseId) ?? []), item]);
  }
  return { root, kids };
}

const Sec = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="min-w-0">
    <div className="mb-1 text-2xs uppercase tracking-label text-muted-foreground">{label}</div>
    {children}
  </div>
);

const ToolRow = memo(function ToolRow({
  item,
  nested,
  childCount,
}: {
  item: ToolItem;
  nested: boolean;
  childCount: number;
}) {
  const running = toolRunning(item);
  const missing = !running && item.result === undefined;
  const failed = toolFailed(item.result);
  const cited = knowledgeHitsFromTool(item.name, item.result)?.length ?? 0;
  const dd = dataDomainResultFromTool(item.name, item.result);
  const ddApproval = dataDomainPendingApprovalFromTool(item.name, item.result);
  const [open, setOpen] = useAutoOpen(running || dd !== null || ddApproval !== null);
  const dur = item.startedAt !== undefined && item.endedAt !== undefined ? item.endedAt - item.startedAt : undefined;
  const desc = [
    running ? '运行中' : missing ? '未收到结果' : failed ? '失败' : ddApproval ? '等待审批' : '完成',
    dur !== undefined && formatDuration(dur),
    dd && `${dd.rowCount} 行`,
    cited > 0 && `${cited} 来源`,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <T.TraceCollapsible open={open} onOpenChange={setOpen} className={cn('min-w-0', nested && 'ml-4')}>
      <T.TraceCollapsibleTrigger>
        <T.TraceLine status={running ? 'running' : missing ? 'pending' : failed ? 'error' : undefined}>
          <T.TraceIcon>
            {running ? <LoaderCircle className="animate-spin" /> : missing || failed ? <CircleAlert /> : <Wrench />}
          </T.TraceIcon>
          <T.TraceTitle variant="mono">{item.name}</T.TraceTitle>
          <T.TraceDescription>{desc}</T.TraceDescription>
        </T.TraceLine>
      </T.TraceCollapsibleTrigger>
      <T.TraceCollapsibleContent>
        <div className="flex flex-col gap-2">
          {childCount > 0 && <p className="text-xs text-muted-foreground">子智能体 · {childCount} 次调用</p>}
          <Sec label="参数">
            {item.input !== undefined ? (
              <JsonBlock value={item.input} maxHeight="16rem" />
            ) : (
              <p className="text-2xs text-muted-foreground">{running ? '等待参数…' : '未收到参数'}</p>
            )}
          </Sec>
          <Sec label="结果">
            {item.result === undefined ? (
              <p className="text-2xs text-muted-foreground">{running ? '等待结果…' : '未收到结果'}</p>
            ) : ddApproval || dd ? (
              <Suspense fallback={<Skeleton className="h-16 w-full" />}>
                {ddApproval ? (
                  <DataDomainPendingApprovalCard approval={ddApproval} />
                ) : (
                  <DataDomainResultView result={dd as NonNullable<typeof dd>} />
                )}
              </Suspense>
            ) : (
              <>
                <JsonBlock value={item.result} maxHeight="20rem" />
                <div className="mt-2">
                  <KnowledgeCitations name={item.name} result={item.result} />
                </div>
              </>
            )}
          </Sec>
        </div>
      </T.TraceCollapsibleContent>
    </T.TraceCollapsible>
  );
});
