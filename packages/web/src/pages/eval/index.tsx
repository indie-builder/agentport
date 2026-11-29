import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import type { z } from 'zod';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { Page, PageBody, PageTopbar } from '../../components/page.js';
import { ErrorState } from '../../components/states.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import { Tabs, TabsList, TabsTrigger } from '../../components/ui/tabs.js';
import { can, hasAnyGrant } from '../../lib/access.js';
import { api, type EvalTarget } from '../../lib/api.js';
import { downloadJson } from '../../lib/browser-files.js';
import {
  meQuery,
  useAgentAccess,
  useAgentDetail,
  useEvalCases,
  useEvalRuns,
  useExperts,
  useImportEvalDataset,
} from '../../lib/queries.js';
import { toast, toastError, toastSuccess } from '../../lib/toast.js';
import { useOptimisticValue } from '../../lib/use-optimistic-value.js';
import type { evalSearchSchema } from '../../routes/-search.js';
import { EvalCasesTab } from './cases-tab.js';
import { EvalCompareTab } from './compare-tab.js';
import { EvalDialogs, type EvalModal } from './eval-dialogs.js';
import { EvalHeader } from './eval-header.js';
import { EvalRunsTab } from './runs-tab.js';
import {
  type EvalSearchPatch,
  type EvalTab,
  getEvalStartDisabledReason,
  parseEvalDatasetFile,
} from './shared.js';

type EvalSearch = z.infer<typeof evalSearchSchema>;
type EvalSearchUpdate = EvalSearchPatch & Partial<Pick<EvalSearch, 'q' | 'filter'>>;

export function EvalPage() {
  const agents = useExperts();
  const navigate = useNavigate();
  const search = useSearch({ from: '/_shell/eval' });
  const agentId = search.agent ?? '';
  const selectedAgent = agentId
    ? agents.data?.find((agent) => agent.id === agentId)
    : agents.data?.[0];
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

  const setSearch = (patch: EvalSearchUpdate, replace = false): void => {
    const next = Object.fromEntries(
      Object.entries({ ...search, ...patch }).filter(([, value]) => value !== undefined),
    ) as EvalSearch;
    void navigate({ to: '/eval', search: next, replace });
  };

  const setAgentId = (next: string): void => {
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
  const caseItems = cases.data?.pages.flatMap((page) => page.items) ?? [];
  const casesEmpty = cases.isSuccess && caseItems.length === 0;
  const runs = useEvalRuns(effectiveAgentId);
  const runItems = runs.data?.pages.flatMap((page) => page.items) ?? [];
  const importDataset = useImportEvalDataset();

  const [exporting, setExporting] = useState(false);
  const [modal, setModal] = useState<EvalModal>(null);
  const createButtonRef = useRef<HTMLButtonElement>(null);
  const dialogTriggerRef = useRef<HTMLElement | null>(null);
  const finalFocus = (): HTMLElement | null =>
    dialogTriggerRef.current?.isConnected ? dialogTriggerRef.current : createButtonRef.current;

  const runningRun = effectiveAgentId
    ? runItems.find((run) => run.status === 'running')
    : undefined;
  const terminalRuns = runItems.filter((run) => run.status !== 'running');
  const compareHead = terminalRuns[0];
  const compareBase = terminalRuns[1];

  const startDisabledReason = getEvalStartDisabledReason({
    hasRunning: Boolean(runningRun),
    agentsPending: agents.isPending,
    agentsError: agents.isError,
    missingAgent,
    effectiveAgentId,
    target,
    missingPublished,
    accessPending: effectiveAgentId !== null && access.isPending,
    accessFailed: effectiveAgentId !== null && access.isError && access.data === undefined,
    canExecuteEval,
    casesPending: cases.isPending,
    casesError: cases.isError && !cases.isFetchNextPageError,
    casesEmpty,
  });

  const exportJson = async (): Promise<void> => {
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

  const importJson = async (
    targetAgentId: string,
    targetAgentName: string,
    file: File,
  ): Promise<void> => {
    try {
      const dataset = await parseEvalDatasetFile(file);
      const result = await importDataset.mutateAsync({ agentId: targetAgentId, dataset });
      toastSuccess(
        `已向「${targetAgentName}」导入 ${result.imported} 条用例，跳过 ${result.skipped} 条`,
      );
      for (const warning of result.warnings) toast.info(warning);
    } catch (error) {
      toastError(error);
    }
  };

  const openModal = (next: EvalModal, trigger: HTMLElement): void => {
    dialogTriggerRef.current = trigger;
    setModal(next);
  };

  return (
    <Page>
      <PageTopbar>
        <EvalHeader
          agents={agents.data ?? []}
          effectiveAgentId={effectiveAgentId}
          onSelectAgent={setAgentId}
          target={target}
          onTargetChange={setTarget}
          hasDraft={hasDraft}
          runningRunId={runningRun?.id}
          canExecuteEval={canExecuteEval}
          startDisabledReason={startDisabledReason}
        />

        <div className="border-b">
          <Tabs<EvalTab>
            value={optimisticTab}
            onValueChange={(next, details) => {
              if (next === optimisticTab) {
                details.cancel();
                return;
              }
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
          activeFilters={
            missingAgent
              ? [{ key: 'agent', label: '专家', value: agentId, onRemove: () => setAgentId('') }]
              : undefined
          }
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
            <>
              {activeTab === 'runs' ? (
                <EvalRunsTab
                  runs={runs}
                  cases={cases}
                  runItems={runItems}
                  caseItems={caseItems}
                  casesEmpty={casesEmpty}
                  canManageEval={canManageEval}
                  canExecuteEval={canExecuteEval}
                  canReadRuns={canReadRuns}
                  selectedRunId={search.run ?? null}
                  onSelectRun={(runId) => setSearch({ run: runId, failedOnly: undefined })}
                  onClearRunSelection={() => setSearch({ run: undefined, failedOnly: undefined })}
                  onCompareLatest={() => {
                    if (compareBase && compareHead) {
                      setSearch({ tab: 'compare', base: compareBase.id, head: compareHead.id });
                    }
                  }}
                  onOpenCreateCase={(t) =>
                    openModal({ kind: 'create', agentId: effectiveAgentId }, t)
                  }
                  onOpenSampleRuns={(t) =>
                    openModal({ kind: 'sample', agentId: effectiveAgentId }, t)
                  }
                />
              ) : null}

              {activeTab === 'cases' ? (
                <EvalCasesTab
                  cases={cases}
                  caseItems={caseItems}
                  casesEmpty={casesEmpty}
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
                  onImportFile={(file) => {
                    if (selectedAgent) void importJson(effectiveAgentId, selectedAgent.name, file);
                  }}
                  onExportJson={() => void exportJson()}
                  onOpenCreateCase={(t) =>
                    openModal({ kind: 'create', agentId: effectiveAgentId }, t)
                  }
                  onOpenSampleRuns={(t) =>
                    openModal({ kind: 'sample', agentId: effectiveAgentId }, t)
                  }
                  onEditCase={(testCase, t) => openModal({ kind: 'edit', testCase }, t)}
                  onDeleteCase={(testCase, t) => openModal({ kind: 'delete', testCase }, t)}
                />
              ) : null}

              {activeTab === 'compare' ? (
                <EvalCompareTab
                  runsPending={runs.isPending}
                  runsError={runs.isError}
                  runsErrorValue={runs.error}
                  runsIsFetchNextPageError={runs.isFetchNextPageError}
                  onRetryRuns={() => void runs.refetch()}
                  baseId={baseId}
                  headId={headId}
                  diff={search.diff ?? 'changed'}
                  runs={terminalRuns}
                  onChangeSearch={setSearch}
                  onBackToRuns={() =>
                    setSearch({ tab: 'runs', base: undefined, head: undefined, diff: undefined })
                  }
                />
              ) : null}
            </>
          ) : null}
        </ListStateBoundary>
      </PageBody>

      <EvalDialogs modal={modal} setModal={setModal} finalFocus={finalFocus} />
    </Page>
  );
}
