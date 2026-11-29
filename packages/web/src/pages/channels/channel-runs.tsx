import { CHANNEL_MAX_WAKE_AGENTS, channelHandoffInputSchema } from '@agentport/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  ArrowRightLeft,
  CircleAlert,
  CircleStop,
  Download,
  FileOutput,
  FileText,
  Megaphone,
  ShieldAlert,
  SquareArrowOutUpRight,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { CopyButton } from '../../components/copy-button.js';
import { FormDialog, RhfSelect, RhfTextarea } from '../../components/form-fields.js';
import { DetailSheet, ListStateBoundary } from '../../components/list-scaffold.js';
import { OutputFilePreview } from '../../components/media/output-preview.js';
import { Metric } from '../../components/metric-label.js';
import { RunFeedbackPanel } from '../../components/run/run-feedback.js';
import { RunQuestionCard } from '../../components/run/run-question.js';
import { RunStatusBadge } from '../../components/run/run-status-badge.js';
import { StepInspector, stepName } from '../../components/run/run-steps.js';
import { EmptyState, ErrorState } from '../../components/states.js';
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '../../components/ui/accordion.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import { can } from '../../lib/access.js';
import { api, type ChannelApproval } from '../../lib/api.js';
import {
  formatBytes,
  formatCost,
  formatDateTime,
  formatDuration,
  formatTokens,
  runStatusLabel,
  shortId,
} from '../../lib/format.js';
import { outputPreviewKind } from '../../lib/output-preview.js';
import {
  channelKeys,
  meQuery,
  type useApproveChannelApproval,
  useChannelHandoff,
  useChannelRunDetail,
  useChannelRunOutputBlob,
  useChannelRunOutputContent,
  useChannelRunOutputs,
  useChannelRunQuestions,
  type useDenyChannelApproval,
  useRespondToChannelQuestion,
  type useStopChannelRun,
} from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

const handoffSchema = z.object({
  targetAgentId: z.string().min(1, '请选择目标智能体'),
  note: channelHandoffInputSchema.shape.note,
});

const formatArg = (v: unknown): string =>
  typeof v === 'string'
    ? v === ''
      ? '""'
      : v
    : v === null || typeof v !== 'object'
      ? String(v)
      : JSON.stringify(v);

export function NotifyAllBar({
  autoWakeCount,
  notifyAll,
  wakeLimitExceeded,
  notifyLimitExceeded,
  notifyTargetCount,
  onToggle,
}: {
  autoWakeCount: number;
  notifyAll: boolean;
  wakeLimitExceeded: boolean;
  notifyLimitExceeded: boolean;
  notifyTargetCount: number;
  onToggle: () => void;
}) {
  return (
    <div className="mx-auto flex w-full max-w-220 shrink-0 flex-wrap items-center gap-2 px-6">
      <Button
        variant={notifyAll ? 'secondary' : 'outline'}
        size="sm"
        aria-pressed={notifyAll}
        disabled={wakeLimitExceeded}
        onClick={onToggle}
      >
        <Megaphone aria-hidden="true" />
        通知全部（{autoWakeCount}）
      </Button>
      {wakeLimitExceeded ? (
        <span className="text-xs text-warning">
          超过单次上限 {CHANNEL_MAX_WAKE_AGENTS} 个，请在频道设置中调整
        </span>
      ) : notifyAll && notifyLimitExceeded ? (
        <span className="text-xs text-warning">
          将唤醒 {notifyTargetCount} 个，超过单次上限 {CHANNEL_MAX_WAKE_AGENTS} 个
        </span>
      ) : notifyAll ? (
        <span className="text-xs text-muted-foreground">将唤醒 {notifyTargetCount} 个智能体</span>
      ) : null}
    </div>
  );
}

export function ChannelRunControls({
  channelId,
  runId,
  active,
  canStop,
  canApprove,
  canAnswer,
  canHandoff,
  approvals,
  stop,
  approve,
  deny,
  onOpenRun,
  onHandoff,
}: {
  channelId: string;
  runId: string;
  active: boolean;
  canStop: boolean;
  canApprove: boolean;
  canAnswer: boolean;
  canHandoff: boolean;
  approvals: readonly ChannelApproval[];
  stop: ReturnType<typeof useStopChannelRun>;
  approve: ReturnType<typeof useApproveChannelApproval>;
  deny: ReturnType<typeof useDenyChannelApproval>;
  onOpenRun: (runId: string) => void;
  onHandoff: () => void;
}) {
  const pendingApprovals = approvals.filter((a) => a.runId === runId);

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          aria-label={`查看运行 ${shortId(runId)}`}
          onClick={() => onOpenRun(runId)}
        >
          <SquareArrowOutUpRight aria-hidden="true" />
          查看运行
        </Button>
        {canHandoff ? (
          <Button variant="outline" size="sm" onClick={onHandoff}>
            <ArrowRightLeft aria-hidden="true" />
            交接
          </Button>
        ) : null}
        {active && canStop ? (
          <Button
            variant="outline"
            size="sm"
            disabled={stop.isPending && stop.variables === runId}
            aria-busy={stop.isPending && stop.variables === runId}
            onClick={() => stop.mutate(runId, { onError: toastError })}
          >
            <CircleStop aria-hidden="true" />
            停止
          </Button>
        ) : null}
        {pendingApprovals.map((approval) => {
          const isPending = active && approval.approvedAt === null;
          const deciding =
            (approve.isPending && approve.variables === approval.id) ||
            (deny.isPending && deny.variables === approval.id);
          const argEntries = approval.argumentsSummary
            ? Object.entries(approval.argumentsSummary)
            : [];
          const server = approval.serverName ?? approval.serverId;
          const confirmTarget = `${server} / ${approval.toolName}`;
          return (
            <div
              key={approval.id}
              data-hover="shadow"
              className="cds-card-surface flex min-w-0 flex-wrap items-center gap-2 rounded-card bg-surface px-3 py-2 text-sm"
            >
              <ShieldAlert className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
              {isPending ? (
                <span className="shrink-0 rounded-full bg-warning-soft px-2 py-0.5 text-xs font-medium text-warning">
                  等待授权
                </span>
              ) : null}
              <span className="min-w-0 break-words text-fg">
                需要批准：{server} · {approval.toolName}
              </span>
              {canApprove && approval.approvedAt === null
                ? (
                    [
                      ['deny', deny, 'destructive', '拒绝', '已拒绝'],
                      ['approve', approve, 'default', '批准', '已批准'],
                    ] as const
                  ).map(([kind, mut, variant, label, okMsg]) => (
                    <Button
                      key={kind}
                      size="sm"
                      variant={variant}
                      disabled={deciding}
                      aria-busy={mut.isPending && mut.variables === approval.id}
                      data-agent-confirm={`${label} ${confirmTarget} 的工具调用`}
                      onClick={() =>
                        mut.mutate(approval.id, {
                          onSuccess: () => toastSuccess(okMsg),
                          onError: toastError,
                        })
                      }
                    >
                      {label}
                    </Button>
                  ))
                : null}
              {argEntries.length > 0 ? (
                <>
                  <p className="w-full text-xs text-muted-foreground">
                    本轮调用参数；批准后该工具的全部调用均放行
                  </p>
                  <dl
                    aria-label="工具调用参数"
                    className="grid min-w-0 basis-full grid-cols-[96px_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2 text-sm"
                  >
                    {argEntries.map(([key, value]) => (
                      <div key={key} className="contents">
                        <dt className="min-w-0 break-words text-muted-foreground">{key}</dt>
                        <dd className="min-w-0 break-words font-mono text-xs text-fg [overflow-wrap:anywhere]">
                          {formatArg(value)}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </>
              ) : null}
            </div>
          );
        })}
      </div>
      {active ? (
        <ActiveChannelRunQuestions channelId={channelId} runId={runId} canAnswer={canAnswer} />
      ) : null}
    </div>
  );
}

function ActiveChannelRunQuestions({
  channelId,
  runId,
  canAnswer,
}: {
  channelId: string;
  runId: string;
  canAnswer: boolean;
}) {
  const questions = useChannelRunQuestions(channelId, runId, true);
  const respond = useRespondToChannelQuestion(channelId);
  if (questions.isError && questions.data === undefined) {
    return (
      <p role="alert" className="text-xs text-danger">
        提问状态没有加载出来。
      </p>
    );
  }
  const pending = (questions.data?.items ?? []).filter((q) => q.status === 'pending');
  if (pending.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {pending.map((q) => (
        <RunQuestionCard
          key={q.requestId}
          question={q}
          live={canAnswer}
          respond={respond}
          readOnlyNote="由运行发起者或频道管理员回答。"
        />
      ))}
    </div>
  );
}

export function ChannelRunSheet({
  channelId,
  runId,
  canAnswer,
  canWrite,
  onClose,
}: {
  channelId: string;
  runId: string | null;
  canAnswer: boolean;
  canWrite: boolean;
  onClose: () => void;
}) {
  const detail = useChannelRunDetail(channelId, runId ?? '');
  const run = runId ? detail.data?.run : undefined;

  return (
    <DetailSheet
      item={runId}
      onClose={onClose}
      title="运行详情"
      description={(id) => (
        <span className="flex flex-wrap items-center gap-2">
          <span className="font-mono">运行 {shortId(id)}</span>
          {run ? <RunStatusBadge status={run.status} /> : null}
        </span>
      )}
      size="md"
    >
      {(id) => (
        <ChannelRunSheetBody
          key={id}
          channelId={channelId}
          runId={id}
          canAnswer={canAnswer}
          canWrite={canWrite}
        />
      )}
    </DetailSheet>
  );
}

function ChannelRunSheetBody({
  channelId,
  runId,
  canAnswer,
  canWrite,
}: {
  channelId: string;
  runId: string;
  canAnswer: boolean;
  canWrite: boolean;
}) {
  const detail = useChannelRunDetail(channelId, runId);
  const me = useQuery(meQuery);
  const status = detail.data?.run.status;
  const active = status === 'queued' || status === 'running';
  const questions = useChannelRunQuestions(channelId, runId, active);
  const outputs = useChannelRunOutputs(channelId, runId);
  const respond = useRespondToChannelQuestion(channelId);
  const client = useQueryClient();
  const [selected, setSelected] = useState<string | null>(null);
  const canRespond = active && canAnswer;
  const previousActive = useRef(active);

  useEffect(() => {
    if (previousActive.current && !active)
      void client.invalidateQueries({ queryKey: channelKeys.runOutputs(channelId, runId) });
    previousActive.current = active;
  }, [active, channelId, runId, client]);

  const run = detail.data?.run;
  const steps = detail.data?.steps ?? [];
  const files = outputs.data?.items ?? [];
  const selectedFile = selected === null ? undefined : files.find((f) => f.path === selected);
  const kind = selectedFile === undefined ? null : outputPreviewKind(selectedFile.mediaType);
  const textPath = kind === 'markdown' || kind === 'text' ? (selectedFile?.path ?? null) : null;
  const blobPath = kind === 'image' || kind === 'pdf' ? (selectedFile?.path ?? null) : null;
  const content = useChannelRunOutputContent(channelId, runId, textPath);
  const blob = useChannelRunOutputBlob(channelId, runId, blobPath, blobPath !== null);
  const channelPrompt = steps.find((step) => step.kind === 'user')?.text ?? '';
  const lastAssistantMessageId =
    steps.flatMap((step) => (step.kind === 'assistant' ? [step.messageId ?? null] : [])).at(-1) ??
    null;
  const seenStepKeys = new Map<string, number>();

  return (
    <ListStateBoundary
      isLoading={detail.isPending}
      error={detail.data === undefined ? detail.error : undefined}
      refreshError={detail.isError && detail.data !== undefined ? detail.error : undefined}
      refreshErrorTitle="刷新失败，内容仍是上次结果"
      onRetry={() => void detail.refetch()}
      loadingRows={6}
      isEmpty={false}
    >
      {detail.data === undefined ? null : (
        <div className="flex min-w-0 flex-col gap-5">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-4 gap-y-2 text-xs">
            <Metric
              label="运行耗时"
              value={formatDuration(run?.latencyMs)}
              danger={run?.status === 'timeout'}
            />
            <Metric label="轮次" value={run?.turns ?? '—'} />
            <Metric label="成本" value={formatCost(run?.costUsd)} />
            <Metric
              label="Tokens 输入 / 输出"
              value={`${formatTokens(run?.inputTokens)} / ${formatTokens(run?.outputTokens)}`}
            />
          </div>

          {(run?.status === 'failed' || run?.status === 'timeout') && run.error ? (
            <div
              role="alert"
              className="flex items-start gap-3 border-y border-line bg-danger-soft px-4 py-3"
            >
              <CircleAlert className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-fg">运行{runStatusLabel[run.status]}</div>
                <pre className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere] font-mono text-xs leading-5 text-muted-foreground">
                  {run.error}
                </pre>
              </div>
              <CopyButton value={run.error} label="复制错误" />
            </div>
          ) : null}

          {questions.isError ? (
            <ErrorState
              title="提问状态没有加载出来"
              error={questions.error}
              onRetry={() => void questions.refetch()}
            />
          ) : null}

          {(questions.data?.items.length ?? 0) > 0 ? (
            <section className="flex min-w-0 flex-col gap-3" aria-label="提问">
              <h2 className="text-sm font-medium text-fg">提问</h2>
              {(questions.data?.items ?? []).map((q) => (
                <RunQuestionCard
                  key={q.requestId}
                  question={q}
                  live={canRespond}
                  respond={respond}
                  readOnlyNote="由运行发起者或频道管理员回答。"
                />
              ))}
            </section>
          ) : null}

          <section className="flex min-w-0 flex-col gap-2" aria-label="过程">
            <h2 className="text-sm font-medium text-fg">过程</h2>
            {steps.length === 0 ? (
              <EmptyState
                variant="idle"
                scale="panel"
                icon={<Activity className="size-5" aria-hidden="true" />}
                title="本次运行尚未产生步骤事件"
              />
            ) : (
              <Accordion aria-label="执行步骤">
                {steps.map((step, index) => {
                  const id =
                    step.kind === 'tool'
                      ? (step.toolUseId ?? step.name ?? 'tool')
                      : (step.messageId ?? step.kind);
                  const base = `${step.at}:${step.kind}:${id}`;
                  const count = (seenStepKeys.get(base) ?? 0) + 1;
                  seenStepKeys.set(base, count);
                  const itemKey = count === 1 ? base : `${base}-${count}`;
                  return (
                    <AccordionItem key={itemKey} value={itemKey}>
                      <AccordionTrigger gap="sm" className="min-w-0">
                        <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-1">
                          <span className="w-5 shrink-0 text-right font-mono text-2xs tabular-nums text-muted-foreground">
                            {index + 1}
                          </span>
                          <span className="min-w-0 flex-1 truncate font-mono text-xs text-fg">
                            {stepName(step)}
                          </span>
                          <span
                            className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground"
                            title={`事件时间：${formatDateTime(step.at)}`}
                          >
                            {formatDateTime(step.at)}
                          </span>
                        </span>
                      </AccordionTrigger>
                      <AccordionContent>
                        <StepInspector step={step} index={index} live={canRespond} />
                      </AccordionContent>
                    </AccordionItem>
                  );
                })}
              </Accordion>
            )}
          </section>

          <section className="flex min-w-0 flex-col gap-3" aria-label="成果">
            <h2 className="text-sm font-medium text-fg">成果</h2>
            <ListStateBoundary
              isLoading={outputs.isPending}
              error={outputs.data === undefined ? outputs.error : undefined}
              errorTitle="成果没有加载出来"
              refreshError={
                outputs.isError && outputs.data !== undefined ? outputs.error : undefined
              }
              refreshErrorTitle="刷新失败，内容仍是上次结果"
              onRetry={() => void outputs.refetch()}
              loadingRows={2}
              isEmpty={files.length === 0}
              empty={{
                scale: 'panel',
                icon: <FileOutput className="size-5" aria-hidden="true" />,
                title: '本轮未产出成果文件',
              }}
            >
              <ul className="flex min-w-0 flex-col">
                {files.map((file) => (
                  <li
                    key={file.path}
                    className="flex min-w-0 flex-wrap items-center gap-2 border-b border-line py-2 last:border-b-0"
                  >
                    <Button
                      variant="ghost"
                      size="sm"
                      className="min-w-0 flex-1"
                      title={file.path}
                      aria-current={selected === file.path ? 'true' : undefined}
                      onClick={() => setSelected(file.path)}
                    >
                      <span className="flex min-w-0 flex-1 items-center justify-start gap-1.5 font-normal">
                        <FileText className="size-3.5 shrink-0" aria-hidden="true" />
                        <span className="truncate">{file.path}</span>
                      </span>
                    </Button>
                    <span className="shrink-0 font-mono text-2xs text-muted-foreground">
                      {formatBytes(file.size)}
                    </span>
                    <a
                      href={api.channelRunOutputDownloadUrl(channelId, runId, file.path)}
                      download={file.path.split('/').at(-1) ?? file.path}
                      aria-label={`下载 ${file.path}`}
                      className={buttonVariants({ variant: 'outline', size: 'sm' })}
                    >
                      <Download data-icon="inline-start" aria-hidden="true" />
                      下载
                    </a>
                  </li>
                ))}
              </ul>
              {outputs.data?.nextCursor ? (
                <Button
                  variant="muted"
                  size="sm"
                  className="self-start"
                  disabled={outputs.isFetchingNextPage}
                  onClick={() => void outputs.fetchNextPage()}
                >
                  {outputs.isFetchingNextPage ? '正在加载…' : '加载更多成果'}
                </Button>
              ) : null}
              {selectedFile ? (
                <div className="min-w-0">
                  <OutputFilePreview
                    kind={kind}
                    path={selectedFile.path}
                    mediaType={selectedFile.mediaType}
                    downloadUrl={api.channelRunOutputDownloadUrl(
                      channelId,
                      runId,
                      selectedFile.path,
                    )}
                    blob={blob}
                    content={content}
                  />
                </div>
              ) : null}
            </ListStateBoundary>
          </section>

          <section className="flex min-w-0 flex-col gap-3" aria-label="交付验收">
            <h2 className="text-sm font-medium text-fg">交付验收</h2>
            <RunFeedbackPanel
              runId={runId}
              conversationTitle={detail.data.conversation.title}
              prompt={channelPrompt}
              messageId={lastAssistantMessageId}
              files={files}
              defaultOutputPath={selectedFile?.path ?? null}
              canEvaluate={can(me.data, 'eval.manage')}
              canWrite={canWrite && !active && can(me.data, 'runs.feedback')}
            />
          </section>
        </div>
      )}
    </ListStateBoundary>
  );
}

export function ChannelHandoffDialog({
  channelId,
  sourceRunId,
  sourceAgentId,
  agents,
  onClose,
}: {
  channelId: string;
  sourceRunId: string;
  sourceAgentId: string;
  agents: { agentId: string; name: string }[];
  onClose: () => void;
}) {
  const handoff = useChannelHandoff(channelId);
  const targets = agents.filter((agent) => agent.agentId !== sourceAgentId);
  const rhf = useZodForm(handoffSchema, { defaultValues: { targetAgentId: '', note: '' } });
  const pending = handoff.isPending;
  const formId = `channel-handoff-${sourceRunId}`;

  return (
    <FormDialog
      title="交接运行"
      description="交接消息、上下文摘要和成果附件将发送到本频道，频道成员可见。"
      size="md"
      formId={formId}
      isSubmitting={pending}
      submitLabel="确认交接"
      submittingLabel="交接中…"
      onClose={onClose}
      onSubmit={rhf.handleSubmit(async (values) => {
        try {
          await handoff.mutateAsync({
            sourceRunId,
            targetAgentId: values.targetAgentId,
            ...(values.note ? { note: values.note } : {}),
          });
          toastSuccess('已交接');
          onClose();
        } catch (error) {
          toastError(error);
        }
      })}
    >
      <RhfSelect
        control={rhf.control}
        name="targetAgentId"
        id={`${formId}-target`}
        label="目标智能体"
        placeholder="选择目标智能体"
        options={targets.map((agent) => ({ value: agent.agentId, label: agent.name }))}
        disabled={pending}
      />
      <RhfTextarea
        control={rhf.control}
        name="note"
        id={`${formId}-note`}
        label="备注"
        rows={4}
        placeholder="交接原因或需要对方优先处理的事项"
        disabled={pending}
      />
    </FormDialog>
  );
}
