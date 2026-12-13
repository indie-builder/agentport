import { knowledgeTargetSchema } from '@agentport/shared';
import { Plus, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Controller } from 'react-hook-form';
import { z } from 'zod';

import { errorMessage } from '../../lib/api.js';
import { downloadJson } from '../../lib/browser-files.js';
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
import { SwitchField, TextareaField } from '../form-dialog.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { FieldError, FieldGroup } from '../ui/field.js';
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
    .refine(
      (r) => targetsSchema.safeParse(parseTargets(r)).success,
      '请填写 1–50 个有效目标（document:ID、faq:ID 或 wiki:ID）',
    )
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

export function KnowledgeEvaluations({ baseId, canExecute }: { baseId: string; canExecute: boolean }) {
  const evaluation = Q.useEvaluateKnowledgeRetrieval(baseId);
  const ensureBase = useKnowledgeEvalStore((s) => s.ensureBase);
  const addManualCase = useKnowledgeEvalStore((s) => s.addManualCase);
  const removeCase = useKnowledgeEvalStore((s) => s.removeCase);
  const clearCases = useKnowledgeEvalStore((s) => s.clearCases);
  const recordRun = useKnowledgeEvalStore((s) => s.recordRun);
  const evalState = useKnowledgeEvalStore((s) => selectKnowledgeEvalBase(s, baseId));

  useEffect(() => {
    ensureBase(baseId);
  }, [baseId, ensureBase]);

  const [formError, setFormError] = useState<string | null>(null);
  const form = useZodForm(evalCombinedSchema, {
    defaultValues: { query: '', targets: '', chunks: '', limit: '10', minVectorScore: '0.3', rerank: true },
  });
  const [pending, report] = [evaluation.isPending, evaluation.data];
  const batchCases = evalState.cases;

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
            可在「检索」页命中结果上点击「加入评估集」自动填入目标与分块，或在下方手动添加多条用例批量跑分。
          </p>
        ) : (
          <ul className="flex max-h-56 flex-col divide-y overflow-y-auto">
            {batchCases.map((c) => (
              <li key={c.id} className="flex items-center gap-3 py-2 text-sm">
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium text-fg" title={c.q}>
                    {c.q}
                  </div>
                  <div className="mt-0.5 truncate text-xs text-muted-foreground">
                    目标 {c.expectedTargets.length} 项
                    {c.labels.length > 0
                      ? `（${c.labels.slice(0, 2).join('、')}${c.labels.length > 2 ? '…' : ''}）`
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
            ))}
          </ul>
        )}
      </section>

      <form
        noValidate
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          handleRunEvaluation();
        }}
      >
        <FieldGroup className="grid grid-cols-2 gap-5">
          {(
            [
              ['query', '查询'],
              ['targets', '期望目标', '每行一个 document:ID、faq:ID 或 wiki:ID。'],
              ['chunks', '期望分块 ID（可选）'],
            ] as const
          ).map(([name, label, description]) => (
            <TextareaField
              key={name}
              control={form.control}
              name={name}
              label={label}
              disabled={pending}
              description={description}
            />
          ))}
          <div className="flex flex-col items-start gap-3">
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
            </div>
            <SwitchField control={form.control} name="rerank" label="重排" disabled={pending} />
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
          </div>
        </FieldGroup>
        <FieldError role="alert">{formError}</FieldError>
        <div className="flex justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            disabled={!report || pending}
            onClick={() => report && downloadJson(report, `retrieval-evaluation-${baseId}.json`)}
          >
            下载结果
          </Button>
          {canExecute && (
            <Button type="submit" disabled={pending} aria-busy={pending}>
              {pending ? '评估中…' : batchCases.length > 0 ? `运行批量评估（${batchCases.length} 条）` : '运行评估'}
            </Button>
          )}
        </div>
      </form>

      {activeSummary && (
        <section
          aria-label="评估汇总与 A/B 对比"
          className="flex flex-col gap-3 rounded-card border border-line bg-surface p-3.5"
        >
          <div className="grid grid-cols-4 gap-3">
            <div className="flex flex-col gap-0.5 rounded-item bg-sunken px-3 py-2">
              <span className="text-xs text-muted-foreground">Hit Rate</span>
              <div className="flex items-baseline gap-2">
                <span className="font-mono text-base font-medium tabular-nums text-fg">
                  {pct(activeSummary.hitRate)}
                </span>
                <DeltaTag delta={delta?.hitRateDelta ?? null} kind="percent" />
              </div>
              <span className="font-mono text-2xs tabular-nums text-muted-foreground">
                {activeSummary.hitCount} / {activeSummary.totalCount} 命中
              </span>
            </div>
            <div className="flex flex-col gap-0.5 rounded-item bg-sunken px-3 py-2">
              <span className="text-xs text-muted-foreground">MRR</span>
              <div className="flex items-baseline gap-2">
                <span className="font-mono text-base font-medium tabular-nums text-fg">
                  {activeSummary.mrr.toFixed(3)}
                </span>
                <DeltaTag delta={delta?.mrrDelta ?? null} kind="score" />
              </div>
            </div>
            <div className="flex flex-col gap-0.5 rounded-item bg-sunken px-3 py-2">
              <span className="text-xs text-muted-foreground">Recall@K</span>
              <div className="flex items-baseline gap-2">
                <span className="font-mono text-base font-medium tabular-nums text-fg">
                  {pct(activeSummary.recallAtK)}
                </span>
                <DeltaTag delta={delta?.recallAtKDelta ?? null} kind="percent" />
              </div>
            </div>
            <div className="flex flex-col gap-0.5 rounded-item bg-sunken px-3 py-2">
              <span className="text-xs text-muted-foreground">分块 Recall@K</span>
              <div className="flex items-baseline gap-2">
                <span className="font-mono text-base font-medium tabular-nums text-fg">
                  {pct(activeSummary.chunkRecallAtK)}
                </span>
                <DeltaTag delta={delta?.chunkRecallAtKDelta ?? null} kind="percent" />
              </div>
            </div>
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
      )}
    </div>
  );
}
