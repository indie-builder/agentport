import { isActiveRunStatus } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import {
  CircleStop,
  ClipboardList,
  Download,
  EllipsisVertical,
  LoaderCircle,
  RotateCcw,
  Sparkles,
} from 'lucide-react';
import { useRef, useState } from 'react';
import { BackLink } from '../../components/back-link.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { Metric } from '../../components/metric-label.js';
import { Page, PageBody, PageHeader, PageTopbar } from '../../components/page.js';
import { EvalFromRunDialog } from '../../components/run/eval-from-run-dialog.js';
import { RunStatusBadge } from '../../components/run/run-status-badge.js';
import { Button } from '../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { Tabs, TabsList, TabsTrigger } from '../../components/ui/tabs.js';
import { can } from '../../lib/access.js';
import { api } from '../../lib/api.js';
import { downloadJson } from '../../lib/browser-files.js';
import { questionFromContent } from '../../lib/chat-state.js';
import { formatCost, formatDuration, formatTokens, shortId } from '../../lib/format.js';
import {
  chatKeys,
  meQuery,
  useCancelRun,
  useConversationOutputs,
  useDrainPages,
  useRefetchWhenRunEnds,
  useRerun,
  useRun,
  useRunApprovals,
  useRunQuestions,
  useSkillDraftFromRun,
} from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { RunAlertsPanel, RunContextPanel } from './run-context-panel.js';
import { RunDeliveryTab, RunTraceTab } from './run-trace-tabs.js';

type DetailTab = 'trace' | 'delivery';

export function RunDetailPage() {
  const params = useParams({ from: '/_shell/runs/$runId' });
  const search = useSearch({ from: '/_shell/runs/$runId' });
  const run = useRun(params.runId);
  const me = useQuery(meQuery);
  const canCancel = can(me.data, 'runs.cancel');
  const canApprove = can(me.data, 'runs.approve');
  const canAnswer = can(me.data, 'runs.questions.answer');
  const canRerun = can(me.data, 'conversations.create');
  const canSaveAsSkill = can(me.data, 'skills.create');
  const canEval = can(me.data, 'eval.manage');
  const canExport = can(me.data, 'runs.export');
  const canFeedback = can(me.data, 'runs.feedback');
  const [exporting, setExporting] = useState(false);
  const [evalOpen, setEvalOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const contextTriggerRef = useRef<HTMLButtonElement | null>(null);
  const navigate = useNavigate({ from: '/runs/$runId' });
  const status = run.data?.run.status;
  const approvals = useRunApprovals(params.runId, !status || isActiveRunStatus(status));
  const questions = useRunQuestions(params.runId, !status || isActiveRunStatus(status));
  const outputs = useConversationOutputs(run.data?.conversation.id ?? null, params.runId);
  useDrainPages(outputs);
  useRefetchWhenRunEnds(
    params.runId,
    isActiveRunStatus(status),
    chatKeys.runOutputs(run.data?.conversation.id ?? null, params.runId),
  );
  const rerunMutation = useRerun();
  const cancelMutation = useCancelRun();
  const draftMutation = useSkillDraftFromRun();
  const backTo = search.backTo ?? '/runs';
  const selected = search.step ?? null;
  const activeTab: DetailTab = search.tab ?? 'trace';

  const selectStep = (index: number): void => {
    void navigate({
      to: '/runs/$runId',
      params: { runId: params.runId },
      search: (prev) => ({ ...prev, step: index }),
      replace: true,
    });
  };
  const selectTab = (next: DetailTab): void => {
    void navigate({
      to: '/runs/$runId',
      params: { runId: params.runId },
      search: (prev) => ({ ...prev, tab: next }),
      replace: true,
    });
  };

  const hasPrompt = run.data?.steps.some((step) => step.kind === 'user') ?? false;
  const cancellable = isActiveRunStatus(run.data?.run.status);
  const terminal = run.data ? !cancellable : false;
  const moreBusy = draftMutation.isPending || exporting;

  const rerun = (): void => {
    if (!run.data || isActiveRunStatus(run.data.run.status)) return;
    const prompt = run.data.steps.find((step) => step.kind === 'user')?.text;
    if (!prompt) {
      toastError(new Error('这次运行没有可重发的用户消息。'));
      return;
    }
    rerunMutation.mutate(
      {
        agentId: run.data.run.agentId,
        conversationId: run.data.run.conversationId,
        message: prompt,
      },
      {
        onSuccess: (accepted) =>
          void navigate({
            to: '/runs/$runId',
            params: { runId: accepted.runId },
            search: search.backTo ? { backTo: search.backTo } : {},
          }),
        onError: toastError,
      },
    );
  };

  const exportTrajectory = async (): Promise<void> => {
    if (!run.data || exporting) return;
    setExporting(true);
    try {
      const data = await api.exportRun(run.data.run.id);
      downloadJson(data, `run-${run.data.run.id}.json`);
      toastSuccess('已导出运行轨迹');
    } catch (error) {
      toastError(error);
    } finally {
      setExporting(false);
    }
  };

  const header = (
    <PageHeader
      leading={<BackLink to={backTo} label={search.backTo ? '返回来源' : '返回运行列表'} />}
      title={`运行 ${shortId(params.runId)}`}
      eyebrow={run.data ? <RunStatusBadge status={run.data.run.status} /> : null}
      actions={
        run.data ? (
          <>
            {cancellable && canCancel ? (
              <Button
                variant="outline"
                disabled={cancelMutation.isPending}
                aria-busy={cancelMutation.isPending}
                aria-label="取消运行"
                onClick={() =>
                  cancelMutation.mutate(run.data.run.id, {
                    onSuccess: () => toastSuccess('已请求取消运行'),
                    onError: toastError,
                  })
                }
              >
                <CircleStop data-icon="inline-start" aria-hidden="true" />
                {cancelMutation.isPending ? '取消中…' : '取消'}
              </Button>
            ) : null}
            {terminal && hasPrompt && canRerun ? (
              <Button
                disabled={rerunMutation.isPending}
                aria-busy={rerunMutation.isPending}
                onClick={rerun}
              >
                <RotateCcw data-icon="inline-start" aria-hidden="true" />
                {rerunMutation.isPending ? '提交中…' : '重跑'}
              </Button>
            ) : null}
            <Button variant="outline" ref={contextTriggerRef} onClick={() => setContextOpen(true)}>
              运行信息
            </Button>
            {(terminal && hasPrompt && canSaveAsSkill) ||
            (terminal && hasPrompt && canEval) ||
            canExport ? (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button variant="ghost" size="icon" aria-label="更多操作" aria-busy={moreBusy}>
                      {moreBusy ? (
                        <LoaderCircle className="animate-spin" aria-hidden="true" />
                      ) : (
                        <EllipsisVertical />
                      )}
                    </Button>
                  }
                />
                <DropdownMenuContent align="end" sideOffset={4} className="w-48">
                  <DropdownMenuGroup>
                    {terminal && hasPrompt && canSaveAsSkill ? (
                      <DropdownMenuItem
                        disabled={draftMutation.isPending}
                        aria-busy={draftMutation.isPending}
                        onSelect={() =>
                          draftMutation.mutate(run.data.run.id, {
                            onSuccess: (skill) =>
                              toastSuccess(`已生成技能草稿「${skill.name}」，审核通过后可绑定`),
                            onError: toastError,
                          })
                        }
                      >
                        <Sparkles aria-hidden="true" />
                        {draftMutation.isPending ? '生成中…' : '存为技能'}
                      </DropdownMenuItem>
                    ) : null}
                    {terminal && hasPrompt && canEval ? (
                      <DropdownMenuItem onSelect={() => setEvalOpen(true)}>
                        <ClipboardList aria-hidden="true" />
                        存为评估用例
                      </DropdownMenuItem>
                    ) : null}
                    {canExport ? (
                      <DropdownMenuItem
                        disabled={exporting}
                        aria-busy={exporting}
                        onSelect={() => void exportTrajectory()}
                      >
                        <Download aria-hidden="true" />
                        {exporting ? '导出中…' : '导出轨迹'}
                      </DropdownMenuItem>
                    ) : null}
                  </DropdownMenuGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </>
        ) : undefined
      }
    />
  );

  if (run.data === undefined) {
    return (
      <Page>
        <PageTopbar>{header}</PageTopbar>
        <PageBody>
          <ListStateBoundary
            isLoading={run.isPending}
            error={run.error}
            onRetry={() => void run.refetch()}
            loadingRows={6}
            isEmpty={false}
          >
            {null}
          </ListStateBoundary>
        </PageBody>
      </Page>
    );
  }

  const { run: detail, steps, conversation } = run.data;
  const liveQuestions = new Map((questions.data?.items ?? []).map((q) => [q.toolUseId, q]));
  const attached = new Set<string>();
  for (const step of steps) {
    if (step.kind !== 'tool') continue;
    if (step.toolUseId !== null) attached.add(step.toolUseId);
    const snapshot =
      step.question ?? questionFromContent(step.content) ?? questionFromContent(step.result);
    if (snapshot) attached.add(snapshot.requestId);
  }
  const orphanQuestions = (questions.data?.items ?? []).filter(
    (q) => !attached.has(q.toolUseId) && !attached.has(q.requestId),
  );
  const approvalItems = approvals.data?.items ?? [];
  const pending = approvalItems.filter(
    (item) => item.approvedAt === null && item.deniedAt === null,
  );
  const denied = approvalItems.filter((item) => item.deniedAt !== null);
  const userPrompt = steps.find((step) => step.kind === 'user')?.text ?? '';
  const lastAssistantMessageId =
    steps.flatMap((step) => (step.kind === 'assistant' ? [step.messageId ?? null] : [])).at(-1) ??
    null;
  const runFiles = (outputs.data?.items ?? []).filter((file) => file.runId === detail.id);
  const hasAlerts =
    run.isError ||
    ((detail.status === 'failed' || detail.status === 'timeout') && Boolean(detail.error)) ||
    approvals.isError ||
    questions.isError ||
    pending.length > 0 ||
    denied.length > 0 ||
    orphanQuestions.length > 0;

  return (
    <Page>
      <Tabs<DetailTab> value={activeTab} onValueChange={selectTab} className="min-h-0 flex-1 gap-4">
        <PageTopbar>
          {header}
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-4 gap-y-2 text-xs">
            <Link
              to="/chat"
              search={{ agent: conversation.agentId, conversation: conversation.id }}
              className="min-w-0 text-muted-foreground underline underline-offset-2 [overflow-wrap:anywhere] hover:text-fg"
            >
              {conversation.title || '返回会话'}
            </Link>
            <Metric
              label="运行耗时"
              value={formatDuration(detail.latencyMs)}
              danger={detail.status === 'timeout'}
            />
            <Metric label="轮次" value={detail.turns ?? '—'} />
            <Metric label="成本" value={formatCost(detail.costUsd)} />
            <Metric
              label="Tokens 输入 / 输出"
              value={`${formatTokens(detail.inputTokens)} / ${formatTokens(detail.outputTokens)}`}
            />
          </div>
          <TabsList variant="line" aria-label="运行详情视图">
            <TabsTrigger value="trace">
              执行轨迹{' '}
              <span className="text-xs tabular-nums text-muted-foreground">{steps.length}</span>
            </TabsTrigger>
            <TabsTrigger value="delivery">
              交付与验收
              {runFiles.length > 0 ? (
                <>
                  {' '}
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {runFiles.length}
                  </span>
                </>
              ) : null}
            </TabsTrigger>
          </TabsList>
        </PageTopbar>

        <PageBody className="gap-4 max-xl:overflow-y-auto xl:overflow-hidden xl:[&>*]:shrink">
          {hasAlerts ? (
            <RunAlertsPanel
              detail={detail}
              runIsError={run.isError}
              runError={run.error}
              onRetryRun={() => void run.refetch()}
              approvalsError={approvals.isError ? approvals.error : undefined}
              onRetryApprovals={() => void approvals.refetch()}
              questionsError={questions.isError ? questions.error : undefined}
              onRetryQuestions={() => void questions.refetch()}
              pending={pending}
              denied={denied}
              orphanQuestions={orphanQuestions}
              canApprove={canApprove}
              canAnswer={canAnswer}
              cancellable={cancellable}
            />
          ) : null}

          <RunTraceTab
            detail={detail}
            steps={steps}
            selected={selected}
            onSelectStep={selectStep}
            liveQuestions={liveQuestions}
            cancellable={cancellable}
            canAnswer={canAnswer}
          />
          <RunDeliveryTab
            runId={detail.id}
            conversationTitle={conversation.title}
            userPrompt={userPrompt}
            lastAssistantMessageId={lastAssistantMessageId}
            runFiles={runFiles}
            outputs={outputs}
            canEval={canEval}
            canWrite={canFeedback && terminal}
          />
        </PageBody>
      </Tabs>

      <RunContextPanel
        detail={detail}
        open={contextOpen}
        onOpenChange={setContextOpen}
        finalFocus={() =>
          contextTriggerRef.current?.isConnected ? contextTriggerRef.current : null
        }
      />

      {evalOpen ? (
        <EvalFromRunDialog
          runId={detail.id}
          conversationTitle={conversation.title}
          prompt={userPrompt}
          onClose={() => setEvalOpen(false)}
        />
      ) : null}
    </Page>
  );
}
