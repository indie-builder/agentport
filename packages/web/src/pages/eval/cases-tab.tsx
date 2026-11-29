import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { Download, EllipsisVertical, Plus, Shuffle, Upload } from 'lucide-react';
import { type RefObject, useEffect, useRef, useState } from 'react';
import {
  ListStateBoundary,
  MappedStatusBadge,
  type StatusMapEntry,
} from '../../components/list-scaffold.js';
import { PageToolbar } from '../../components/page.js';
import { SearchInput } from '../../components/search-input.js';
import { type EmptyFilterChip, ErrorState } from '../../components/states.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { createFileInputController, FileInput } from '../../components/ui/file-input.js';
import {
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
} from '../../components/ui/segmented-control.js';
import { ApiError, type EvalCase } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import type { useEvalCases } from '../../lib/queries.js';
import { CaseInspector } from './case-inspector.js';

type CaseFilter = 'all' | 'llm' | 'contains' | 'tools';

const filterOptions: readonly { value: CaseFilter; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'llm', label: 'LLM 评判' },
  { value: 'contains', label: '包含匹配' },
  { value: 'tools', label: '含工具约束' },
];

const judgeModeMap: Record<EvalCase['judgeMode'], StatusMapEntry> = {
  llm: { label: 'LLM 评判', tone: 'default' },
  contains: { label: '包含匹配', tone: 'default' },
};

export function EvalCasesTab({
  cases,
  caseItems,
  casesEmpty,
  selectedCaseId,
  onSelectCase,
  query,
  filter,
  onSearchChange,
  canManageEval,
  canReadEval,
  canReadRuns,
  createButtonRef,
  importPending,
  exporting,
  onImportFile,
  onExportJson,
  onOpenCreateCase,
  onOpenSampleRuns,
  onEditCase,
  onDeleteCase,
}: {
  cases: ReturnType<typeof useEvalCases>;
  caseItems: EvalCase[];
  casesEmpty: boolean;
  selectedCaseId: string | null;
  onSelectCase: (caseId: string) => void;
  query: string;
  filter: CaseFilter;
  onSearchChange: (patch: { q?: string | undefined; filter?: CaseFilter | undefined }) => void;
  canManageEval: boolean;
  canReadEval: boolean;
  canReadRuns: boolean;
  createButtonRef: RefObject<HTMLButtonElement | null>;
  importPending: boolean;
  exporting: boolean;
  onImportFile: (file: File) => void;
  onExportJson: () => void;
  onOpenCreateCase: (trigger: HTMLElement) => void;
  onOpenSampleRuns: (trigger: HTMLElement) => void;
  onEditCase: (testCase: EvalCase, trigger: HTMLElement) => void;
  onDeleteCase: (testCase: EvalCase, trigger: HTMLElement) => void;
}) {
  const [importController] = useState(createFileInputController);
  const [queryDraft, setQueryDraft] = useState(query);
  const [composing, setComposing] = useState(false);
  const lastSyncedQuery = useRef(query);
  const tabRootRef = useRef<HTMLDivElement>(null);
  const onSearchChangeRef = useRef(onSearchChange);
  onSearchChangeRef.current = onSearchChange;

  useEffect(() => {
    const node = tabRootRef.current;
    if (!node) return;
    const onStart = (): void => setComposing(true);
    const onEnd = (): void => setComposing(false);
    node.addEventListener('compositionstart', onStart);
    node.addEventListener('compositionend', onEnd);
    return () => {
      node.removeEventListener('compositionstart', onStart);
      node.removeEventListener('compositionend', onEnd);
    };
  }, []);

  useEffect(() => {
    if (query === lastSyncedQuery.current) return;
    lastSyncedQuery.current = query;
    setQueryDraft(query);
  }, [query]);

  useEffect(() => {
    if (composing) return;
    const trimmed = queryDraft.trim();
    if (trimmed === lastSyncedQuery.current) return;
    const timer = window.setTimeout(() => {
      lastSyncedQuery.current = trimmed;
      onSearchChangeRef.current({ q: trimmed === '' ? undefined : trimmed });
    }, 200);
    return () => window.clearTimeout(timer);
  }, [queryDraft, composing]);

  const clearQuery = (): void => {
    lastSyncedQuery.current = '';
    setQueryDraft('');
    onSearchChange({ q: undefined });
  };

  const clearAllFilters = (): void => {
    lastSyncedQuery.current = '';
    setQueryDraft('');
    onSearchChange({ q: undefined, filter: undefined });
  };

  const normalizedQuery = queryDraft.trim().toLowerCase();
  const activeFilters: EmptyFilterChip[] = [
    ...(queryDraft.trim()
      ? [{ key: 'query', label: '搜索', value: queryDraft.trim(), onRemove: clearQuery }]
      : []),
    ...(filter !== 'all'
      ? [
          {
            key: 'filter',
            label: '类型',
            value: filterOptions.find((option) => option.value === filter)?.label ?? filter,
            onRemove: () => onSearchChange({ filter: undefined }),
          },
        ]
      : []),
  ];
  const filteredCases = caseItems.filter((item) => {
    if (filter === 'llm' && item.judgeMode !== 'llm') return false;
    if (filter === 'contains' && item.judgeMode !== 'contains') return false;
    if (
      filter === 'tools' &&
      !(item.expectedTools && item.expectedTools.length > 0) &&
      !(item.forbiddenTools && item.forbiddenTools.length > 0)
    ) {
      return false;
    }
    if (!normalizedQuery) return true;
    return (
      item.name.toLowerCase().includes(normalizedQuery) ||
      item.prompt.toLowerCase().includes(normalizedQuery)
    );
  });

  const activeCase =
    filteredCases.find((item) => item.id === selectedCaseId) ?? filteredCases[0] ?? null;

  return (
    <div ref={tabRootRef} className="flex min-w-0 flex-col gap-4">
      <PageToolbar>
        <FileInput
          controller={importController}
          aria-label="导入评估用例文件"
          accept=".json,application/json"
          disabled={importPending}
          className="contents"
          onValueChange={(files, details) => {
            details.cancel();
            const file = files[0];
            if (file) onImportFile(file);
          }}
        />
        <SearchInput
          value={queryDraft}
          onChange={setQueryDraft}
          label="搜索用例"
          placeholder="搜索用例名称或 Prompt…"
          className="w-full sm:w-56"
        />
        <SegmentedControl<CaseFilter>
          size="sm"
          aria-label="筛选用例类型"
          value={filter}
          onValueChange={(next) => {
            if (next !== null) onSearchChange({ filter: next === 'all' ? undefined : next });
          }}
        >
          <SegmentedControlIndicator />
          {filterOptions.map((option) => (
            <SegmentedControlItem key={option.value} value={option.value}>
              {option.label}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {canManageEval && !casesEmpty ? (
            <Button
              variant="outline"
              size="sm"
              ref={createButtonRef}
              onClick={(event) => onOpenCreateCase(event.currentTarget)}
            >
              <Plus data-icon="inline-start" aria-hidden="true" />
              新建用例
            </Button>
          ) : null}
          {canManageEval && canReadRuns ? (
            <Button
              variant="outline"
              size="sm"
              onClick={(event) => onOpenSampleRuns(event.currentTarget)}
            >
              <Shuffle data-icon="inline-start" aria-hidden="true" />
              从运行抽样
            </Button>
          ) : null}
          {canManageEval || canReadEval ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="用例更多操作"
                    disabled={importPending || exporting}
                    aria-busy={importPending || exporting}
                  >
                    <EllipsisVertical aria-hidden="true" />
                  </Button>
                }
              />
              <DropdownMenuContent align="end" sideOffset={4} className="w-40">
                <DropdownMenuGroup>
                  {canManageEval ? (
                    <DropdownMenuItem
                      disabled={importPending}
                      onSelect={() => importController.open()}
                    >
                      <Upload aria-hidden="true" />
                      {importPending ? '导入中…' : '导入 JSON'}
                    </DropdownMenuItem>
                  ) : null}
                  {canReadEval ? (
                    <DropdownMenuItem
                      disabled={exporting || caseItems.length === 0}
                      title={casesEmpty ? '至少新建一条用例后可导出' : undefined}
                      onSelect={onExportJson}
                    >
                      <Download aria-hidden="true" />
                      {exporting ? '导出中…' : '导出 JSON'}
                    </DropdownMenuItem>
                  ) : null}
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>
      </PageToolbar>

      <ListStateBoundary
        isLoading={cases.isPending}
        error={cases.isError && !cases.isFetchNextPageError ? cases.error : undefined}
        onRetry={() => void cases.refetch()}
        loadingRows={3}
        isEmpty={filteredCases.length === 0}
        isFiltered={!casesEmpty && caseItems.length > 0}
        activeFilters={activeFilters}
        onClearFilters={clearAllFilters}
        filteredEmpty={{
          title: '没有匹配的用例',
          description: '尝试调整搜索词或筛选条件。',
          action: (
            <Button variant="outline" size="sm" onClick={clearAllFilters}>
              重置筛选
            </Button>
          ),
        }}
        empty={{
          specimen: 'eval',
          title: '添加第一条评估用例',
          description: '用固定输入与预期标准持续回归验证专家表现。',
          action: canManageEval ? (
            <Button
              variant="outline"
              size="sm"
              ref={createButtonRef}
              onClick={(event) => onOpenCreateCase(event.currentTarget)}
            >
              <Plus data-icon="inline-start" aria-hidden="true" />
              新建用例
            </Button>
          ) : undefined,
          footer: canManageEval ? undefined : '当前账户没有维护该专家用例的权限。',
        }}
      >
        <div className="grid min-w-0 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_420px]">
          <div className="flex min-w-0 flex-col gap-3">
            <ul className="divide-y overflow-hidden rounded-xl border bg-surface">
              {filteredCases.map((testCase) => {
                const isSelected = activeCase?.id === testCase.id;
                const expectedCount = testCase.expectedTools?.length ?? 0;
                const forbiddenCount = testCase.forbiddenTools?.length ?? 0;
                return (
                  <li key={testCase.id}>
                    <ButtonPrimitive
                      aria-current={isSelected ? 'true' : undefined}
                      onClick={() => onSelectCase(testCase.id)}
                      className={cn(
                        'flex w-full flex-col gap-1.5 px-3.5 py-3 text-left transition-colors duration-150 ease-out-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        isSelected ? 'bg-selected text-selected-foreground' : 'hover:bg-hover',
                      )}
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="min-w-0 flex-1 text-sm font-medium text-fg [overflow-wrap:anywhere]">
                          {testCase.name}
                        </span>
                        <MappedStatusBadge value={testCase.judgeMode} map={judgeModeMap} />
                        {expectedCount > 0 ? (
                          <Badge variant="secondary">预期 {expectedCount} 工具</Badge>
                        ) : null}
                        {forbiddenCount > 0 ? (
                          <Badge variant="destructive">禁止 {forbiddenCount} 工具</Badge>
                        ) : null}
                      </div>
                      <p className="line-clamp-2 whitespace-pre-wrap text-xs text-muted-foreground">
                        {testCase.prompt}
                      </p>
                    </ButtonPrimitive>
                  </li>
                );
              })}
            </ul>

            {cases.isFetchNextPageError ? (
              <ErrorState
                error={cases.error}
                onRetry={() =>
                  cases.error instanceof ApiError &&
                  cases.error.code === 'INVALID_INPUT' &&
                  cases.error.path === '/cursor'
                    ? void cases.refetch()
                    : void cases.fetchNextPage()
                }
                title="下一页加载失败，保留已加载的用例"
              />
            ) : cases.hasNextPage ? (
              <div className="flex justify-center">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={cases.isFetchingNextPage}
                  aria-busy={cases.isFetchingNextPage}
                  onClick={() => void cases.fetchNextPage()}
                >
                  {cases.isFetchingNextPage ? '加载中…' : '加载更多'}
                </Button>
              </div>
            ) : null}
          </div>

          <CaseInspector
            testCase={activeCase}
            canManage={canManageEval}
            onEdit={onEditCase}
            onDelete={onDeleteCase}
          />
        </div>
      </ListStateBoundary>
    </div>
  );
}
