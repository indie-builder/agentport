import type { PublicRunQuestion } from '@agentport/shared';
import { Bot, CircleAlert, MousePointerClick, User, Wrench } from 'lucide-react';
import { useState } from 'react';
import type { RunStatus, RunStep } from '../../lib/api.js';
import { questionFromContent } from '../../lib/chat-state.js';
import { formatDateTime, runStatusLabel, shortId } from '../../lib/format.js';
import { CodeBlock, CollapsibleText, prettyJson } from '../code-block.js';
import { CopyButton } from '../copy-button.js';
import { EmptyState } from '../states.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs.js';
import { RunQuestionCard } from './run-question.js';

const stepIcons = { user: User, assistant: Bot, tool: Wrench } as const;
export const stepName = (s: RunStep) =>
  s.kind === 'tool' ? (s.name ?? '未知工具') : s.kind === 'user' ? '用户消息' : '助手回复';

export function questionForStep(
  s: RunStep,
  byId: ReadonlyMap<string, PublicRunQuestion>,
  live: boolean,
) {
  if (s.kind !== 'tool') return undefined;
  const snap = s.question ?? questionFromContent(s.content) ?? questionFromContent(s.result);
  const cur = s.toolUseId === null ? undefined : byId.get(s.toolUseId);
  return live ? (cur ?? snap) : (snap ?? cur);
}

export const StepRowContent = ({
  num,
  step,
  meta,
  metaTitle,
  dimNonTool,
}: {
  num: number;
  step: RunStep;
  meta: string;
  metaTitle?: string;
  dimNonTool?: boolean;
}) => {
  const Icon = stepIcons[step.kind];
  return (
    <>
      <span className={`w-5 shrink-0 text-end ${MONO_CLS}`}>{num}</span>
      <Icon aria-hidden="true" className="shrink-0 text-muted-foreground" />
      <span
        className={`min-w-0 flex-1 truncate font-mono text-xs ${dimNonTool && step.kind !== 'tool' ? 'text-muted-foreground' : 'text-fg'}`}
      >
        {stepName(step)}
      </span>
      <span className={`shrink-0 ${MONO_CLS}`} title={metaTitle}>
        {meta}
      </span>
    </>
  );
};

export const RunErrorAlert = ({ status, error }: { status: RunStatus; error: string }) => (
  <div
    role="alert"
    className="flex items-start gap-2.5 rounded-item border border-line bg-danger-soft px-3.5 py-3"
  >
    <CircleAlert className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden="true" />
    <div className="min-w-0 flex-1">
      <div className="text-sm font-medium text-fg">运行{runStatusLabel[status]}</div>
      <pre className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere] font-mono text-xs leading-5 text-muted-foreground">
        {error}
      </pre>
    </div>
    <CopyButton value={error} label="复制错误" />
  </div>
);

function ToolStepTabs({ input, output }: { input: unknown; output: unknown }) {
  const [tab, setTab] = useState<'input' | 'output'>(() => (output !== null ? 'output' : 'input'));
  const val = tab === 'input' ? input : output;
  const body = (d: unknown, empty: string) =>
    d !== null ? (
      <CodeBlock code={prettyJson(d)} json maxHeight="28rem" />
    ) : (
      <p className="text-xs text-muted-foreground">{empty}</p>
    );
  return (
    <Tabs<'input' | 'output'> value={tab} onValueChange={setTab} className="gap-3">
      <div className="flex items-center justify-between gap-2">
        <TabsList aria-label="工具调用数据">
          <TabsTrigger value="input">参数</TabsTrigger>
          <TabsTrigger value="output">结果</TabsTrigger>
        </TabsList>
        {val !== null && (
          <CopyButton value={prettyJson(val)} label={tab === 'input' ? '复制参数' : '复制结果'} />
        )}
      </div>
      <TabsContent value="input">{body(input, '无参数。')}</TabsContent>
      <TabsContent value="output">
        {body(output, '没有结果：可能等待批准、被拒绝，或运行在返回前结束。')}
      </TabsContent>
    </Tabs>
  );
}

const TAG_CLS = 'rounded-tag bg-chip px-1.5 py-0.5 text-2xs text-muted-foreground';
const MONO_CLS = 'font-mono text-2xs tabular-nums text-muted-foreground';

export function StepInspector(p: {
  step: RunStep | undefined;
  index: number;
  question?: PublicRunQuestion | undefined;
  live: boolean;
}) {
  if (!p.step)
    return (
      <EmptyState
        variant="idle"
        scale="panel"
        icon={<MousePointerClick className="size-5" aria-hidden="true" />}
        title="选择左侧步骤查看参数与输出"
      />
    );
  const s = p.step;
  const isTool = s.kind === 'tool';
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-line pb-3">
        <span className={MONO_CLS}>#{p.index + 1}</span>
        <span className="min-w-0 break-all font-mono text-xs text-fg">{stepName(s)}</span>
        <span className={MONO_CLS}>事件时间 {formatDateTime(s.at)}</span>
        {isTool && s.parentToolUseId !== null && <span className={TAG_CLS}>子智能体内部调用</span>}
        {isTool && s.toolUseId && (
          <span className={`${TAG_CLS} font-mono`} title={s.toolUseId}>
            {shortId(s.toolUseId)}
          </span>
        )}
      </div>
      {p.question && (
        <RunQuestionCard key={p.question.requestId} question={p.question} live={p.live} />
      )}
      {isTool ? (
        <ToolStepTabs
          key={`${p.index}:${s.at}:${s.toolUseId ?? s.name ?? ''}`}
          input={s.content ?? null}
          output={s.result ?? null}
        />
      ) : (
        <CollapsibleText
          text={s.text}
          className="whitespace-pre-wrap [overflow-wrap:anywhere] text-md text-fg"
        />
      )}
    </div>
  );
}
