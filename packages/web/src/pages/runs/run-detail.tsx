import { isActiveRunStatus } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import {
  CircleAlert,
  CircleStop,
  ClipboardList,
  Download,
  EllipsisVertical,
  FileText,
  ListTree,
  LoaderCircle,
  RotateCcw,
  Sparkles,
} from 'lucide-react';
import { useRef, useState } from 'react';
import { BackLink } from '../../components/back-link.js';
import { CopyButton } from '../../components/copy-button.js';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { InspectorSheet } from '../../components/inspector-sheet.js';
import { Metric } from '../../components/metric-label.js';
import { Page, PageBody, PageHeader, PageTopbar } from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import { EvalFromRunDialog, RunFeedbackPanel } from '../../components/run/run-feedback.js';
import { RunQuestionCard } from '../../components/run/run-question.js';
import { RunStatusBadge } from '../../components/run/run-status-badge.js';
import {
  questionForStep,
  RunErrorAlert,
  StepInspector,
  StepRowContent,
  stepName,
} from '../../components/run/run-steps.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { Button } from '../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { Listbox, ListboxItem } from '../../components/ui/listbox.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs.js';
import { SegmentedToggle } from '../../components/view-toggle.js';
import { can } from '../../lib/access.js';
import { type ApprovalRequest, api } from '../../lib/api.js';
import { downloadJson } from '../../lib/browser-files.js';
import { questionFromContent } from '../../lib/chat-state.js';
import {
  formatBytes,
  formatCost,
  formatDateTime,
  formatDuration,
  formatTokens,
  shortId,
} from '../../lib/format.js';
import {
  chatKeys,
  meQuery,
  useApproveRun,
  useCancelRun,
  useConversationOutputs,
  useDenyRun,
  useDrainPages,
  useRefetchWhenRunEnds,
  useRerun,
  useRun,
  useRunApprovals,
  useRunQuestions,
  useSkillDraftFromRun,
} from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';

type StepFilter = 'all' | 'tool' | 'message';
const STEP_FILTERS = [
  { value: 'all', label: '全部' },
  { value: 'tool', label: '工具' },
  { value: 'message', label: '消息' },
] as const;
const MONO2 = 'shrink-0 font-mono text-2xs tabular-nums text-muted-foreground';
const elapsed = (at: string, start: string | null) => {
  const d = new Date(at).getTime() - new Date(start ?? at).getTime();
  return Number.isNaN(d) ? 0 : Math.max(0, d);
};

export function RunDetailPage() {
  const { runId } = useParams({ from: '/_shell/runs/$runId' });
  const search = useSearch({ from: '/_shell/runs/$runId' });
  const run = useRun(runId);
  const me = useQuery(meQuery);
  const [exporting, setExporting] = useState(false);
  const [evalOpen, setEvalOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [stepFilter, setStepFilter] = useState<StepFilter>('all');
  const contextRef = useRef<HTMLButtonElement | null>(null);
  const inFlight = useRef(false);
  const navigate = useNavigate({ from: '/runs/$runId' });

  const status = run.data?.run.status;
  const active = !status || isActiveRunStatus(status);
  const approvals = useRunApprovals(runId, active);
  const questions = useRunQuestions(runId, active);
  const convId = run.data?.conversation.id ?? null;
  const outputs = useConversationOutputs(convId, runId);
  useDrainPages(outputs);
  useRefetchWhenRunEnds(runId, isActiveRunStatus(status), chatKeys.runOutputs(convId, runId));

  const rerunMut = useRerun();
  const cancelMut = useCancelRun();
  const draftMut = useSkillDraftFromRun();
  const approveMut = useApproveRun();
  const denyMut = useDenyRun();

  const patchSearch = (patch: Partial<typeof search>) =>
    void navigate({
      to: '/runs/$runId',
      params: { runId },
      search: (p) => ({ ...p, ...patch }),
      replace: true,
    });

  const decide = (item: ApprovalRequest, kind: 'approve' | 'deny') => {
    if (!run.data || inFlight.current) return;
    inFlight.current = true;
    (kind === 'approve' ? approveMut : denyMut).mutate(
      { runId: run.data.run.id, approvalId: item.id },
      {
        onSettled: () => {
          inFlight.current = false;
        },
        onSuccess: (d) =>
          toastSuccess(
            kind === 'approve'
              ? d.waiting
                ? '已批准工具；仍在等待的调用可继续，无需重发消息'
                : '已批准工具。'
              : d.waiting
                ? '已拒绝工具；等待中的调用会立即收到拒绝'
                : '已拒绝工具；本次调用不会执行。',
          ),
        onError: toastError,
      },
    );
  };

  const hasPrompt = run.data?.steps.some((s) => s.kind === 'user') ?? false;
  const cancellable = isActiveRunStatus(status);
  const terminal = Boolean(run.data) && !cancellable;
  const canEval = can(me.data, 'eval.manage');
  const moreBusy = draftMut.isPending || exporting;
  const menuItems = [
    ...(terminal && hasPrompt && can(me.data, 'skills.create')
      ? [
          {
            key: 'skill',
            icon: Sparkles,
            busy: draftMut.isPending,
            label: draftMut.isPending ? '生成中…' : '存为技能',
            onSelect: () =>
              run.data &&
              draftMut.mutate(run.data.run.id, {
                onSuccess: (s) => toastSuccess(`已生成技能草稿「${s.name}」，审核通过后可绑定`),
                onError: toastError,
              }),
          },
        ]
      : []),
    ...(terminal && hasPrompt && canEval
      ? [
          {
            key: 'eval',
            icon: ClipboardList,
            busy: false,
            label: '存为评估用例',
            onSelect: () => setEvalOpen(true),
          },
        ]
      : []),
    ...(can(me.data, 'runs.export')
      ? [
          {
            key: 'export',
            icon: Download,
            busy: exporting,
            label: exporting ? '导出中…' : '导出轨迹',
            onSelect: async () => {
              if (!run.data || exporting) return;
              setExporting(true);
              try {
                downloadJson(await api.exportRun(run.data.run.id), `run-${run.data.run.id}.json`);
                toastSuccess('已导出运行轨迹');
              } catch (err) {
                toastError(err);
              } finally {
                setExporting(false);
              }
            },
          },
        ]
      : []),
  ];

  const header = (
    <PageHeader
      leading={
        <BackLink
          to={search.backTo ?? '/runs'}
          label={search.backTo ? '返回来源' : '返回运行列表'}
        />
      }
      title={`运行 ${shortId(runId)}`}
      eyebrow={run.data ? <RunStatusBadge status={run.data.run.status} /> : null}
      actions={
        run.data && (
          <>
            {cancellable && can(me.data, 'runs.cancel') && (
              <Button
                variant="outline"
                disabled={cancelMut.isPending}
                aria-busy={cancelMut.isPending}
                aria-label="取消运行"
                onClick={() =>
                  run.data &&
                  cancelMut.mutate(run.data.run.id, {
                    onSuccess: () => toastSuccess('已请求取消运行'),
                    onError: toastError,
                  })
                }
              >
                <CircleStop data-icon="inline-start" aria-hidden="true" />
                {cancelMut.isPending ? '取消中…' : '取消'}
              </Button>
            )}
            {terminal && hasPrompt && can(me.data, 'conversations.create') && (
              <Button
                disabled={rerunMut.isPending}
                aria-busy={rerunMut.isPending}
                onClick={() => {
                  if (!run.data || isActiveRunStatus(run.data.run.status)) return;
                  const msg = run.data.steps.find((s) => s.kind === 'user')?.text;
                  if (!msg) return toastError(new Error('这次运行没有可重发的用户消息。'));
                  rerunMut.mutate(
                    {
                      agentId: run.data.run.agentId,
                      conversationId: run.data.run.conversationId,
                      message: msg,
                    },
                    {
                      onSuccess: (a) =>
                        void navigate({
                          to: '/runs/$runId',
                          params: { runId: a.runId },
                          search: search.backTo ? { backTo: search.backTo } : {},
                        }),
                      onError: toastError,
                    },
                  );
                }}
              >
                <RotateCcw data-icon="inline-start" aria-hidden="true" />
                {rerunMut.isPending ? '提交中…' : '重跑'}
              </Button>
            )}
            <Button variant="outline" ref={contextRef} onClick={() => setContextOpen(true)}>
              运行信息
            </Button>
            {menuItems.length > 0 && (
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
                    {menuItems.map(({ key, icon: Icon, busy, label, onSelect }) => (
                      <DropdownMenuItem
                        key={key}
                        disabled={busy}
                        aria-busy={busy}
                        onSelect={() => void onSelect()}
                      >
                        <Icon aria-hidden="true" />
                        {label}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </>
        )
      }
    />
  );

  if (run.isPending || !run.data) {
    return (
      <Page>
        <PageTopbar>{header}</PageTopbar>
        <PageBody>
          {run.isPending ? (
            <LoadingState rows={6} />
          ) : (
            <ErrorState error={run.error} onRetry={() => void run.refetch()} />
          )}
        </PageBody>
      </Page>
    );
  }

  const { run: detail, steps, conversation } = run.data;
  const liveQs = new Map((questions.data?.items ?? []).map((q) => [q.toolUseId, q]));
  const attached = new Set<string>();
  for (const s of steps) {
    if (s.kind !== 'tool') continue;
    if (s.toolUseId) attached.add(s.toolUseId);
    const snap = s.question ?? questionFromContent(s.content) ?? questionFromContent(s.result);
    if (snap) attached.add(snap.requestId);
  }
  const orphanQs = (questions.data?.items ?? []).filter(
    (q) => !attached.has(q.toolUseId) && !attached.has(q.requestId),
  );
  const start = detail.startedAt ?? steps[0]?.at ?? null;
  const failed = detail.status === 'failed' || detail.status === 'timeout';
  const appItems = approvals.data?.items ?? [];
  const pendingApps = appItems.filter((i) => !i.approvedAt && !i.deniedAt);
  const deniedApps = appItems.filter((i) => i.deniedAt !== null);
  const activeIdx =
    search.step !== undefined && search.step < steps.length ? search.step : steps.length - 1;
  const activeStep = steps[activeIdx];
  const userPrompt = steps.find((s) => s.kind === 'user')?.text ?? '';
  const lastMsgId =
    steps.flatMap((s) => (s.kind === 'assistant' ? [s.messageId ?? null] : [])).at(-1) ?? null;
  const runFiles = (outputs.data?.items ?? []).filter((f) => f.runId === detail.id);
  const canAnswer = can(me.data, 'runs.questions.answer');
  const canApprove = can(me.data, 'runs.approve');

  const seen = new Map<string, number>();
  const filteredSteps = steps
    .map((step, index) => {
      const base = `${step.kind}:${step.at}:${step.kind === 'tool' ? (step.toolUseId ?? step.name ?? '') : ''}`;
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      return { step, index, key: `${base}:${n}` };
    })
    .filter(({ step }) =>
      stepFilter === 'all'
        ? true
        : stepFilter === 'tool'
          ? step.kind === 'tool'
          : step.kind !== 'tool',
    );

  const hasAlerts =
    run.isError ||
    (failed && Boolean(detail.error)) ||
    approvals.isError ||
    questions.isError ||
    pendingApps.length > 0 ||
    deniedApps.length > 0 ||
    orphanQs.length > 0;
  const metrics: [string, string | number, boolean?][] = [
    ['运行耗时', formatDuration(detail.latencyMs), detail.status === 'timeout'],
    ['轮次', detail.turns ?? '—'],
    ['成本', formatCost(detail.costUsd)],
    [
      'Tokens 输入 / 输出',
      `${formatTokens(detail.inputTokens)} / ${formatTokens(detail.outputTokens)}`,
    ],
  ];
  const ctxRows: [string, string, boolean?, boolean?][] = [
    ['运行 ID', detail.id, true, true],
    ['专家（当前）', detail.agentName ?? detail.agentId],
    ['入队时版本', detail.agentVersion != null ? `v${detail.agentVersion}` : '—', true],
    ['运行环境', detail.runtimeEnvironment?.environmentName ?? '—'],
    [
      '环境版本',
      detail.runtimeEnvironment?.versionId ?? '—',
      true,
      detail.runtimeEnvironment !== null,
    ],
    ['开始', formatDateTime(detail.startedAt), true],
    ['结束', formatDateTime(detail.endedAt), true],
    ['Sandbox', detail.sandboxId ?? '—', true, detail.sandboxId != null],
    ['Session', detail.sessionId ?? '—', true, detail.sessionId != null],
  ];

  return (
    <Page>
      <Tabs<'trace' | 'delivery'>
        value={search.tab ?? 'trace'}
        onValueChange={(tab) => patchSearch({ tab })}
        className="min-h-0 flex-1 gap-4"
      >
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
            {metrics.map(([label, value, danger]) => (
              <Metric key={label} label={label} value={value} {...(danger ? { danger } : {})} />
            ))}
          </div>
          <TabsList variant="line" aria-label="运行详情视图">
            <TabsTrigger value="trace">
              执行轨迹{' '}
              <span className="text-xs tabular-nums text-muted-foreground">{steps.length}</span>
            </TabsTrigger>
            <TabsTrigger value="delivery">
              交付与验收
              {runFiles.length > 0 && (
                <span className="ml-1 text-xs tabular-nums text-muted-foreground">
                  {runFiles.length}
                </span>
              )}
            </TabsTrigger>
          </TabsList>
        </PageTopbar>

        <PageBody className="gap-4 max-xl:overflow-y-auto xl:overflow-hidden xl:[&>*]:shrink">
          {hasAlerts && (
            <div className="flex min-w-0 shrink-0 flex-col gap-3">
              {run.isError && (
                <ErrorState
                  error={run.error}
                  title="刷新失败，内容仍是上次结果"
                  onRetry={() => void run.refetch()}
                />
              )}
              {failed && detail.error && (
                <RunErrorAlert status={detail.status} error={detail.error} />
              )}
              {approvals.isError && (
                <ErrorState error={approvals.error} onRetry={() => void approvals.refetch()} />
              )}
              {questions.isError && (
                <ErrorState
                  title="提问状态没有加载出来"
                  error={questions.error}
                  onRetry={() => void questions.refetch()}
                />
              )}
              {(pendingApps.length > 0 || deniedApps.length > 0) && (
                <div
                  role={detail.status === 'running' && pendingApps.length > 0 ? 'alert' : undefined}
                  className="flex min-w-0 flex-col gap-2 rounded-item border border-line bg-warning-soft px-4 py-2.5"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <CircleAlert className="size-4 shrink-0 text-warning" aria-hidden="true" />
                    <span className="min-w-0 [overflow-wrap:anywhere] text-xs text-fg">
                      {pendingApps.length > 0
                        ? detail.status === 'running'
                          ? `有 ${pendingApps.length} 个工具待审批；请查看各项是否仍在等待。`
                          : '已结束运行的未批准请求不再生效，重新运行会重新请求批准。'
                        : `已拒绝 ${deniedApps.length} 个工具调用。`}
                    </span>
                  </div>
                  {detail.status === 'running' && pendingApps.length > 0 && (
                    <div className="flex min-w-0 flex-col gap-2 border-t border-line pt-2">
                      {pendingApps.map((item) => {
                        const target = `${item.serverName ?? item.serverId} / ${item.toolName}`;
                        const deciding = approveMut.isPending || denyMut.isPending;
                        return (
                          <div
                            key={item.id}
                            className="flex min-w-0 flex-wrap items-center justify-between gap-2"
                          >
                            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                              <span className="min-w-0 font-mono text-xs text-fg [overflow-wrap:anywhere]">
                                {target}
                              </span>
                              <span className="text-2xs text-muted-foreground">
                                {item.waiting
                                  ? `等待至 ${formatDateTime(item.expiresAt)}`
                                  : '审批已失效，请让智能体重新发起'}
                              </span>
                            </div>
                            {canApprove && item.waiting && (
                              <div className="flex shrink-0 items-center gap-1.5">
                                {(
                                  [
                                    ['approve', '批准', '批准中…', approveMut, undefined],
                                    ['deny', '拒绝', '拒绝中…', denyMut, 'destructive'],
                                  ] as const
                                ).map(([kind, label, busyLabel, mut, variant]) => {
                                  const busy =
                                    mut.isPending && mut.variables?.approvalId === item.id;
                                  return (
                                    <Button
                                      key={kind}
                                      size="sm"
                                      {...(variant ? { variant } : {})}
                                      disabled={deciding}
                                      aria-busy={busy}
                                      aria-label={`${label} ${target}`}
                                      data-agent-confirm={`${label} ${target} 的工具调用`}
                                      onClick={() => decide(item, kind)}
                                    >
                                      {busy ? busyLabel : label}
                                    </Button>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                  {deniedApps.length > 0 && (
                    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-line pt-2">
                      {deniedApps.map((i) => (
                        <span
                          key={i.id}
                          className="min-w-0 [overflow-wrap:anywhere] text-2xs text-muted-foreground"
                        >
                          已拒绝 {i.serverName ?? i.serverId} / {i.toolName}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {orphanQs.map((q) => (
                <RunQuestionCard key={q.requestId} question={q} live={cancellable && canAnswer} />
              ))}
            </div>
          )}

          <TabsContent
            value="trace"
            className="flex flex-col max-xl:flex-none xl:min-h-0 xl:flex-1 xl:overflow-hidden"
          >
            <div className="grid gap-5 border-t border-line pt-4 xl:min-h-0 xl:flex-1 xl:grid-cols-[320px_minmax(0,1fr)]">
              <section className="flex min-w-0 flex-col gap-3 xl:min-h-0" aria-label="步骤">
                <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
                  <div className="flex items-baseline gap-2">
                    <h2 className="text-sm font-medium text-fg">步骤</h2>
                    <span className={MONO2}>
                      {filteredSteps.length === steps.length
                        ? `${steps.length} 步`
                        : `${filteredSteps.length} / ${steps.length} 步`}
                    </span>
                  </div>
                  <SegmentedToggle
                    label="筛选步骤类型"
                    value={stepFilter}
                    onChange={setStepFilter}
                    options={STEP_FILTERS}
                  />
                </div>
                {!steps.length ? (
                  <EmptyState
                    variant="idle"
                    scale="section"
                    icon={<ListTree className="size-5" aria-hidden="true" />}
                    title="还没有产生执行步骤"
                    description={
                      cancellable
                        ? '正在等待事件流入，稍后自动刷新。'
                        : '本次运行未记录到步骤事件。'
                    }
                  />
                ) : !filteredSteps.length ? (
                  <EmptyState variant="filter" scale="inline" title="该分类下没有步骤" />
                ) : (
                  <Listbox
                    variant="bare"
                    aria-label="执行步骤"
                    value={
                      activeIdx >= 0 && filteredSteps.some((e) => e.index === activeIdx)
                        ? String(activeIdx)
                        : null
                    }
                    onValueChange={(v) => v !== null && patchSearch({ step: Number(v) })}
                    className="min-h-0 flex-1 overflow-y-auto overscroll-contain max-xl:max-h-80"
                  >
                    {filteredSteps.map(({ step, index, key }) => (
                      <ListboxItem
                        key={key}
                        size="lg"
                        value={String(index)}
                        label={`${index + 1} ${stepName(step)}`}
                      >
                        <StepRowContent
                          num={index + 1}
                          step={step}
                          meta={`+${formatDuration(elapsed(step.at, start))}`}
                          metaTitle={`事件时间：${formatDateTime(step.at)}`}
                          dimNonTool
                        />
                      </ListboxItem>
                    ))}
                  </Listbox>
                )}
              </section>
              <section
                className="min-w-0 border-t border-line pt-4 xl:min-h-0 xl:overflow-y-auto xl:overscroll-contain xl:border-t-0 xl:border-l xl:pt-0 xl:pl-5"
                aria-label="步骤详情"
              >
                <StepInspector
                  key={
                    activeStep
                      ? `${activeIdx}:${activeStep.at}:${activeStep.kind === 'tool' ? (activeStep.toolUseId ?? activeStep.name ?? '') : activeStep.kind}`
                      : 'empty'
                  }
                  step={activeStep}
                  index={activeIdx}
                  question={
                    activeStep ? questionForStep(activeStep, liveQs, cancellable) : undefined
                  }
                  live={cancellable && canAnswer}
                />
              </section>
            </div>
          </TabsContent>

          <TabsContent
            value="delivery"
            className="max-xl:flex-none xl:min-h-0 xl:flex-1 xl:overflow-y-auto xl:overscroll-contain"
          >
            <div className="flex min-w-0 flex-col gap-6 border-t border-line pt-4">
              <CursorListFooter
                query={outputs}
                autoDrain
                errorTitle="后续成果没有加载完整"
                className="justify-start"
              />
              {outputs.isError && !outputs.isFetchNextPageError && (
                <ErrorState
                  title="成果没有加载出来"
                  error={outputs.error}
                  onRetry={() => void outputs.refetch()}
                />
              )}
              {runFiles.length > 0 && (
                <section className="flex min-w-0 flex-col gap-2" aria-label="产出文件">
                  <div className="flex items-baseline justify-between gap-2">
                    <h2 className="text-sm font-medium text-fg">产出文件</h2>
                    <span className={MONO2}>{runFiles.length} 个</span>
                  </div>
                  <ul className="divide-y divide-line rounded-item border border-line bg-surface">
                    {runFiles.map((f) => (
                      <li
                        key={f.path}
                        className="flex min-w-0 items-center justify-between gap-3 px-3 py-2 text-xs"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <FileText
                            className="size-3.5 shrink-0 text-muted-foreground"
                            aria-hidden="true"
                          />
                          <span className="min-w-0 truncate font-mono text-fg" title={f.path}>
                            {f.path}
                          </span>
                        </span>
                        <span className={MONO2}>{formatBytes(f.size)}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              <RunFeedbackPanel
                runId={detail.id}
                conversationTitle={conversation.title}
                prompt={userPrompt}
                messageId={lastMsgId}
                files={runFiles}
                canEvaluate={canEval}
                canWrite={can(me.data, 'runs.feedback') && terminal}
              />
            </div>
          </TabsContent>
        </PageBody>
      </Tabs>

      <InspectorSheet
        open={contextOpen}
        onOpenChange={setContextOpen}
        size="sm"
        title="运行上下文"
        finalFocus={() => (contextRef.current?.isConnected ? contextRef.current : null)}
      >
        <RecordRows
          rows={ctxRows.map(([label, value, mono, copy]) => ({
            label,
            mono: Boolean(mono),
            title: value,
            value: copy ? (
              <span className="inline-flex max-w-full items-center gap-1.5">
                <span className="min-w-0 truncate">{value}</span>
                <CopyButton value={value} label={`复制${label}`} />
              </span>
            ) : (
              value
            ),
          }))}
        />
      </InspectorSheet>

      {evalOpen && (
        <EvalFromRunDialog
          runId={detail.id}
          conversationTitle={conversation.title}
          prompt={userPrompt}
          onClose={() => setEvalOpen(false)}
        />
      )}
    </Page>
  );
}
