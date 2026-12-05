import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import {
  ArrowRight,
  ChevronDown,
  Download,
  EllipsisVertical,
  GitCompare,
  Pencil,
  Plus,
  Shuffle,
  Trash2,
  Upload,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { CodeBlock } from '../../components/code-block.js';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { FilterSelect } from '../../components/filter-select.js';
import { PageToolbar } from '../../components/page.js';
import { SearchInput } from '../../components/search-input.js';
import {
  type EmptyFilterChip,
  EmptyState,
  ErrorState,
  LoadingState,
} from '../../components/states.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { Card, CardContent, CardHeader, CardTitle } from '../../components/ui/card.js';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../../components/ui/collapsible.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { createFileInputController, FileInput } from '../../components/ui/file-input.js';
import { SegmentedToggle } from '../../components/view-toggle.js';
import { ApiError, type EvalResult, type EvalRun } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import {
  evalComparisonStatusLabel,
  evalComparisonStatusVariant,
  evalStatusLabel,
  formatDateTime,
  shortId,
} from '../../lib/format.js';
import { useEvalComparison } from '../../lib/queries.js';
import { type EvalCaseFilter, type EvalCtx, type EvalDiffFilter, LabeledText } from './runs-tab.js';

const CASE_FILTERS = [
  { value: 'all', label: '全部' },
  { value: 'llm', label: 'LLM 评判' },
  { value: 'contains', label: '包含匹配' },
  { value: 'tools', label: '含工具约束' },
] as const;

export function EvalCasesTab(p: {
  ctx: EvalCtx;
  selectedCaseId: string | null;
  query: string;
  filter: EvalCaseFilter;
}) {
  const { ctx } = p;
  const { cases, caseItems } = ctx;
  const [importCtrl] = useState(createFileInputController);
  const [draft, setDraft] = useState(p.query);
  const [composing, setComposing] = useState(false);
  const synced = useRef(p.query);
  const setSearchRef = useRef(ctx.setSearch);
  setSearchRef.current = ctx.setSearch;

  useEffect(() => {
    if (p.query !== synced.current) {
      synced.current = p.query;
      setDraft(p.query);
    }
  }, [p.query]);

  useEffect(() => {
    if (composing) return;
    const t = draft.trim();
    if (t === synced.current) return;
    const id = window.setTimeout(() => {
      synced.current = t;
      setSearchRef.current({ q: t || undefined }, true);
    }, 200);
    return () => window.clearTimeout(id);
  }, [draft, composing]);

  const clear = (all: boolean) => {
    synced.current = '';
    setDraft('');
    ctx.setSearch(all ? { q: undefined, filter: undefined } : { q: undefined }, true);
  };

  const empty = cases.isSuccess && !caseItems.length;
  const nq = draft.trim().toLowerCase();
  const filtered = caseItems.filter((c) => {
    if (p.filter === 'llm' && c.judgeMode !== 'llm') return false;
    if (p.filter === 'contains' && c.judgeMode !== 'contains') return false;
    if (p.filter === 'tools' && !c.expectedTools?.length && !c.forbiddenTools?.length) return false;
    return !nq || c.name.toLowerCase().includes(nq) || c.prompt.toLowerCase().includes(nq);
  });
  const active = filtered.find((c) => c.id === p.selectedCaseId) ?? filtered[0] ?? null;
  const chips: EmptyFilterChip[] = [
    ...(draft.trim()
      ? [{ key: 'query', label: '搜索', value: draft.trim(), onRemove: () => clear(false) }]
      : []),
    ...(p.filter !== 'all'
      ? [
          {
            key: 'filter',
            label: '类型',
            value: CASE_FILTERS.find((o) => o.value === p.filter)?.label ?? p.filter,
            onRemove: () => ctx.setSearch({ filter: undefined }, true),
          },
        ]
      : []),
  ];
  const cursorQuery = {
    ...cases,
    fetchNextPage: () =>
      cases.error instanceof ApiError &&
      cases.error.code === 'INVALID_INPUT' &&
      cases.error.path === '/cursor'
        ? cases.refetch()
        : cases.fetchNextPage(),
  };

  return (
    <div
      className="flex min-w-0 flex-col gap-4"
      onCompositionStart={() => setComposing(true)}
      onCompositionEnd={() => setComposing(false)}
    >
      <PageToolbar>
        <FileInput
          controller={importCtrl}
          aria-label="导入评估用例文件"
          accept=".json,application/json"
          disabled={ctx.importPending}
          className="contents"
          onValueChange={(files, d) => {
            d.cancel();
            if (files[0]) ctx.onImportFile(files[0]);
          }}
        />
        <SearchInput
          value={draft}
          onChange={setDraft}
          label="搜索用例"
          placeholder="搜索用例名称或 Prompt…"
          className="w-full sm:w-56"
        />
        <SegmentedToggle
          label="筛选用例类型"
          value={p.filter}
          options={CASE_FILTERS}
          onChange={(v) => ctx.setSearch({ filter: v === 'all' ? undefined : v }, true)}
        />
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {ctx.canManage && !empty && (
            <Button
              variant="outline"
              size="sm"
              ref={ctx.createButtonRef}
              onClick={(e) => ctx.onCreateCase(e.currentTarget)}
            >
              <Plus data-icon="inline-start" aria-hidden="true" />
              新建用例
            </Button>
          )}
          {ctx.canManage && ctx.canReadRuns && (
            <Button variant="outline" size="sm" onClick={(e) => ctx.onSampleRuns(e.currentTarget)}>
              <Shuffle data-icon="inline-start" aria-hidden="true" />
              从运行抽样
            </Button>
          )}
          {(ctx.canManage || ctx.canRead) && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="用例更多操作"
                    disabled={ctx.importPending || ctx.exporting}
                    aria-busy={ctx.importPending || ctx.exporting}
                  >
                    <EllipsisVertical aria-hidden="true" />
                  </Button>
                }
              />
              <DropdownMenuContent align="end" sideOffset={4} className="w-40">
                <DropdownMenuGroup>
                  {ctx.canManage && (
                    <DropdownMenuItem
                      disabled={ctx.importPending}
                      onSelect={() => importCtrl.open()}
                    >
                      <Upload aria-hidden="true" />
                      {ctx.importPending ? '导入中…' : '导入 JSON'}
                    </DropdownMenuItem>
                  )}
                  {ctx.canRead && (
                    <DropdownMenuItem
                      disabled={ctx.exporting || !caseItems.length}
                      title={empty ? '至少新建一条用例后可导出' : undefined}
                      onSelect={ctx.onExportJson}
                    >
                      <Download aria-hidden="true" />
                      {ctx.exporting ? '导出中…' : '导出 JSON'}
                    </DropdownMenuItem>
                  )}
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </PageToolbar>

      {cases.isPending && <LoadingState rows={3} />}
      {cases.isError && !cases.isFetchNextPageError && (
        <ErrorState error={cases.error} onRetry={() => void cases.refetch()} />
      )}
      {empty && (
        <EmptyState
          variant="stage"
          scale="section"
          specimen="eval"
          title="添加第一条评估用例"
          description="用固定输入与预期标准持续回归验证专家表现。"
          action={
            ctx.canManage ? (
              <Button
                variant="outline"
                size="sm"
                ref={ctx.createButtonRef}
                onClick={(e) => ctx.onCreateCase(e.currentTarget)}
              >
                <Plus data-icon="inline-start" aria-hidden="true" />
                新建用例
              </Button>
            ) : undefined
          }
          footer={ctx.canManage ? undefined : '当前账户没有维护该专家用例的权限。'}
        />
      )}
      {caseItems.length > 0 && !filtered.length && (
        <EmptyState
          variant="filter"
          scale="section"
          title="没有匹配的用例"
          description="尝试调整搜索词或筛选条件。"
          activeFilters={chips}
          action={
            <Button variant="outline" size="sm" onClick={() => clear(true)}>
              重置筛选
            </Button>
          }
        />
      )}

      {filtered.length > 0 && (
        <div className="grid min-w-0 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_420px]">
          <div className="flex min-w-0 flex-col gap-3">
            <ul className="divide-y overflow-hidden rounded-xl border bg-surface">
              {filtered.map((tc) => {
                const sel = active?.id === tc.id;
                return (
                  <li key={tc.id}>
                    <ButtonPrimitive
                      aria-current={sel ? 'true' : undefined}
                      onClick={() => ctx.setSearch({ caseId: tc.id })}
                      className={cn(
                        'flex w-full flex-col gap-1.5 px-3.5 py-3 text-left transition-colors duration-150 ease-out-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        sel ? 'bg-selected text-selected-foreground' : 'hover:bg-hover',
                      )}
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="min-w-0 flex-1 text-sm font-medium text-fg [overflow-wrap:anywhere]">
                          {tc.name}
                        </span>
                        <StatusBadge tone="default">
                          {tc.judgeMode === 'llm' ? 'LLM 评判' : '包含匹配'}
                        </StatusBadge>
                        {Boolean(tc.expectedTools?.length) && (
                          <Badge variant="secondary">预期 {tc.expectedTools?.length} 工具</Badge>
                        )}
                        {Boolean(tc.forbiddenTools?.length) && (
                          <Badge variant="destructive">禁止 {tc.forbiddenTools?.length} 工具</Badge>
                        )}
                      </div>
                      <p className="line-clamp-2 whitespace-pre-wrap text-xs text-muted-foreground">
                        {tc.prompt}
                      </p>
                    </ButtonPrimitive>
                  </li>
                );
              })}
            </ul>
            <CursorListFooter query={cursorQuery} errorTitle="下一页加载失败，保留已加载的用例" />
          </div>

          <aside className="min-w-0 rounded-xl border bg-surface p-4 xl:sticky xl:top-0">
            {!active ? (
              <span className="text-sm text-muted-foreground">选择左侧用例查看详情</span>
            ) : (
              <>
                <div className="flex items-start justify-between gap-3">
                  <div className="flex min-w-0 flex-col gap-1.5">
                    <h2 className="min-w-0 break-words text-base font-medium text-fg">
                      {active.name}
                    </h2>
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusBadge tone="default">
                        {active.judgeMode === 'llm' ? 'LLM 评判' : '包含匹配'}
                      </StatusBadge>
                      <span className="text-xs text-muted-foreground">
                        创建于 {formatDateTime(active.createdAt)}
                      </span>
                    </div>
                  </div>
                  {ctx.canManage && (
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        variant="outline"
                        size="sm"
                        aria-label={`编辑 ${active.name}`}
                        onClick={(e) => ctx.onEditCase(active, e.currentTarget)}
                      >
                        <Pencil data-icon="inline-start" aria-hidden="true" />
                        编辑
                      </Button>
                      <Button
                        variant="destructive"
                        size="sm"
                        aria-label={`删除 ${active.name}`}
                        onClick={(e) => ctx.onDeleteCase(active, e.currentTarget)}
                      >
                        <Trash2 data-icon="inline-start" aria-hidden="true" />
                        删除
                      </Button>
                    </div>
                  )}
                </div>
                <div className="mt-4 flex flex-col gap-4 border-t pt-4 text-sm">
                  <LabeledText label="Prompt" text={active.prompt} box />
                  <LabeledText
                    label={active.judgeMode === 'llm' ? '评判标准' : '期望包含'}
                    text={
                      active.expectation ||
                      (active.judgeMode === 'llm'
                        ? '评判标准为空：仅要求有实质文本输出'
                        : '期望为空：只要求有文本输出')
                    }
                    box
                  />
                  {(
                    [
                      ['预期调用工具', active.expectedTools, 'mono'],
                      ['禁止调用工具', active.forbiddenTools, 'destructive'],
                    ] as const
                  ).map(([label, tools, variant]) =>
                    tools && tools.length > 0 ? (
                      <div key={label}>
                        <div className="text-xs text-muted-foreground">{label}</div>
                        <div className="mt-1.5 flex flex-wrap gap-1.5">
                          {tools.map((t) => (
                            <Badge key={t} variant={variant}>
                              {variant === 'destructive' ? (
                                <span className="font-mono">{t}</span>
                              ) : (
                                t
                              )}
                            </Badge>
                          ))}
                        </div>
                      </div>
                    ) : null,
                  )}
                </div>
              </>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}

function CompareSide({
  title,
  result: r,
  showPass,
  defaultOpen,
}: {
  title: string;
  result: EvalResult | null;
  showPass: boolean;
  defaultOpen: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="min-w-0">
      <div className="flex min-h-5 items-center gap-2 text-xs text-muted-foreground">
        <span className="font-medium text-fg">{title}</span>
        {showPass && r && (
          <StatusBadge tone={r.passed ? 'success' : 'danger'}>
            {r.passed ? '通过' : '未通过'}
          </StatusBadge>
        )}
      </div>
      {r ? (
        <div className="mt-2 flex flex-col gap-2">
          <div>
            <div className="text-xs text-muted-foreground">实际输出</div>
            <CodeBlock
              code={r.output || '（空）'}
              maxHeight="10rem"
              className="mt-1"
              copyLabel={`复制${title}输出`}
            />
          </div>
          {r.judgeReason && (
            <LabeledText
              label="评判理由"
              text={r.judgeReason}
              className={cn('text-xs', r.passed ? 'text-muted-foreground' : 'text-danger')}
            />
          )}
          <Collapsible open={open} onOpenChange={setOpen}>
            <CollapsibleTrigger className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs text-muted-foreground transition-colors duration-150 ease-out-soft hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              <ChevronDown
                aria-hidden="true"
                className={cn('transition-transform duration-150', !open && '-rotate-90')}
              />
              查看输入与期望
            </CollapsibleTrigger>
            <CollapsibleContent>
              <div className="mt-1.5 flex flex-col gap-2 rounded-lg bg-sunken p-2.5 text-xs">
                <LabeledText label="Prompt" text={r.prompt} />
                <LabeledText label="期望" text={r.expectation || '（只要求有文本输出）'} />
              </div>
            </CollapsibleContent>
          </Collapsible>
        </div>
      ) : (
        <p className="mt-2 text-sm text-muted-foreground">
          这次运行没有记录结果，可能未执行或用例不在批次中。
        </p>
      )}
    </div>
  );
}

export function EvalCompareTab(p: {
  ctx: EvalCtx;
  baseId: string | null;
  headId: string | null;
  diff: EvalDiffFilter;
  runs: EvalRun[];
}) {
  const { ctx } = p;
  const baseId = p.baseId ?? p.runs[1]?.id ?? '';
  const headId = p.headId ?? p.runs[0]?.id ?? '';
  const valid = Boolean(baseId && headId && baseId !== headId);
  const comp = useEvalComparison(valid ? baseId : '', valid ? headId : '');
  const backToRuns = () =>
    ctx.setSearch({ tab: 'runs', base: undefined, head: undefined, diff: undefined });

  if (!valid) {
    if (ctx.runs.isPending) return <LoadingState rows={3} />;
    if (ctx.runs.isError && !ctx.runs.isFetchNextPageError)
      return <ErrorState error={ctx.runs.error} onRetry={() => void ctx.runs.refetch()} />;
    return (
      <EmptyState
        variant="idle"
        scale="section"
        icon={<GitCompare aria-hidden="true" />}
        title="至少需要两次已结束的运行才能比较"
        description="完成至少两次评估运行后，可在此逐条对比结果变化。"
        action={
          <Button variant="outline" size="sm" onClick={backToRuns}>
            返回评估运行
          </Button>
        }
      />
    );
  }

  const optsFor = (exclude: string, sel: string) => {
    const list = p.runs
      .filter((r) => r.id !== exclude)
      .map((r) => ({
        value: r.id,
        label: `${shortId(r.id)} · ${evalStatusLabel[r.status]} · ${formatDateTime(r.createdAt)}`,
      }));
    return list.some((o) => o.value === sel)
      ? list
      : [{ value: sel, label: `${shortId(sel)} · 不在当前列表` }, ...list];
  };

  const rows = comp.data?.rows ?? [];
  const cnt = (fn: (r: (typeof rows)[number]) => boolean) => rows.filter(fn).length;
  const regressed = cnt((r) => r.status === 'regressed');
  const changed = cnt((r) => r.status !== 'unchanged');
  const badges: [string, number, 'danger' | 'success' | 'warn' | 'default' | 'outline', boolean][] =
    [
      ['退化', regressed, regressed ? 'danger' : 'default', true],
      [
        '改善',
        cnt((r) => r.status === 'improved'),
        cnt((r) => r.status === 'improved') ? 'success' : 'default',
        true,
      ],
      [
        '持续未通过',
        cnt((r) => r.status === 'unchanged' && r.head?.passed === false),
        cnt((r) => r.status === 'unchanged' && r.head?.passed === false) ? 'warn' : 'default',
        true,
      ],
      [
        '持续通过',
        cnt((r) => r.status === 'unchanged' && r.head?.passed === true),
        'default',
        true,
      ],
      ['输入已变更', cnt((r) => r.status === 'changed_inputs'), 'warn', false],
      ['仅基准', cnt((r) => r.status === 'base_only'), 'outline', false],
      ['仅对比', cnt((r) => r.status === 'head_only'), 'outline', false],
      ['无法核对', cnt((r) => r.status === 'unverified'), 'warn', false],
    ];
  const visible = rows.filter((r) =>
    p.diff === 'regressed'
      ? r.status === 'regressed'
      : p.diff === 'changed'
        ? r.status !== 'unchanged'
        : true,
  );

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <FilterSelect
            value={baseId}
            onValueChange={(base) => ctx.setSearch({ base, head: headId })}
            options={optsFor(headId, baseId)}
            label="基准运行"
            className="w-full sm:w-64"
          />
          <ArrowRight className="shrink-0 text-muted-foreground" aria-hidden="true" />
          <FilterSelect
            value={headId}
            onValueChange={(head) => ctx.setSearch({ base: baseId, head })}
            options={optsFor(baseId, headId)}
            label="对比运行"
            className="w-full sm:w-64"
          />
        </div>
        <SegmentedToggle
          label="筛选对比结果"
          value={p.diff}
          options={[
            { value: 'changed', label: `仅变化 (${changed})` },
            { value: 'regressed', label: `仅退化 (${regressed})` },
            { value: 'all', label: `全部 (${rows.length})` },
          ]}
          onChange={(diff) => ctx.setSearch({ diff })}
        />
      </div>

      {comp.isSuccess && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {badges.map(([label, n, tone, always]) =>
            always || n > 0 ? (
              <StatusBadge key={label} tone={tone}>
                {label} {n}
              </StatusBadge>
            ) : null,
          )}
          <span className="ml-auto">
            只比较相同冻结输入的结果；专家配置未固定，不构成完整可复现结论。
          </span>
        </div>
      )}

      {comp.isPending && <LoadingState rows={3} />}
      {comp.isError && (
        <div className="flex flex-col gap-3">
          <ErrorState error={comp.error} onRetry={() => void comp.refetch()} />
          <div className="flex justify-end">
            <Button variant="outline" size="sm" onClick={backToRuns}>
              返回评估运行
            </Button>
          </div>
        </div>
      )}
      {comp.isSuccess && !rows.length && (
        <EmptyState
          variant="idle"
          scale="inline"
          icon={<GitCompare aria-hidden="true" />}
          title="两次运行都没有结果记录"
          description="无法比较。"
        />
      )}
      {comp.isSuccess && rows.length > 0 && !visible.length && (
        <EmptyState
          variant="clear"
          scale="inline"
          title="当前筛选下无变化项"
          description="可切换至「全部」查看两次运行的所有用例。"
          action={
            <Button variant="outline" size="sm" onClick={() => ctx.setSearch({ diff: 'all' })}>
              查看全部
            </Button>
          }
        />
      )}
      {comp.isSuccess && visible.length > 0 && (
        <ul aria-label="对比结果列表" className="flex flex-col gap-3 pt-2">
          {visible.map((row) => {
            const showPass = row.status !== 'changed_inputs' && row.status !== 'unverified';
            const defOpen = row.status === 'changed_inputs';
            return (
              <li key={`${baseId}:${headId}:${row.key}`}>
                <Card hover="static" size="sm">
                  <CardHeader bordered>
                    <CardTitle className="flex flex-wrap items-center gap-2">
                      <StatusBadge tone={evalComparisonStatusVariant[row.status]}>
                        {evalComparisonStatusLabel[row.status]}
                      </StatusBadge>
                      <span className="min-w-0 break-words text-fg">
                        {row.base?.name ?? row.head?.name ?? '—'}
                      </span>
                    </CardTitle>
                  </CardHeader>
                  <CardContent>
                    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                      <CompareSide
                        title="基准"
                        result={row.base}
                        showPass={showPass}
                        defaultOpen={defOpen}
                      />
                      <CompareSide
                        title="对比"
                        result={row.head}
                        showPass={showPass}
                        defaultOpen={defOpen}
                      />
                    </div>
                  </CardContent>
                </Card>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
