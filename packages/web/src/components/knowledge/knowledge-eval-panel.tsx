import { knowledgeTargetSchema } from '@agentport/shared';
import { Check, ChevronDown, Plus, Search, Trash2, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Controller, useWatch } from 'react-hook-form';
import { z } from 'zod';

import { errorMessage, type KnowledgeContentKind } from '../../lib/api.js';
import { downloadJson } from '../../lib/browser-files.js';
import { cn } from '../../lib/cn.js';
import {
  computeEvalDelta,
  formatEvalDelta,
  type KnowledgeEvalParams,
  MAX_EVAL_CASES,
  selectKnowledgeEvalBase,
  summarizeEvalReport,
  useKnowledgeEvalStore,
} from '../../lib/knowledge-eval.js';
import * as Q from '../../lib/queries.js';
import { useZodForm } from '../../lib/use-zod-form.js';
import { TextareaField } from '../form-dialog.js';
import { SearchInput } from '../search-input.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { Field, FieldDescription, FieldError, FieldLabel } from '../ui/field.js';
import { Input } from '../ui/input.js';
import * as Pop from '../ui/popover.js';
import * as T from '../ui/table.js';
import * as C from './knowledge-common.js';

const EVAL_HEADERS: readonly [string, boolean][] = [
  ['查询', false],
  ['命中', false],
  ['Recall@K', true],
  ['MRR', true],
  ['分块 Recall@K', true],
  ['耗时', true],
  ['警告', false],
];

type PickerItem = {
  key: string;
  kind: KnowledgeContentKind;
  id: string;
  title: string;
};

const PICKER_KINDS: readonly { value: 'all' | KnowledgeContentKind; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'document', label: '文档' },
  { value: 'faq', label: 'FAQ' },
  { value: 'wiki', label: 'Wiki' },
];

const splitEntries = (raw: string) =>
  raw
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);

const parseTargets = (raw: string) =>
  splitEntries(raw).map((v) => {
    const i = v.indexOf(':');
    return i <= 0 ? { kind: '', id: v } : { kind: v.slice(0, i), id: v.slice(i + 1) };
  });

const targetsSchema = z
  .array(knowledgeTargetSchema.extend({ id: z.string().min(1) }))
  .min(1)
  .max(50);

const chunksSchema = z.array(z.string().min(1)).max(100);

const evalCaseFormSchema = z.object({
  query: z.string().trim().min(1, '请填写查询').max(500),
  targets: z
    .string()
    .refine((r) => targetsSchema.safeParse(parseTargets(r)).success, '请至少选择或填写 1 个有效目标（最多 50 个）')
    .transform((r) => targetsSchema.parse(parseTargets(r))),
  chunks: z
    .string()
    .refine((r) => chunksSchema.safeParse(splitEntries(r)).success, '最多填写 100 个分块 ID')
    .transform((r) => chunksSchema.parse(splitEntries(r))),
});

const evalParamsSchema = z.object({
  limit: z
    .string()
    .trim()
    .refine((r) => {
      const n = Number(r);
      return r !== '' && Number.isInteger(n) && n >= 1 && n <= 50;
    }, '检索条数 K 需为 1–50 的整数')
    .transform(Number),
  minVectorScore: z
    .string()
    .trim()
    .refine((r) => {
      const n = Number(r);
      return r !== '' && Number.isFinite(n) && n >= -1 && n <= 1;
    }, '向量门槛需在 -1 至 1 之间')
    .transform(Number),
  rerank: z.boolean(),
});

const evalCombinedSchema = evalCaseFormSchema.merge(evalParamsSchema);

const formatParamsSummary = (p: KnowledgeEvalParams) =>
  `K=${p.limit} · 重排${p.rerank ? '开' : '关'} · 向量门槛 ${p.minVectorScore.toFixed(2)}`;

const pct = (v: number | null) => (v === null ? '—' : `${(v * 100).toFixed(1)}%`);

function DeltaTag({ delta, kind }: { delta: number | null; kind: 'percent' | 'score' | 'ms' }) {
  const formatted = formatEvalDelta(delta, kind);
  if (!formatted) return null;
  const cls =
    formatted.tone === 'positive'
      ? 'text-success'
      : formatted.tone === 'negative'
        ? 'text-danger'
        : 'text-muted-foreground';
  return <span className={`font-mono text-xs tabular-nums ${cls}`}>{formatted.text}</span>;
}

function ExpectedTargetPicker({
  items,
  loading,
  selectedKeys,
  disabled,
  onToggle,
}: {
  items: readonly PickerItem[];
  loading: boolean;
  selectedKeys: ReadonlySet<string>;
  disabled: boolean;
  onToggle: (key: string) => void;
}) {
  const [filter, setFilter] = useState('');
  const [kindFilter, setKindFilter] = useState<'all' | KnowledgeContentKind>('all');
  const q = filter.trim().toLowerCase();

  const visible = useMemo(
    () =>
      items.filter((it) => {
        if (kindFilter !== 'all' && it.kind !== kindFilter) return false;
        if (!q) return true;
        return it.title.toLowerCase().includes(q) || it.id.toLowerCase().includes(q);
      }),
    [items, kindFilter, q],
  );

  return (
    <Pop.Popover>
      <Pop.PopoverTrigger
        render={
          <Button type="button" variant="outline" size="sm" disabled={disabled}>
            <Plus data-icon="inline-start" aria-hidden="true" />
            从本库选择目标
            <ChevronDown data-icon="inline-end" aria-hidden="true" />
          </Button>
        }
      />
      <Pop.PopoverContent align="start" className="w-88">
        <div className="flex flex-col gap-2">
          <SearchInput
            label="搜索本库文档、FAQ 或 Wiki"
            placeholder="搜索标题或 ID…"
            value={filter}
            onChange={setFilter}
            className="w-full"
          />
          <div className="flex flex-wrap items-center gap-1" role="group" aria-label="按内容类型筛选">
            {PICKER_KINDS.map((k) => {
              const active = kindFilter === k.value;
              return (
                <button
                  key={k.value}
                  type="button"
                  onClick={() => setKindFilter(k.value)}
                  className={cn(
                    'rounded-tag px-2 py-0.5 text-xs outline-none transition-colors duration-150 ease-out-soft focus-visible:ring-2 focus-visible:ring-ring',
                    active ? 'bg-selected font-medium text-fg' : 'text-muted-foreground hover:bg-hover hover:text-fg',
                  )}
                >
                  {k.label}
                </button>
              );
            })}
          </div>
          <div className="max-h-60 overflow-y-auto overscroll-contain">
            {loading && items.length === 0 ? (
              <p className="py-4 text-center text-xs text-muted-foreground">正在加载本库内容…</p>
            ) : visible.length === 0 ? (
              <p className="py-4 text-center text-xs text-muted-foreground">
                {items.length === 0 ? '当前知识库暂无可选内容' : '没有匹配的条目'}
              </p>
            ) : (
              <ul className="flex flex-col gap-0.5">
                {visible.map((it) => {
                  const selected = selectedKeys.has(it.key);
                  return (
                    <li key={it.key}>
                      <button
                        type="button"
                        onClick={() => onToggle(it.key)}
                        aria-pressed={selected}
                        className={cn(
                          'flex w-full items-center gap-2 rounded-item px-2 py-1.5 text-left text-xs outline-none transition-colors duration-150 ease-out-soft focus-visible:ring-2 focus-visible:ring-ring',
                          selected ? 'bg-selected text-fg' : 'text-fg hover:bg-hover',
                        )}
                      >
                        <span
                          className={cn(
                            'flex size-4 shrink-0 items-center justify-center rounded-tag border',
                            selected ? 'border-primary bg-primary text-primary-foreground' : 'border-control-boundary',
                          )}
                          aria-hidden="true"
                        >
                          {selected && <Check className="size-3" />}
                        </span>
                        <span className="shrink-0 rounded-tag bg-sunken px-1.5 py-0.5 text-2xs text-muted-foreground">
                          {C.contentKindLabel[it.kind]}
                        </span>
                        <span className="min-w-0 flex-1 truncate" title={it.title}>
                          {it.title}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      </Pop.PopoverContent>
    </Pop.Popover>
  );
}

export function KnowledgeEvaluations({ baseId, canExecute }: { baseId: string; canExecute: boolean }) {
  const evaluation = Q.useEvaluateKnowledgeRetrieval(baseId);
  const ensureBase = useKnowledgeEvalStore((s) => s.ensureBase);
  const addManualCase = useKnowledgeEvalStore((s) => s.addManualCase);
  const removeCase = useKnowledgeEvalStore((s) => s.removeCase);
  const clearCases = useKnowledgeEvalStore((s) => s.clearCases);
  const recordRun = useKnowledgeEvalStore((s) => s.recordRun);
  const evalState = useKnowledgeEvalStore((s) => selectKnowledgeEvalBase(s, baseId));

  const docsQ = Q.useKnowledgeDocuments(baseId, {});
  const faqsQ = Q.useKnowledgeFaqs(baseId, {});
  const wikiQ = Q.useKnowledgeWikiPages(baseId);

  const pickerItems = useMemo<PickerItem[]>(() => {
    const out: PickerItem[] = [];
    const seen = new Set<string>();
    const push = (kind: KnowledgeContentKind, id: string, title: string) => {
      const key = `${kind}:${id}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ key, kind, id, title });
    };
    for (const d of docsQ.data?.pages.flatMap((p) => p.items) ?? []) {
      if (d.contentKind === 'document') push('document', d.id, d.title);
    }
    for (const f of faqsQ.data?.pages.flatMap((p) => p.items) ?? []) {
      push('faq', f.id, f.faq?.question ?? f.title);
    }
    for (const w of wikiQ.data ?? []) {
      push('wiki', w.id, w.title);
    }
    return out;
  }, [docsQ.data, faqsQ.data, wikiQ.data]);

  const itemByKey = useMemo(() => new Map(pickerItems.map((it) => [it.key, it])), [pickerItems]);

  useEffect(() => {
    ensureBase(baseId);
  }, [baseId, ensureBase]);

  const [formError, setFormError] = useState<string | null>(null);
  const [showRawTargets, setShowRawTargets] = useState(false);
  const form = useZodForm(evalCombinedSchema, {
    defaultValues: { query: '', targets: '', chunks: '', limit: '10', minVectorScore: '0.3', rerank: true },
  });
  const [pending, report] = [evaluation.isPending, evaluation.data];
  const batchCases = evalState.cases;
  const targetsRaw = useWatch({ control: form.control, name: 'targets' }) ?? '';
  const selectedEntries = useMemo(() => splitEntries(targetsRaw), [targetsRaw]);
  const selectedKeySet = useMemo(() => new Set(selectedEntries), [selectedEntries]);

  const toggleTargetKey = (key: string) => {
    const cur = splitEntries(form.getValues('targets'));
    const next = cur.includes(key) ? cur.filter((x) => x !== key) : [...cur, key];
    form.setValue('targets', next.join('\n'), { shouldDirty: true, shouldValidate: true });
  };

  const parseCurrentParams = (): KnowledgeEvalParams | null => {
    const raw = form.getValues();
    const parsed = evalParamsSchema.safeParse({
      limit: raw.limit,
      minVectorScore: raw.minVectorScore,
      rerank: raw.rerank,
    });
    if (!parsed.success) {
      setFormError(parsed.error.issues[0]?.message ?? '请检查检索参数');
      return null;
    }
    return parsed.data;
  };

  const runBatchCases = (
    cases: Array<{
      q: string;
      expectedTargets: Array<{ kind: 'document' | 'faq' | 'wiki'; id: string }>;
      expectedChunkIds?: string[];
    }>,
    params: KnowledgeEvalParams,
  ) => {
    setFormError(null);
    evaluation.mutate(
      {
        cases,
        limit: params.limit,
        rerank: params.rerank,
        minVectorScore: params.minVectorScore,
      },
      {
        onSuccess: (res) => {
          recordRun(baseId, params, res);
        },
        onError: (r) => setFormError(errorMessage(r)),
      },
    );
  };

  const handleAppendManualCase = () => {
    const raw = form.getValues();
    const parsed = evalCaseFormSchema.safeParse({
      query: raw.query,
      targets: raw.targets,
      chunks: raw.chunks,
    });
    if (!parsed.success) {
      setFormError(parsed.error.issues[0]?.message ?? '请填写有效的评估用例');
      return;
    }
    const ok = addManualCase(baseId, {
      q: parsed.data.query,
      expectedTargets: parsed.data.targets,
      expectedChunkIds: parsed.data.chunks,
    });
    if (!ok) {
      setFormError(`评估集最多支持 ${MAX_EVAL_CASES} 条用例`);
      return;
    }
    setFormError(null);
    form.setValue('query', '');
    form.setValue('targets', '');
    form.setValue('chunks', '');
  };

  const handleRunEvaluation = () => {
    if (!canExecute || pending) return;
    const params = parseCurrentParams();
    if (!params) return;

    if (batchCases.length > 0) {
      runBatchCases(
        batchCases.map((c) => ({
          q: c.q,
          expectedTargets: c.expectedTargets,
          ...(c.expectedChunkIds.length ? { expectedChunkIds: c.expectedChunkIds } : {}),
        })),
        params,
      );
      return;
    }

    void form.handleSubmit((v) => {
      runBatchCases(
        [
          {
            q: v.query,
            expectedTargets: v.targets,
            ...(v.chunks.length ? { expectedChunkIds: v.chunks } : {}),
          },
        ],
        { limit: v.limit, rerank: v.rerank, minVectorScore: v.minVectorScore },
      );
    })();
  };

  const activeSummary = report ? summarizeEvalReport(report) : (evalState.currentRun?.summary ?? null);
  const currentSnapshot = evalState.currentRun;
  const previousSnapshot = evalState.previousRun;
  const delta = activeSummary ? computeEvalDelta(activeSummary, previousSnapshot?.summary) : null;
  const pickerLoading = docsQ.isPending || faqsQ.isPending || wikiQ.isPending;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <section className="flex flex-col gap-2 rounded-card border border-line bg-surface p-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium text-fg">评估集用例</span>
          <StatusBadge tone="outline">
            {batchCases.length} / {MAX_EVAL_CASES}
          </StatusBadge>
          {batchCases.length > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="ml-auto"
              disabled={pending}
              onClick={() => clearCases(baseId)}
            >
              清空评估集
            </Button>
          )}
        </div>
        {batchCases.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            可在「文本检索」命中结果上点击「加入评估集」自动填入，或在下方挑选目标添加多条用例批量跑分。
          </p>
        ) : (
          <ul className="flex max-h-56 flex-col divide-y overflow-y-auto">
            {batchCases.map((c) => {
              const resolvedNames = c.expectedTargets.map((t) => {
                const hit = itemByKey.get(`${t.kind}:${t.id}`);
                return hit ? hit.title : `${C.contentKindLabel[t.kind]}:${t.id}`;
              });
              const displayLabels = c.labels.length > 0 && !c.labels[0]?.includes(':') ? c.labels : resolvedNames;
              return (
                <li key={c.id} className="flex items-center gap-3 py-2 text-sm">
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-fg" title={c.q}>
                      {c.q}
                    </div>
                    <div className="mt-0.5 truncate text-xs text-muted-foreground">
                      目标 {c.expectedTargets.length} 项
                      {displayLabels.length > 0
                        ? `（${displayLabels.slice(0, 2).join('、')}${displayLabels.length > 2 ? '…' : ''}）`
                        : ''}
                      {c.expectedChunkIds.length > 0 ? ` · 分块 ${c.expectedChunkIds.length} 个` : ''}
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`移除用例：${c.q}`}
                    disabled={pending}
                    onClick={() => removeCase(baseId, c.id)}
                  >
                    <Trash2 />
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <form
        noValidate
        className="flex flex-col gap-4 rounded-card border border-line bg-surface p-4"
        onSubmit={(e) => {
          e.preventDefault();
          handleRunEvaluation();
        }}
      >
        <div className="grid min-w-0 gap-4 lg:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-3">
            <Controller
              control={form.control}
              name="query"
              render={({ field, fieldState }) => (
                <Field data-invalid={Boolean(fieldState.error)} data-disabled={pending}>
                  <FieldLabel htmlFor="eval-case-query">测试查询</FieldLabel>
                  <Input
                    {...field}
                    id="eval-case-query"
                    placeholder="输入用户提问或检索词…"
                    disabled={pending}
                    aria-invalid={Boolean(fieldState.error)}
                  />
                  <FieldError>{fieldState.error?.message}</FieldError>
                </Field>
              )}
            />

            <div className="flex min-w-0 flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <FieldLabel>期望命中目标</FieldLabel>
                <div className="flex items-center gap-1.5">
                  <ExpectedTargetPicker
                    items={pickerItems}
                    loading={pickerLoading}
                    selectedKeys={selectedKeySet}
                    disabled={pending}
                    onToggle={toggleTargetKey}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={pending}
                    onClick={() => setShowRawTargets((v) => !v)}
                  >
                    {showRawTargets ? '收起原始 ID' : '手填 ID'}
                  </Button>
                </div>
              </div>

              {selectedEntries.length > 0 ? (
                <div className="flex flex-wrap gap-1.5 rounded-item border border-line bg-sunken/50 p-2">
                  {selectedEntries.map((entry) => {
                    const matched = itemByKey.get(entry);
                    return (
                      <span
                        key={entry}
                        className="inline-flex max-w-full items-center gap-1 rounded-tag bg-chip px-2 py-0.5 text-xs text-fg"
                      >
                        {matched && (
                          <span className="shrink-0 text-2xs text-muted-foreground">
                            {C.contentKindLabel[matched.kind]}
                          </span>
                        )}
                        <span className="truncate" title={entry}>
                          {matched ? matched.title : entry}
                        </span>
                        <button
                          type="button"
                          disabled={pending}
                          aria-label={`移除目标 ${matched ? matched.title : entry}`}
                          onClick={() => toggleTargetKey(entry)}
                          className="shrink-0 rounded-sm p-0.5 text-muted-foreground outline-none hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <X className="size-3" aria-hidden="true" />
                        </button>
                      </span>
                    );
                  })}
                </div>
              ) : (
                !showRawTargets && (
                  <p className="rounded-item border border-dashed border-line px-3 py-2 text-xs text-muted-foreground">
                    尚未选择目标，点击右上角「从本库选择目标」快速勾选文档、FAQ 或 Wiki 页面。
                  </p>
                )
              )}

              {showRawTargets && (
                <TextareaField
                  control={form.control}
                  name="targets"
                  label="原始目标 ID"
                  rows={3}
                  mono
                  disabled={pending}
                  placeholder="每行一个，如 document:kdoc_xxx、faq:kdoc_xxx 或 wiki:kwp_xxx"
                />
              )}
              {form.formState.errors.targets && !showRawTargets && (
                <FieldError>{form.formState.errors.targets.message}</FieldError>
              )}
            </div>

            <C.Disclosure label="期望分块 ID（可选，高级）" className="text-xs">
              <div className="mt-2">
                <TextareaField
                  control={form.control}
                  name="chunks"
                  label="分块 ID 列表"
                  rows={2}
                  mono
                  disabled={pending}
                  placeholder="每行或逗号分隔一个 chunk ID"
                />
              </div>
            </C.Disclosure>
          </div>

          <div className="flex min-w-0 flex-col justify-between gap-4 rounded-item border border-line bg-sunken/40 p-3.5">
            <div className="flex flex-col gap-3">
              <span className="text-xs font-medium text-fg">评估检索参数</span>
              <div className="flex flex-wrap items-end gap-3">
                <Controller
                  control={form.control}
                  name="limit"
                  render={({ field, fieldState }) => {
                    const n = field.value.trim() ? Number(field.value) : Number.NaN;
                    return (
                      <C.NumericStepField
                        id="knowledge-evaluation-limit"
                        label="检索条数 K"
                        value={Number.isFinite(n) ? n : null}
                        min={1}
                        max={50}
                        disabled={pending}
                        invalid={Boolean(fieldState.error)}
                        error={fieldState.error?.message}
                        inputRef={field.ref}
                        onBlur={field.onBlur}
                        inputMode="numeric"
                        inputClassName="w-28 max-w-28"
                        onChange={(next) => field.onChange(next === null ? '' : String(next))}
                      />
                    );
                  }}
                />
                <Controller
                  control={form.control}
                  name="minVectorScore"
                  render={({ field, fieldState }) => {
                    const n = field.value.trim() ? Number(field.value) : Number.NaN;
                    return (
                      <C.NumericStepField
                        id="knowledge-evaluation-min-vector"
                        label="向量门槛"
                        value={Number.isFinite(n) ? n : null}
                        min={-1}
                        max={1}
                        step={0.05}
                        disabled={pending}
                        invalid={Boolean(fieldState.error)}
                        error={fieldState.error?.message}
                        inputRef={field.ref}
                        onBlur={field.onBlur}
                        inputClassName="w-28 max-w-28"
                        onChange={(next) => field.onChange(next === null ? '' : String(next))}
                      />
                    );
                  }}
                />
                <div className="flex h-8 items-center">
                  <Controller
                    control={form.control}
                    name="rerank"
                    render={({ field }) => (
                      <C.InlineSwitch
                        label="重排"
                        ariaLabel="启用重排"
                        checked={Boolean(field.value)}
                        disabled={pending}
                        onChange={field.onChange}
                      />
                    )}
                  />
                </div>
              </div>
              <FieldDescription>修改参数后再次运行将自动与上次评估结果做 A/B 差值对比。</FieldDescription>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pending || batchCases.length >= MAX_EVAL_CASES}
                onClick={handleAppendManualCase}
              >
                <Plus data-icon="inline-start" aria-hidden="true" />
                添加到评估集
              </Button>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!report || pending}
                  onClick={() => report && downloadJson(report, `retrieval-evaluation-${baseId}.json`)}
                >
                  下载结果
                </Button>
                {canExecute && (
                  <Button type="submit" size="sm" disabled={pending} aria-busy={pending}>
                    <Search data-icon="inline-start" aria-hidden="true" />
                    {pending
                      ? '评估中…'
                      : batchCases.length > 0
                        ? `运行批量评估（${batchCases.length} 条）`
                        : '运行评估'}
                  </Button>
                )}
              </div>
            </div>
          </div>
        </div>
        {formError && <FieldError role="alert">{formError}</FieldError>}
      </form>

      {activeSummary && (
        <section
          aria-label="评估汇总与 A/B 对比"
          className="flex flex-col gap-3 rounded-card border border-line bg-surface p-3.5"
        >
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {(
              [
                [
                  'Hit Rate',
                  pct(activeSummary.hitRate),
                  delta?.hitRateDelta ?? null,
                  'percent',
                  `${activeSummary.hitCount} / ${activeSummary.totalCount} 命中`,
                ],
                ['MRR', activeSummary.mrr.toFixed(3), delta?.mrrDelta ?? null, 'score', null],
                ['Recall@K', pct(activeSummary.recallAtK), delta?.recallAtKDelta ?? null, 'percent', null],
                [
                  '分块 Recall@K',
                  pct(activeSummary.chunkRecallAtK),
                  delta?.chunkRecallAtKDelta ?? null,
                  'percent',
                  null,
                ],
              ] as const
            ).map(([label, val, d, kind, sub]) => (
              <div key={label} className="flex flex-col gap-0.5 rounded-item bg-sunken px-3 py-2">
                <span className="text-xs text-muted-foreground">{label}</span>
                <div className="flex items-baseline gap-2">
                  <span className="font-mono text-base font-medium tabular-nums text-fg">{val}</span>
                  <DeltaTag delta={d} kind={kind} />
                </div>
                {sub && <span className="font-mono text-2xs tabular-nums text-muted-foreground">{sub}</span>}
              </div>
            ))}
          </div>
          {currentSnapshot && previousSnapshot && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              <StatusBadge tone="outline">A/B 参数对比</StatusBadge>
              <span>上次：{formatParamsSummary(previousSnapshot.params)}</span>
              <span aria-hidden="true">→</span>
              <span className="text-fg">本次：{formatParamsSummary(currentSnapshot.params)}</span>
            </div>
          )}
        </section>
      )}

      {report && (
        <div className="overflow-x-auto">
          <T.Table aria-label="检索评估结果">
            <T.TableHeader>
              <T.TableRow>
                {EVAL_HEADERS.map(([label, num]) => (
                  <T.TableHead key={label} className={num ? 'text-right' : undefined}>
                    {label}
                  </T.TableHead>
                ))}
              </T.TableRow>
            </T.TableHeader>
            <T.TableBody>
              {[
                ...report.results.map((r, idx) => ({
                  key: `${r.q}#${idx}`,
                  cells: [
                    r.q,
                    r.hit ? '命中' : '未命中',
                    pct(r.recallAtK),
                    r.reciprocalRank.toFixed(3),
                    pct(r.chunkRecallAtK),
                    `${r.elapsedMs} ms`,
                    `${r.degraded ? '检索降级 ' : ''}${r.warnings.map((w) => w.message).join('；') || '—'}`,
                  ],
                })),
                {
                  key: '__total__',
                  cells: [
                    '总体',
                    `${report.results.filter((r) => r.hit).length}/${report.results.length}`,
                    pct(report.recallAtK),
                    report.mrr.toFixed(3),
                    pct(report.chunkRecallAtK),
                    '—',
                    '—',
                  ],
                },
              ].map((row) => (
                <T.TableRow key={row.key} hover="none">
                  {EVAL_HEADERS.map(([label, num], i) => (
                    <T.TableCell key={label} className={num ? 'text-right font-mono tabular-nums' : undefined}>
                      {row.cells[i]}
                    </T.TableCell>
                  ))}
                </T.TableRow>
              ))}
            </T.TableBody>
          </T.Table>
        </div>
      )}
    </div>
  );
}
