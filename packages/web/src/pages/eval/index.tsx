import { type EvalDataset, evalDatasetSchema } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { CircleStop, Play } from 'lucide-react';
import { useRef, useState } from 'react';
import type { z } from 'zod';
import { FilterSelect } from '../../components/filter-select.js';
import {
  ActionConfirm,
  ListStateBoundary,
  useActionConfirm,
} from '../../components/list-scaffold.js';
import { Page, PageBody, PageHeader, PageTopbar } from '../../components/page.js';
import { ErrorState } from '../../components/states.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import {
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
} from '../../components/ui/segmented-control.js';
import { Tabs, TabsList, TabsTrigger } from '../../components/ui/tabs.js';
import { can, hasAnyGrant } from '../../lib/access.js';
import { api, type EvalCase, type EvalTarget } from '../../lib/api.js';
import { downloadJson } from '../../lib/browser-files.js';
import {
  meQuery,
  useAgentAccess,
  useAgentDetail,
  useCancelEvalRun,
  useDeleteEvalCase,
  useEvalCases,
  useEvalRuns,
  useExperts,
  useImportEvalDataset,
  useStartEvalRun,
} from '../../lib/queries.js';
import { buildFilterChips } from '../../lib/search.js';
import { toast, toastError, toastSuccess } from '../../lib/toast.js';
import { useOptimisticValue } from '../../lib/use-optimistic-value.js';
import type { evalSearchSchema } from '../../routes/-search.js';
import { EvalCasesTab } from './cases-tab.js';
import { EvalCompareTab } from './compare-tab.js';
import { EvalDialogs, type EvalModal } from './eval-dialogs.js';
import { EvalRunsTab } from './runs-tab.js';

export type EvalTab = 'runs' | 'cases' | 'compare';
type EvalDiffFilter = 'changed' | 'regressed' | 'all';
type EvalSearchPatch = {
  agent?: string | undefined;
  tab?: EvalTab | undefined;
  run?: string | undefined;
  failedOnly?: string | undefined;
  caseId?: string | undefined;
  base?: string | undefined;
  head?: string | undefined;
  diff?: EvalDiffFilter | undefined;
};

type EvalSearch = z.infer<typeof evalSearchSchema>;
type EvalSearchUpdate = EvalSearchPatch & Partial<Pick<EvalSearch, 'q' | 'filter'>>;

async function parseEvalDatasetFile(file: File): Promise<EvalDataset> {
  if (file.size > 1_048_576) throw new Error('评估用例文件不能超过 1 MiB，请拆分后重试。');
  let raw: unknown;
  try {
    raw = JSON.parse(await file.text());
  } catch {
    throw new Error('文件不是有效的 JSON，请选择由「导出 JSON」生成的用例文件。');
  }
  const parsed = evalDatasetSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const at = first?.path.join('.');
    throw new Error(
      `文件格式不符合评估用例数据集${at ? `（${at}）` : ''}：${first?.message ?? '校验失败'}`,
    );
  }
  return parsed.data;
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
  const permissions = access.data?.permissionIds ?? [];
  const canReadEval = hasAnyGrant(permissions, 'eval.read');
  const canManageEval = hasAnyGrant(permissions, 'eval.manage');
  const canExecuteEval = hasAnyGrant(permissions, 'eval.execute');
  const canReadRuns = can(me.data, 'runs.read');
  const agentDetail = useAgentDetail(
    effectiveAgentId,
    hasAnyGrant(permissions, 'agents.config.read'),
  );
  const hasDraft = agentDetail.data?.hasDraft === true;
  const missingPublished =
    agentDetail.data !== undefined && agentDetail.data.publishedVersion == null;
  const [target, setTarget] = useState<EvalTarget>('published');
  const missingAgent = agents.isSuccess && Boolean(agentId) && !selectedAgent;
  const baseId = search.base ?? null;
  const headId = search.head ?? null;
  const activeTab: EvalTab =
    search.tab ?? (baseId !== null && headId !== null && baseId !== headId ? 'compare' : 'runs');
  const [optimisticTab, commitTab] = useOptimisticValue(activeTab);

  const setSearch = (patch: EvalSearchUpdate, replace = false) => {
    const next = Object.fromEntries(
      Object.entries({ ...search, ...patch }).filter(([, v]) => v !== undefined),
    ) as EvalSearch;
    void navigate({ to: '/eval', search: next, replace });
  };

  const setAgentId = (next: string) => {
    if (next !== (effectiveAgentId ?? '') || missingAgent) {
      setSearch({
        agent: next || undefined,
        run: undefined,
        caseId: undefined,
        base: undefined,
        head: undefined,
        failedOnly: undefined,
      });
    }
  };

  const cases = useEvalCases(effectiveAgentId);
  const caseItems = cases.data?.pages.flatMap((page) => page.items) ?? [];
  const casesEmpty = cases.isSuccess && caseItems.length === 0;
  const runs = useEvalRuns(effectiveAgentId);
  const runItems = runs.data?.pages.flatMap((page) => page.items) ?? [];
  const importDataset = useImportEvalDataset();
  const deleteCase = useDeleteEvalCase();
  const startRun = useStartEvalRun();
  const cancelRun = useCancelEvalRun();

  const [exporting, setExporting] = useState(false);
  const [modal, setModal] = useState<EvalModal>(null);
  const createButtonRef = useRef<HTMLButtonElement>(null);
  const dialogTriggerRef = useRef<HTMLElement | null>(null);
  const finalFocus = () =>
    dialogTriggerRef.current?.isConnected ? dialogTriggerRef.current : createButtonRef.current;

  const confirmDeleteCase = useActionConfirm<EvalCase>(async (testCase) => {
    await deleteCase.mutateAsync(testCase.id);
    toastSuccess('用例已删除');
  });

  const runningRun = effectiveAgentId
    ? runItems.find((run) => run.status === 'running')
    : undefined;
  const terminalRuns = runItems.filter((run) => run.status !== 'running');

  const disabledReason =
    (
      [
        [startRun.isPending, '正在启动评估'],
        [Boolean(runningRun), '已有评估正在运行，请等待结束或先停止'],
        [agents.isPending, '专家加载中，稍后再试'],
        [agents.isError, '专家加载失败，请重试'],
        [missingAgent, '所选专家不存在，请清除筛选或重新选择'],
        [!effectiveAgentId, '先创建一个专家'],
        [target === 'published' && missingPublished, '该专家尚未发布，请先发布或选择当前草稿'],
        [effectiveAgentId !== null && access.isPending, '正在检查评估权限，稍后再试'],
        [
          effectiveAgentId !== null && access.isError && access.data === undefined,
          '评估权限加载失败，请重试',
        ],
        [!canExecuteEval, '当前账户没有执行该专家评估的权限'],
        [cases.isPending, '用例加载中，稍后再试'],
        [cases.isError && !cases.isFetchNextPageError, '用例加载失败，请重试'],
        [casesEmpty, '先新建至少一个用例'],
      ] as Array<[boolean, string]>
    ).find(([cond]) => cond)?.[1] ?? null;

  const exportJson = async () => {
    if (!effectiveAgentId) return;
    setExporting(true);
    try {
      downloadJson(await api.exportEvalDataset(effectiveAgentId), 'eval-cases.json');
    } catch (error) {
      toastError(error);
    } finally {
      setExporting(false);
    }
  };

  const importJson = async (targetAgentId: string, targetAgentName: string, file: File) => {
    try {
      const result = await importDataset.mutateAsync({
        agentId: targetAgentId,
        dataset: await parseEvalDatasetFile(file),
      });
      toastSuccess(
        `已向「${targetAgentName}」导入 ${result.imported} 条用例，跳过 ${result.skipped} 条`,
      );
      for (const warning of result.warnings) toast.info(warning);
    } catch (error) {
      toastError(error);
    }
  };

  const openModal = (next: EvalModal, trigger: HTMLElement) => {
    dialogTriggerRef.current = trigger;
    setModal(next);
  };

  const activeFilters = buildFilterChips([
    missingAgent
      ? { key: 'agent', label: '专家', value: agentId, onRemove: () => setAgentId('') }
      : null,
  ]);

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
              <SegmentedControl<EvalTarget>
                size="sm"
                aria-label="评估目标"
                value={target}
                onValueChange={(next) => next !== null && setTarget(next)}
              >
                <SegmentedControlIndicator />
                <SegmentedControlItem value="published">线上版本</SegmentedControlItem>
                <SegmentedControlItem value="draft">
                  当前草稿
                  {hasDraft ? <span className="ml-1 text-muted-foreground">· 有改动</span> : null}
                </SegmentedControlItem>
              </SegmentedControl>
            </div>
          }
          actions={
            <>
              {runningRun ? (
                <span className="text-xs text-muted-foreground">
                  当前用例可能继续执行；停止后不再开始后续用例。
                </span>
              ) : null}
              {runningRun && canExecuteEval ? (
                <Button
                  variant="outline"
                  onClick={() =>
                    cancelRun.mutate(runningRun.id, {
                      onSuccess: () =>
                        toastSuccess(
                          '已处理停止请求；运行已结束时保持原状态，当前用例可能仍在执行。',
                        ),
                      onError: toastError,
                    })
                  }
                  disabled={cancelRun.isPending}
                  aria-busy={cancelRun.isPending}
                >
                  <CircleStop data-icon="inline-start" aria-hidden="true" />
                  {cancelRun.isPending ? '停止中…' : '停止后续用例'}
                </Button>
              ) : null}
              {disabledReason ? (
                <span id="eval-start-reason" className="text-xs text-muted-foreground">
                  {disabledReason}
                </span>
              ) : null}
              {canExecuteEval ? (
                <Button
                  onClick={() =>
                    effectiveAgentId &&
                    disabledReason === null &&
                    startRun.mutate(
                      { agentId: effectiveAgentId, target },
                      {
                        onSuccess: () => toastSuccess('评估已开始，结果会自动刷新'),
                        onError: toastError,
                      },
                    )
                  }
                  disabled={disabledReason !== null}
                  aria-busy={startRun.isPending}
                  aria-describedby={disabledReason ? 'eval-start-reason' : undefined}
                >
                  <Play data-icon="inline-start" aria-hidden="true" />
                  {startRun.isPending ? '启动中…' : '运行评估'}
                </Button>
              ) : null}
            </>
          }
        />

        <div className="border-b">
          <Tabs<EvalTab>
            value={optimisticTab}
            onValueChange={(next, details) => {
              if (next === optimisticTab) return details.cancel();
              commitTab(next, () => navigate({ to: '/eval', search: { ...search, tab: next } }));
            }}
          >
            <TabsList variant="line" aria-label="评估分区">
              <TabsTrigger value="runs">
                {runningRun ? (
                  <span className="size-1.5 rounded-full bg-fg" aria-hidden="true" />
                ) : null}
                评估运行
                {effectiveAgentId && runs.isSuccess ? (
                  <span className="font-mono text-xs tabular-nums text-muted-foreground">
                    {runItems.length}
                    {runs.hasNextPage ? '+' : ''}
                  </span>
                ) : null}
              </TabsTrigger>
              <TabsTrigger value="cases">
                用例集
                {effectiveAgentId && cases.isSuccess ? (
                  <span className="font-mono text-xs tabular-nums text-muted-foreground">
                    {caseItems.length}
                    {cases.hasNextPage ? '+' : ''}
                  </span>
                ) : null}
              </TabsTrigger>
              <TabsTrigger value="compare">运行对比</TabsTrigger>
            </TabsList>
          </Tabs>
        </div>
      </PageTopbar>

      <PageBody>
        {access.isError ? (
          <ErrorState
            error={access.error}
            title={
              access.data === undefined ? '评估权限没有加载出来' : '权限刷新失败，保留上次结果'
            }
            onRetry={() => void access.refetch()}
          />
        ) : null}

        <ListStateBoundary
          isLoading={agents.isPending}
          error={agents.error}
          onRetry={() => void agents.refetch()}
          loadingRows={3}
          isEmpty={missingAgent || !effectiveAgentId}
          isFiltered={missingAgent}
          activeFilters={activeFilters}
          onClearFilters={() => setAgentId('')}
          filteredEmpty={{
            title: '所选专家不存在',
            description: '链接中的专家可能已被删除，请清除筛选或重新选择专家。',
            action: (
              <Button variant="outline" size="sm" onClick={() => setAgentId('')}>
                清除专家筛选
              </Button>
            ),
          }}
          empty={{
            scale: 'page',
            specimen: 'eval',
            title: '还没有可评估的专家',
            description: '先创建一位专家，再为其添加评估用例并运行回归测试。',
            action: (
              <Link to="/agents" className={buttonVariants()}>
                前往创建专家
              </Link>
            ),
          }}
        >
          {effectiveAgentId ? (
            activeTab === 'runs' ? (
              <EvalRunsTab
                runs={runs}
                cases={cases}
                canManageEval={canManageEval}
                canExecuteEval={canExecuteEval}
                canReadRuns={canReadRuns}
                selectedRunId={search.run ?? null}
                onSelectRun={(runId) => setSearch({ run: runId, failedOnly: undefined })}
                onClearRunSelection={() => setSearch({ run: undefined, failedOnly: undefined })}
                onCompareLatest={() =>
                  terminalRuns[1] &&
                  terminalRuns[0] &&
                  setSearch({ tab: 'compare', base: terminalRuns[1].id, head: terminalRuns[0].id })
                }
                onOpenCreateCase={(t) =>
                  openModal({ kind: 'create', agentId: effectiveAgentId }, t)
                }
                onOpenSampleRuns={(t) =>
                  openModal({ kind: 'sample', agentId: effectiveAgentId }, t)
                }
              />
            ) : activeTab === 'cases' ? (
              <EvalCasesTab
                cases={cases}
                selectedCaseId={search.caseId ?? null}
                onSelectCase={(caseId) => setSearch({ caseId })}
                query={search.q ?? ''}
                filter={search.filter ?? 'all'}
                onSearchChange={(patch) => setSearch(patch, true)}
                canManageEval={canManageEval}
                canReadEval={canReadEval}
                canReadRuns={canReadRuns}
                createButtonRef={createButtonRef}
                importPending={importDataset.isPending}
                exporting={exporting}
                onImportFile={(file) =>
                  selectedAgent && void importJson(effectiveAgentId, selectedAgent.name, file)
                }
                onExportJson={() => void exportJson()}
                onOpenCreateCase={(t) =>
                  openModal({ kind: 'create', agentId: effectiveAgentId }, t)
                }
                onOpenSampleRuns={(t) =>
                  openModal({ kind: 'sample', agentId: effectiveAgentId }, t)
                }
                onEditCase={(testCase, t) => openModal({ kind: 'edit', testCase }, t)}
                onDeleteCase={(testCase) => confirmDeleteCase.ask(testCase)}
              />
            ) : (
              <EvalCompareTab
                runs={runs}
                baseId={baseId}
                headId={headId}
                diff={search.diff ?? 'changed'}
                terminalRuns={terminalRuns}
                onChangeSearch={setSearch}
                onBackToRuns={() =>
                  setSearch({ tab: 'runs', base: undefined, head: undefined, diff: undefined })
                }
              />
            )
          ) : null}
        </ListStateBoundary>
      </PageBody>

      <EvalDialogs modal={modal} setModal={setModal} finalFocus={finalFocus} />
      <ActionConfirm
        state={confirmDeleteCase}
        title="删除用例"
        description={(testCase) =>
          `将删除「${testCase.name}」，后续评估不再执行此用例；已有的历史评估结果会保留。`
        }
      />
    </Page>
  );
}
