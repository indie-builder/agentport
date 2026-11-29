import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, CircleAlert, Download, FileOutput, FileText } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { CopyButton } from '../../components/copy-button.js';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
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
import { api } from '../../lib/api.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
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
  useChannelRunDetail,
  useChannelRunOutputBlob,
  useChannelRunOutputContent,
  useChannelRunOutputs,
  useChannelRunQuestions,
  useRespondToChannelQuestion,
} from '../../lib/queries.js';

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
  const dialog = useDialogClose(onClose, runId !== null);
  const activeRunId = runId;
  const detail = useChannelRunDetail(channelId, activeRunId ?? '');
  const run = activeRunId ? detail.data?.run : undefined;

  return (
    <InspectorSheet
      open={dialog.open}
      onOpenChange={(open) => {
        if (!open) dialog.close();
      }}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      title="运行详情"
      description={
        activeRunId ? (
          <span className="flex flex-wrap items-center gap-2">
            <span className="font-mono">运行 {shortId(activeRunId)}</span>
            {run ? <RunStatusBadge status={run.status} /> : null}
          </span>
        ) : undefined
      }
      size="md"
    >
      {activeRunId === null ? null : (
        <ChannelRunSheetBody
          key={activeRunId}
          channelId={channelId}
          runId={activeRunId}
          canAnswer={canAnswer}
          canWrite={canWrite}
        />
      )}
    </InspectorSheet>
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
    if (previousActive.current && !active) {
      void client.invalidateQueries({ queryKey: channelKeys.runOutputs(channelId, runId) });
    }
    previousActive.current = active;
  }, [active, channelId, runId, client]);

  const run = detail.data?.run;
  const steps = detail.data?.steps ?? [];
  const files = outputs.data?.items ?? [];
  const selectedFile = selected === null ? undefined : files.find((file) => file.path === selected);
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
              {(questions.data?.items ?? []).map((question) => (
                <RunQuestionCard
                  key={question.requestId}
                  question={question}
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
                  const identity =
                    step.kind === 'tool'
                      ? (step.toolUseId ?? step.name ?? 'tool')
                      : (step.messageId ?? step.kind);
                  const baseKey = `${step.at}:${step.kind}:${identity}`;
                  const count = (seenStepKeys.get(baseKey) ?? 0) + 1;
                  seenStepKeys.set(baseKey, count);
                  const itemKey = count === 1 ? baseKey : `${baseKey}-${count}`;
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
