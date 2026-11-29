import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { Download, EllipsisVertical, Pencil, Plus, Shuffle, Trash2, Upload } from 'lucide-react';
import { type RefObject, useEffect, useRef, useState } from 'react';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import {
  ListStateBoundary,
  MappedStatusBadge,
  type StatusMapEntry,
} from '../../components/list-scaffold.js';
import { PageToolbar } from '../../components/page.js';
import { SearchInput } from '../../components/search-input.js';
import { StatusBadge } from '../../components/status-badge.js';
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
import { formatDateTime } from '../../lib/format.js';
import type { useEvalCases } from '../../lib/queries.js';
import { buildFilterChips, matchesQuery } from '../../lib/search.js';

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

function CaseInspector({
  testCase,
  canManage,
  onEdit,
  onDelete,
}: {
  testCase: EvalCase | null;
  canManage: boolean;
  onEdit: (testCase: EvalCase, trigger: HTMLElement) => void;
  onDelete: (testCase: EvalCase) => void;
}) {
  if (!testCase) {
    return (
      <aside className="min-w-0 rounded-xl border bg-surface p-4 text-sm text-muted-foreground xl:sticky xl:top-0">
        选择左侧用例查看详情
      </aside>
    );
  }
  const textBlocks = [
    ['Prompt', testCase.prompt],
    [
      testCase.judgeMode === 'llm' ? '评判标准' : '期望包含',
      testCase.expectation ||
        (testCase.judgeMode === 'llm'
          ? '评判标准为空：仅要求有实质文本输出'
          : '期望为空：只要求有文本输出'),
    ],
  ] as const;
  const toolGroups = [
    ['预期调用工具', testCase.expectedTools ?? [], 'mono'],
    ['禁止调用工具', testCase.forbiddenTools ?? [], 'destructive'],
  ] as const;

  return (
    <aside className="min-w-0 rounded-xl border bg-surface p-4 xl:sticky xl:top-0">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1.5">
          <h2 className="min-w-0 break-words text-base font-medium text-fg">{testCase.name}</h2>
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge tone="default">
              {testCase.judgeMode === 'llm' ? 'LLM 评判' : '包含匹配'}
            </StatusBadge>
            <span className="text-xs text-muted-foreground">
              创建于 {formatDateTime(testCase.createdAt)}
            </span>
          </div>
        </div>
        {canManage ? (
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              variant="outline"
              size="sm"
              aria-label={`编辑 ${testCase.name}`}
              onClick={(e) => onEdit(testCase, e.currentTarget)}
            >
              <Pencil data-icon="inline-start" aria-hidden="true" /> 编辑
            </Button>
            <Button
              variant="destructive"
              size="sm"
              aria-label={`删除 ${testCase.name}`}
              onClick={() => onDelete(testCase)}
            >
              <Trash2 data-icon="inline-start" aria-hidden="true" /> 删除
            </Button>
          </div>
        ) : null}
      </div>

      <div className="mt-4 flex flex-col gap-4 border-t pt-4 text-sm">
        {textBlocks.map(([title, content]) => (
          <div key={title}>
            <div className="text-xs text-muted-foreground">{title}</div>
            <p className="mt-1 whitespace-pre-wrap break-words rounded-lg bg-sunken p-3 text-fg">
              {content}
            </p>
          </div>
        ))}
        {toolGroups.map(([title, tools, variant]) =>
          tools.length > 0 ? (
            <div key={title}>
              <div className="text-xs text-muted-foreground">{title}</div>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {tools.map((tool) => (
                  <Badge key={tool} variant={variant}>
                    {variant === 'destructive' ? <span className="font-mono">{tool}</span> : tool}
                  </Badge>
                ))}
              </div>
            </div>
          ) : null,
        )}
      </div>
    </aside>
  );
}

export function EvalCasesTab(p: {
  cases: ReturnType<typeof useEvalCases>;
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
  onDeleteCase: (testCase: EvalCase) => void;
}) {
  const caseItems = p.cases.data?.pages.flatMap((page) => page.items) ?? [];
  const casesEmpty = p.cases.isSuccess && caseItems.length === 0;
  const [importController] = useState(createFileInputController);
  const [queryDraft, setQueryDraft] = useState(p.query);
  const [composing, setComposing] = useState(false);
  const lastSyncedQuery = useRef(p.query);
  const tabRootRef = useRef<HTMLDivElement>(null);
  const onSearchChangeRef = useRef(p.onSearchChange);
  onSearchChangeRef.current = p.onSearchChange;

  useEffect(() => {
    const node = tabRootRef.current;
    if (!node) return;
    const onStart = () => setComposing(true);
    const onEnd = () => setComposing(false);
    node.addEventListener('compositionstart', onStart);
    node.addEventListener('compositionend', onEnd);
    return () => {
      node.removeEventListener('compositionstart', onStart);
      node.removeEventListener('compositionend', onEnd);
    };
  }, []);

  useEffect(() => {
    if (p.query === lastSyncedQuery.current) return;
    lastSyncedQuery.current = p.query;
    setQueryDraft(p.query);
  }, [p.query]);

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

  const clearQuery = () => {
    lastSyncedQuery.current = '';
    setQueryDraft('');
    p.onSearchChange({ q: undefined });
  };
  const clearAllFilters = () => {
    lastSyncedQuery.current = '';
    setQueryDraft('');
    p.onSearchChange({ q: undefined, filter: undefined });
  };

  const normalizedQuery = queryDraft.trim().toLowerCase();
  const activeFilters = buildFilterChips([
    queryDraft.trim()
      ? { key: 'query', label: '搜索', value: queryDraft.trim(), onRemove: clearQuery }
      : null,
    p.filter !== 'all'
      ? {
          key: 'filter',
          label: '类型',
          value: filterOptions.find((o) => o.value === p.filter)?.label ?? p.filter,
          onRemove: () => p.onSearchChange({ filter: undefined }),
        }
      : null,
  ]);

  const filteredCases = caseItems.filter((item) => {
    if (p.filter === 'llm' && item.judgeMode !== 'llm') return false;
    if (p.filter === 'contains' && item.judgeMode !== 'contains') return false;
    if (p.filter === 'tools' && !(item.expectedTools?.length || item.forbiddenTools?.length))
      return false;
    return matchesQuery([item.name, item.prompt], normalizedQuery);
  });
  const activeCase =
    filteredCases.find((item) => item.id === p.selectedCaseId) ?? filteredCases[0] ?? null;

  return (
    <div ref={tabRootRef} className="flex min-w-0 flex-col gap-4">
      <PageToolbar>
        <FileInput
          controller={importController}
          aria-label="导入评估用例文件"
          accept=".json,application/json"
          disabled={p.importPending}
          className="contents"
          onValueChange={(files, details) => {
            details.cancel();
            if (files[0]) p.onImportFile(files[0]);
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
          value={p.filter}
          onValueChange={(next) =>
            next !== null && p.onSearchChange({ filter: next === 'all' ? undefined : next })
          }
        >
          <SegmentedControlIndicator />
          {filterOptions.map((option) => (
            <SegmentedControlItem key={option.value} value={option.value}>
              {option.label}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {p.canManageEval && !casesEmpty ? (
            <Button
              variant="outline"
              size="sm"
              ref={p.createButtonRef}
              onClick={(e) => p.onOpenCreateCase(e.currentTarget)}
            >
              <Plus data-icon="inline-start" aria-hidden="true" /> 新建用例
            </Button>
          ) : null}
          {p.canManageEval && p.canReadRuns ? (
            <Button
              variant="outline"
              size="sm"
              onClick={(e) => p.onOpenSampleRuns(e.currentTarget)}
            >
              <Shuffle data-icon="inline-start" aria-hidden="true" /> 从运行抽样
            </Button>
          ) : null}
          {p.canManageEval || p.canReadEval ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="用例更多操作"
                    disabled={p.importPending || p.exporting}
                    aria-busy={p.importPending || p.exporting}
                  >
                    <EllipsisVertical aria-hidden="true" />
                  </Button>
                }
              />
              <DropdownMenuContent align="end" sideOffset={4} className="w-40">
                <DropdownMenuGroup>
                  {p.canManageEval ? (
                    <DropdownMenuItem
                      disabled={p.importPending}
                      onSelect={() => importController.open()}
                    >
                      <Upload aria-hidden="true" />
                      {p.importPending ? '导入中…' : '导入 JSON'}
                    </DropdownMenuItem>
                  ) : null}
                  {p.canReadEval ? (
                    <DropdownMenuItem
                      disabled={p.exporting || caseItems.length === 0}
                      title={casesEmpty ? '至少新建一条用例后可导出' : undefined}
                      onSelect={p.onExportJson}
                    >
                      <Download aria-hidden="true" />
                      {p.exporting ? '导出中…' : '导出 JSON'}
                    </DropdownMenuItem>
                  ) : null}
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>
      </PageToolbar>

      <ListStateBoundary
        isLoading={p.cases.isPending}
        error={p.cases.isError && !p.cases.isFetchNextPageError ? p.cases.error : undefined}
        onRetry={() => void p.cases.refetch()}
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
          action: p.canManageEval ? (
            <Button
              variant="outline"
              size="sm"
              ref={p.createButtonRef}
              onClick={(e) => p.onOpenCreateCase(e.currentTarget)}
            >
              <Plus data-icon="inline-start" aria-hidden="true" /> 新建用例
            </Button>
          ) : undefined,
          footer: p.canManageEval ? undefined : '当前账户没有维护该专家用例的权限。',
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
                      onClick={() => p.onSelectCase(testCase.id)}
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

            <CursorListFooter
              query={{
                ...p.cases,
                fetchNextPage: () =>
                  p.cases.error instanceof ApiError &&
                  p.cases.error.code === 'INVALID_INPUT' &&
                  p.cases.error.path === '/cursor'
                    ? p.cases.refetch()
                    : p.cases.fetchNextPage(),
              }}
              errorTitle="下一页加载失败，保留已加载的用例"
            />
          </div>

          <CaseInspector
            testCase={activeCase}
            canManage={p.canManageEval}
            onEdit={p.onEditCase}
            onDelete={p.onDeleteCase}
          />
        </div>
      </ListStateBoundary>
    </div>
  );
}
