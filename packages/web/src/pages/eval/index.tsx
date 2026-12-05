import { evalCaseFieldsSchema, evalDatasetSchema, evalToolNamesSchema } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { CircleStop, History, Play } from 'lucide-react';
import { type ComponentProps, useRef, useState } from 'react';
import { z } from 'zod';
import { ConfirmDialog } from '../../components/confirm-dialog.js';
import { DialogShell } from '../../components/dialog-shell.js';
import { FilterSelect } from '../../components/filter-select.js';
import { FormDialog, FormField, SelectField, TextareaField } from '../../components/form-dialog.js';
import { Page, PageBody, PageHeader, PageTopbar } from '../../components/page.js';
import { EvalFromRunDialog } from '../../components/run/run-feedback.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import { Dialog } from '../../components/ui/dialog.js';
import { defined } from '../../components/ui/part-class.js';
import { Tabs, TabsList, TabsTrigger } from '../../components/ui/tabs.js';
import { SegmentedToggle } from '../../components/view-toggle.js';
import { can, hasAnyGrant } from '../../lib/access.js';
import { api, type EvalCase, type EvalSampleCandidate, type EvalTarget } from '../../lib/api.js';
import { downloadJson } from '../../lib/browser-files.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
import { withFieldMessages } from '../../lib/form.js';
import { formatDateTime } from '../../lib/format.js';
import {
  meQuery,
  useAgentAccess,
  useAgentDetail,
  useCancelEvalRun,
  useCreateEvalCase,
  useDeleteEvalCase,
  useEvalCases,
  useEvalRuns,
  useExperts,
  useImportEvalDataset,
  useSampleEvalCandidates,
  useStartEvalRun,
  useUpdateEvalCase,
} from '../../lib/queries.js';
import { toast, toastError, toastSuccess } from '../../lib/toast.js';
import { useOptimisticValue } from '../../lib/use-optimistic-value.js';
import type { evalSearchSchema } from '../../routes/-search.js';
import { EvalCasesTab, EvalCompareTab } from './cases-compare.js';
import { type EvalCtx, EvalRunsTab, type EvalSearchPatch, type EvalTab } from './runs-tab.js';

type EvalSearch = z.infer<typeof evalSearchSchema>;
const JUDGES = [
  { value: 'contains', label: '包含匹配' },
  { value: 'llm', label: 'LLM 评判' },
];
const parseTools = (text: string) => [
  ...new Set(
    text
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean),
  ),
];
const toolTextSchema = (initial: string) =>
  z
    .string()
    .max(20_000, '工具名列表过长。')
    .superRefine((text, ctx) => {
      if (text === initial) return;
      const p = evalToolNamesSchema.safeParse(parseTools(text));
      if (!p.success)
        ctx.addIssue({
          code: 'custom',
          message: p.error.issues[0]?.message ?? '工具名列表不合法。',
        });
    })
    .transform(parseTools);

function CaseDialog(p: {
  agentId?: string;
  testCase?: EvalCase;
  onClose: () => void;
  finalFocus: ComponentProps<typeof DialogShell>['finalFocus'];
}) {
  const create = useCreateEvalCase();
  const update = useUpdateEvalCase();
  const init = {
    expectedTools: p.testCase?.expectedTools?.join('\n') ?? '',
    forbiddenTools: p.testCase?.forbiddenTools?.join('\n') ?? '',
  };
  const f = evalCaseFieldsSchema.shape;
  const schema = z.object({
    name: withFieldMessages(z.string().trim(), f.name, {
      tooSmall: '名称需要填写。',
      tooBig: '名称不能超过 128 字。',
    }),
    prompt: withFieldMessages(z.string(), f.prompt, {
      tooSmall: '输入需要填写。',
      tooBig: '输入不能超过 20,000 字。',
    }),
    expectation: withFieldMessages(z.string(), f.expectation.unwrap(), {
      tooBig: '期望不能超过 5,000 字。',
    }),
    judgeMode: f.judgeMode.unwrap(),
    expectedTools: toolTextSchema(init.expectedTools),
    forbiddenTools: toolTextSchema(init.forbiddenTools),
  });

  return (
    <FormDialog
      title={p.testCase ? '编辑用例' : '新建用例'}
      description="运行评估时，每个用例都会发起一次真实运行。"
      draft="这条用例的修改会丢失。"
      onClose={p.onClose}
      finalFocus={p.finalFocus}
      schema={schema}
      defaultValues={
        p.testCase
          ? {
              name: p.testCase.name,
              prompt: p.testCase.prompt,
              expectation: p.testCase.expectation,
              judgeMode: p.testCase.judgeMode,
              ...init,
            }
          : {
              name: '',
              prompt: '',
              expectation: '',
              judgeMode: 'contains' as const,
              expectedTools: '',
              forbiddenTools: '',
            }
      }
      onSubmit={async (v, form) => {
        const raw = form.getValues();
        const body = {
          name: v.name,
          prompt: v.prompt,
          expectation: v.expectation,
          judgeMode: v.judgeMode,
          ...(raw.expectedTools === init.expectedTools ? {} : { expectedTools: v.expectedTools }),
          ...(raw.forbiddenTools === init.forbiddenTools
            ? {}
            : { forbiddenTools: v.forbiddenTools }),
        };
        if (p.testCase) await update.mutateAsync({ id: p.testCase.id, input: body });
        else await create.mutateAsync({ agentId: p.agentId ?? '', ...body });
        toastSuccess(p.testCase ? '用例已更新' : '用例已创建');
      }}
    >
      {(form, { pending }) => {
        const c = form.control;
        const llm = form.watch('judgeMode') === 'llm';
        return (
          <>
            <FormField
              control={c}
              name="name"
              label="名称"
              required
              placeholder="例如：拒绝编造不存在的工具"
              disabled={pending}
            />
            <TextareaField
              control={c}
              name="prompt"
              label="输入"
              required
              rows={5}
              placeholder="发送给专家的完整输入"
              disabled={pending}
            />
            <SelectField
              control={c}
              name="judgeMode"
              label="判分方式"
              options={JUDGES}
              disabled={pending}
            />
            <TextareaField
              control={c}
              name="expectation"
              label={llm ? '评判标准' : '期望包含'}
              rows={2}
              disabled={pending}
              placeholder={
                llm
                  ? 'LLM 判定通过的条件，例如：必须说明无法确认并拒绝编造'
                  : '输出中应出现的文本（不区分大小写）；留空则只要求有文本输出'
              }
              description={
                llm
                  ? '由 LLM 依据这条标准判断输出是否通过，并记录评判理由。'
                  : '最小判定，不做语义判断；需要更严格时写更具体的片段。'
              }
            />
            <TextareaField
              control={c}
              name="expectedTools"
              label="期望工具"
              rows={2}
              placeholder="Read"
              description="每行或逗号分隔一个工具名；留空表示不约束。缺少这些工具时用例不通过。"
              disabled={pending}
            />
            <TextareaField
              control={c}
              name="forbiddenTools"
              label="禁止工具"
              rows={2}
              placeholder="Write"
              description="每行或逗号分隔一个工具名；留空表示不约束。调用这些工具时用例不通过。"
              disabled={pending}
            />
          </>
        );
      }}
    </FormDialog>
  );
}

function SampleRunsDialog(p: {
  agentId: string;
  onConvert: (c: EvalSampleCandidate) => void;
  onClose: () => void;
  finalFocus: ComponentProps<typeof DialogShell>['finalFocus'];
}) {
  const dialog = useDialogClose(p.onClose);
  const candidates = useSampleEvalCandidates(p.agentId);
  const [ignored, setIgnored] = useState<ReadonlySet<string>>(() => new Set());
  const visible = candidates.data?.filter((c) => !ignored.has(c.runId)) ?? [];
  return (
    <Dialog
      open={dialog.open}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
      onOpenChange={(n) => !n && dialog.close()}
    >
      <DialogShell
        title="从运行抽样"
        description="从近期成功的生产运行中随机抽取，人工确认后转为评估用例。"
        finalFocus={p.finalFocus}
      >
        {candidates.isPending && <LoadingState rows={3} />}
        {candidates.isError && (
          <ErrorState error={candidates.error} onRetry={() => void candidates.refetch()} />
        )}
        {candidates.isSuccess && !visible.length && (
          <EmptyState
            variant="idle"
            scale="inline"
            icon={<History aria-hidden="true" />}
            title="近期没有可抽样的运行"
          />
        )}
        {visible.length > 0 && (
          <ul>
            {visible.map((c) => (
              <li
                key={c.runId}
                className="flex items-start gap-3 border-b px-2.5 py-3 last:border-b-0"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <span className="text-sm font-medium text-fg [overflow-wrap:anywhere]">
                      {c.title}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {formatDateTime(c.endedAt)}
                    </span>
                  </div>
                  <p className="mt-1 truncate text-sm text-muted-foreground">
                    {c.prompt.split('\n')[0]}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`忽略：${c.title}`}
                    onClick={() => setIgnored((s) => new Set(s).add(c.runId))}
                  >
                    忽略
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label={`转为用例：${c.title}`}
                    onClick={() => p.onConvert(c)}
                  >
                    转为用例
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </DialogShell>
    </Dialog>
  );
}

export function EvalPage() {
  const agents = useExperts();
  const navigate = useNavigate();
  const search = useSearch({ from: '/_shell/eval' });
  const agentId = search.agent ?? '';
  const selectedAgent = agentId ? agents.data?.find((a) => a.id === agentId) : agents.data?.[0];
  const effectiveAgentId = selectedAgent?.id ?? null;
  const me = useQuery(meQuery);
  const access = useAgentAccess(effectiveAgentId);
  const perms = access.data?.permissionIds ?? [];
  const canExecuteEval = hasAnyGrant(perms, 'eval.execute');
  const agentDetail = useAgentDetail(effectiveAgentId, hasAnyGrant(perms, 'agents.config.read'));
  const [target, setTarget] = useState<EvalTarget>('published');
  const missingAgent = agents.isSuccess && Boolean(agentId) && !selectedAgent;
  const baseId = search.base ?? null;
  const headId = search.head ?? null;
  const activeTab: EvalTab =
    search.tab ?? (baseId && headId && baseId !== headId ? 'compare' : 'runs');
  const [optimisticTab, commitTab] = useOptimisticValue(activeTab);

  const setSearch = (patch: EvalSearchPatch, replace = false) => {
    const next = Object.fromEntries(
      Object.entries({ ...search, ...patch }).filter(([, v]) => v !== undefined),
    ) as EvalSearch;
    void navigate({ to: '/eval', search: next, replace });
  };
  const setAgentId = (next: string) => {
    if (next === (effectiveAgentId ?? '') && !missingAgent) return;
    setSearch({
      agent: next || undefined,
      run: undefined,
      caseId: undefined,
      base: undefined,
      head: undefined,
      failedOnly: undefined,
    });
  };

  const cases = useEvalCases(effectiveAgentId);
  const caseItems = cases.data?.pages.flatMap((p) => p.items) ?? [];
  const runs = useEvalRuns(effectiveAgentId);
  const runItems = runs.data?.pages.flatMap((p) => p.items) ?? [];
  const start = useStartEvalRun();
  const cancel = useCancelEvalRun();
  const removeCase = useDeleteEvalCase();
  const importDataset = useImportEvalDataset();

  const [exporting, setExporting] = useState(false);
  const [creatingAgentId, setCreatingAgentId] = useState<string | null>(null);
  const [samplingAgentId, setSamplingAgentId] = useState<string | null>(null);
  const [sampleCandidate, setSampleCandidate] = useState<EvalSampleCandidate | null>(null);
  const [editing, setEditing] = useState<EvalCase | null>(null);
  const [deleting, setDeleting] = useState<EvalCase | null>(null);
  const createBtnRef = useRef<HTMLButtonElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const finalFocus = () =>
    triggerRef.current?.isConnected ? triggerRef.current : createBtnRef.current;

  const runningRun = effectiveAgentId ? runItems.find((r) => r.status === 'running') : undefined;
  const terminalRuns = runItems.filter((r) => r.status !== 'running');
  const startReason =
    (
      [
        [start.isPending, '正在启动评估'],
        [Boolean(runningRun), '已有评估正在运行，请等待结束或先停止'],
        [agents.isPending, '专家加载中，稍后再试'],
        [agents.isError, '专家加载失败，请重试'],
        [missingAgent, '所选专家不存在，请清除筛选或重新选择'],
        [!effectiveAgentId, '先创建一个专家'],
        [
          target === 'published' &&
            agentDetail.data !== undefined &&
            agentDetail.data.publishedVersion == null,
          '该专家尚未发布，请先发布或选择当前草稿',
        ],
        [effectiveAgentId !== null && access.isPending, '正在检查评估权限，稍后再试'],
        [
          effectiveAgentId !== null && access.isError && access.data === undefined,
          '评估权限加载失败，请重试',
        ],
        [!canExecuteEval, '当前账户没有执行该专家评估的权限'],
        [cases.isPending, '用例加载中，稍后再试'],
        [cases.isError && !cases.isFetchNextPageError, '用例加载失败，请重试'],
        [cases.isSuccess && !caseItems.length, '先新建至少一个用例'],
      ] as const
    ).find(([cond]) => cond)?.[1] ?? null;

  const exportJson = async () => {
    if (!effectiveAgentId) return;
    setExporting(true);
    try {
      downloadJson(await api.exportEvalDataset(effectiveAgentId), 'eval-cases.json');
    } catch (err) {
      toastError(err);
    } finally {
      setExporting(false);
    }
  };

  const importJson = async (file: File) => {
    if (!effectiveAgentId || !selectedAgent) return;
    if (file.size > 1_048_576)
      return toastError(new Error('评估用例文件不能超过 1 MiB，请拆分后重试。'));
    let raw: unknown;
    try {
      raw = JSON.parse(await file.text());
    } catch {
      return toastError(new Error('文件不是有效的 JSON，请选择由「导出 JSON」生成的用例文件。'));
    }
    const parsed = evalDatasetSchema.safeParse(raw);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      const at = first?.path.join('.');
      return toastError(
        new Error(
          `文件格式不符合评估用例数据集${at ? `（${at}）` : ''}：${first?.message ?? '校验失败'}`,
        ),
      );
    }
    try {
      const res = await importDataset.mutateAsync({
        agentId: effectiveAgentId,
        dataset: parsed.data,
      });
      toastSuccess(
        `已向「${selectedAgent.name}」导入 ${res.imported} 条用例，跳过 ${res.skipped} 条`,
      );
      for (const w of res.warnings) toast.info(w);
    } catch (err) {
      toastError(err);
    }
  };

  const ctx: EvalCtx = {
    runs,
    cases,
    runItems,
    caseItems,
    canManage: hasAnyGrant(perms, 'eval.manage'),
    canRead: hasAnyGrant(perms, 'eval.read'),
    canExecute: canExecuteEval,
    canReadRuns: can(me.data, 'runs.read'),
    createButtonRef: createBtnRef,
    importPending: importDataset.isPending,
    exporting,
    setSearch,
    onImportFile: (f) => void importJson(f),
    onExportJson: () => void exportJson(),
    onCreateCase: (el) => {
      triggerRef.current = el;
      setCreatingAgentId(effectiveAgentId);
    },
    onSampleRuns: (el) => {
      triggerRef.current = el;
      setSamplingAgentId(effectiveAgentId);
    },
    onEditCase: (tc, el) => {
      triggerRef.current = el;
      setEditing(tc);
    },
    onDeleteCase: (tc, el) => {
      triggerRef.current = el;
      setDeleting(tc);
    },
  };

  return (
    <Page>
      <PageTopbar>
        <PageHeader
          title="评估"
          eyebrow={
            <div className="flex flex-wrap items-center gap-2">
              <FilterSelect
                value={effectiveAgentId ?? ''}
                onValueChange={setAgentId}
                options={(agents.data ?? []).map((a) => ({ value: a.id, label: a.name }))}
                label="按专家筛选"
                className="w-40"
              />
              <SegmentedToggle<EvalTarget>
                label="评估目标"
                value={target}
                onChange={setTarget}
                options={[
                  { value: 'published', label: '线上版本' },
                  {
                    value: 'draft',
                    label: agentDetail.data?.hasDraft ? '当前草稿 · 有改动' : '当前草稿',
                  },
                ]}
              />
            </div>
          }
          actions={
            <>
              {runningRun && (
                <span className="text-xs text-muted-foreground">
                  当前用例可能继续执行；停止后不再开始后续用例。
                </span>
              )}
              {runningRun && canExecuteEval && (
                <Button
                  variant="outline"
                  disabled={cancel.isPending}
                  aria-busy={cancel.isPending}
                  onClick={() =>
                    cancel.mutate(runningRun.id, {
                      onSuccess: () =>
                        toastSuccess(
                          '已处理停止请求；运行已结束时保持原状态，当前用例可能仍在执行。',
                        ),
                      onError: toastError,
                    })
                  }
                >
                  <CircleStop data-icon="inline-start" aria-hidden="true" />
                  {cancel.isPending ? '停止中…' : '停止后续用例'}
                </Button>
              )}
              {startReason && (
                <span id="eval-start-reason" className="text-xs text-muted-foreground">
                  {startReason}
                </span>
              )}
              {canExecuteEval && (
                <Button
                  disabled={startReason !== null}
                  aria-busy={start.isPending}
                  aria-describedby={startReason ? 'eval-start-reason' : undefined}
                  onClick={() =>
                    effectiveAgentId &&
                    !startReason &&
                    start.mutate(
                      { agentId: effectiveAgentId, target },
                      {
                        onSuccess: () => toastSuccess('评估已开始，结果会自动刷新'),
                        onError: toastError,
                      },
                    )
                  }
                >
                  <Play data-icon="inline-start" aria-hidden="true" />
                  {start.isPending ? '启动中…' : '运行评估'}
                </Button>
              )}
            </>
          }
        />

        <div className="border-b">
          <Tabs<EvalTab>
            value={optimisticTab}
            onValueChange={(next, d) => {
              if (next === optimisticTab) return d.cancel();
              commitTab(next, () => navigate({ to: '/eval', search: { ...search, tab: next } }));
            }}
          >
            <TabsList variant="line" aria-label="评估分区">
              <TabsTrigger value="runs">
                {runningRun && <span className="size-1.5 rounded-full bg-fg" aria-hidden="true" />}
                评估运行
                {effectiveAgentId && runs.isSuccess && (
                  <span className="font-mono text-xs tabular-nums text-muted-foreground">
                    {runItems.length}
                    {runs.hasNextPage ? '+' : ''}
                  </span>
                )}
              </TabsTrigger>
              <TabsTrigger value="cases">
                用例集
                {effectiveAgentId && cases.isSuccess && (
                  <span className="font-mono text-xs tabular-nums text-muted-foreground">
                    {caseItems.length}
                    {cases.hasNextPage ? '+' : ''}
                  </span>
                )}
              </TabsTrigger>
              <TabsTrigger value="compare">运行对比</TabsTrigger>
            </TabsList>
          </Tabs>
        </div>
      </PageTopbar>

      <PageBody>
        {access.isError && (
          <ErrorState
            error={access.error}
            title={
              access.data === undefined ? '评估权限没有加载出来' : '权限刷新失败，保留上次结果'
            }
            onRetry={() => void access.refetch()}
          />
        )}
        {agents.isPending ? (
          <LoadingState rows={3} />
        ) : agents.isError ? (
          <ErrorState error={agents.error} onRetry={() => void agents.refetch()} />
        ) : missingAgent ? (
          <EmptyState
            variant="filter"
            scale="section"
            title="所选专家不存在"
            description="链接中的专家可能已被删除，请清除筛选或重新选择专家。"
            activeFilters={[
              { key: 'agent', label: '专家', value: agentId, onRemove: () => setAgentId('') },
            ]}
            action={
              <Button variant="outline" size="sm" onClick={() => setAgentId('')}>
                清除专家筛选
              </Button>
            }
          />
        ) : !effectiveAgentId ? (
          <EmptyState
            variant="stage"
            scale="page"
            specimen="eval"
            title="还没有可评估的专家"
            description="先创建一位专家，再为其添加评估用例并运行回归测试。"
            action={
              <Link to="/agents" className={buttonVariants()}>
                前往创建专家
              </Link>
            }
          />
        ) : activeTab === 'runs' ? (
          <EvalRunsTab ctx={ctx} selectedRunId={search.run ?? null} />
        ) : activeTab === 'cases' ? (
          <EvalCasesTab
            ctx={ctx}
            selectedCaseId={search.caseId ?? null}
            query={search.q ?? ''}
            filter={search.filter ?? 'all'}
          />
        ) : (
          <EvalCompareTab
            ctx={ctx}
            baseId={baseId}
            headId={headId}
            diff={search.diff ?? 'changed'}
            runs={terminalRuns}
          />
        )}
      </PageBody>

      {creatingAgentId && (
        <CaseDialog
          agentId={creatingAgentId}
          finalFocus={finalFocus}
          onClose={() => setCreatingAgentId(null)}
        />
      )}
      {editing && (
        <CaseDialog testCase={editing} finalFocus={finalFocus} onClose={() => setEditing(null)} />
      )}
      {samplingAgentId && (
        <SampleRunsDialog
          agentId={samplingAgentId}
          finalFocus={finalFocus}
          onConvert={(c) => {
            setSamplingAgentId(null);
            setSampleCandidate(c);
          }}
          onClose={() => setSamplingAgentId(null)}
        />
      )}
      {sampleCandidate && (
        <EvalFromRunDialog
          runId={sampleCandidate.runId}
          conversationTitle={sampleCandidate.title}
          prompt={sampleCandidate.prompt}
          finalFocus={finalFocus}
          onClose={() => setSampleCandidate(null)}
        />
      )}
      {deleting && (
        <ConfirmDialog
          open
          title="删除用例"
          description={`将删除「${deleting.name}」，后续评估不再执行此用例；已有的历史评估结果会保留。`}
          onClose={() => setDeleting(null)}
          {...defined({ finalFocus })}
          onConfirm={async () => {
            await removeCase.mutateAsync(deleting.id);
            toastSuccess('用例已删除');
          }}
        />
      )}
    </Page>
  );
}
