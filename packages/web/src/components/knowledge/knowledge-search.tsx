import type { KnowledgeBase } from '@agentport/shared';
import { Check, Filter, ImagePlus, Plus, Save, Search } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';

import type { KnowledgeContentKind, KnowledgeSearchHit, KnowledgeSearchResponse } from '../../lib/api.js';
import { isHitInEvalCases, selectKnowledgeEvalBase, useKnowledgeEvalStore } from '../../lib/knowledge-eval.js';
import * as Q from '../../lib/queries.js';
import { toast, toastError, toastSuccess } from '../../lib/toast.js';
import { PageNote } from '../page.js';
import { SearchInput } from '../search-input.js';
import * as St from '../states.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { defined } from '../ui/part-class.js';
import * as Pop from '../ui/popover.js';
import * as T from '../ui/table.js';
import { SegmentedToggle } from '../view-toggle.js';
import { ImageSearchPanel } from './image-search-panel.js';
import * as Cit from './knowledge-citations.js';
import * as C from './knowledge-common.js';

export { KnowledgeEvaluations } from './knowledge-eval-panel.js';

type FaqRetrievalOptions = {
  onlyRecommended?: boolean | undefined;
  faqPriority?: boolean | undefined;
  faqDirectAnswerThreshold?: number | undefined;
};
type KnowledgeSearchState = FaqRetrievalOptions & {
  q?: string | undefined;
  folders?: string[] | undefined;
  tags?: string[] | undefined;
  kinds?: KnowledgeContentKind[] | undefined;
  rerank?: boolean | undefined;
  minVectorScore?: number | undefined;
  diagnostics?: boolean | undefined;
};

const ALL_KINDS: KnowledgeContentKind[] = ['document', 'faq', 'wiki'];
const DIAG_COLS = ['关键词', '向量', 'RRF', '重排'] as const;
const OPT_CLS =
  'flex cursor-pointer items-center gap-2 rounded-item px-1 py-1 text-sm text-fg transition-colors duration-150 ease-out-soft hover:bg-hover';
const scoreStep = (id: string, label: string, value: number, onChange: (n: number | null) => void) => (
  <C.NumericStepField
    id={id}
    label={label}
    value={value}
    min={-1}
    max={1}
    step={0.05}
    className="w-32"
    onChange={onChange}
  />
);

export const FaqRetrievalControls = ({
  idPrefix,
  value,
  onChange,
}: {
  idPrefix: string;
  value: FaqRetrievalOptions;
  onChange: (patch: FaqRetrievalOptions) => void;
}) => (
  <>
    <C.InlineSwitch
      label="只推荐 FAQ"
      ariaLabel="只返回推荐 FAQ"
      checked={value.onlyRecommended ?? false}
      onChange={(c) => onChange({ onlyRecommended: c ? true : undefined })}
    />
    <C.InlineSwitch
      label="FAQ 优先"
      checked={value.faqPriority ?? false}
      onChange={(c) => onChange({ faqPriority: c ? true : undefined })}
    />
    {scoreStep(`${idPrefix}-direct-threshold`, '直接答案门槛', value.faqDirectAnswerThreshold ?? 0.9, (n) =>
      onChange({ faqDirectAnswerThreshold: n ?? undefined }),
    )}
  </>
);

function MultiFilter<T extends string>({
  label,
  triggerLabel,
  options,
  selected,
  onChange,
  allByDefault,
}: {
  label: string;
  triggerLabel?: string;
  options: Array<{ value: T; label: string }>;
  selected: T[] | undefined;
  onChange: (next: T[] | undefined) => void;
  allByDefault?: boolean;
}) {
  const idPrefix = useId();
  const active = selected ?? (allByDefault ? options.map((o) => o.value) : []);
  const toggle = (val: T, on: boolean) => {
    if (allByDefault && on && active.length === 1) return;
    const next = on ? active.filter((v) => v !== val) : [...active, val];
    onChange(allByDefault ? (next.length === options.length ? undefined : next) : next.length ? next : undefined);
  };
  return (
    <Pop.Popover>
      <Pop.PopoverTrigger
        render={
          <Button variant="outline" size="sm" aria-label={label}>
            {!allByDefault && <Filter data-icon="inline-start" aria-hidden="true" />}
            {triggerLabel ?? label}
            {!allByDefault && active.length > 0 && (
              <span className="ml-1 rounded-full bg-selected px-1.5 text-xs">{active.length}</span>
            )}
          </Button>
        }
      />
      <Pop.PopoverContent align="start" className={allByDefault ? 'w-48' : 'w-64'}>
        {!options.length ? (
          <p className="text-xs text-muted-foreground">没有可选项</p>
        ) : (
          options.map((opt, i) => {
            const on = active.includes(opt.value);
            return (
              <label key={opt.value} htmlFor={`${idPrefix}-${i}`} className={OPT_CLS}>
                <Checkbox
                  id={`${idPrefix}-${i}`}
                  aria-label={opt.label}
                  checked={on}
                  onCheckedChange={() => toggle(opt.value, on)}
                />
                <span className="truncate">{opt.label}</span>
              </label>
            );
          })
        )}
        {!allByDefault && active.length > 0 && (
          <Button variant="link" size="xs" className="self-start" onClick={() => onChange(undefined)}>
            清除
          </Button>
        )}
      </Pop.PopoverContent>
    </Pop.Popover>
  );
}

function HitRow({
  hit,
  index,
  onOpen,
  inEval,
  onAddToEval,
}: {
  hit: KnowledgeSearchHit;
  index: number;
  onOpen: () => void;
  inEval?: boolean;
  onAddToEval?: () => void;
}) {
  const loc = C.locatorLabel(hit.locator) ?? Cit.citationPageLabel(Cit.citationFromHit(hit));
  const where = [loc, hit.heading].filter(Boolean).join(' · ');
  const excerpt = hit.quote.length > 40 ? `${hit.quote.slice(0, 40)}…` : hit.quote;
  const openLabel = `查看原文：${hit.title}${where ? `（${where}）` : ''}${excerpt ? `：${excerpt}` : ''}，命中 ${index + 1}`;
  return (
    <li className="flex flex-col gap-1 border-b py-3 last:border-b-0">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="rounded-tag border border-line px-1.5 text-xs text-muted-foreground">
          {C.contentKindLabel[hit.target?.kind ?? 'document']}
        </span>
        <span className="min-w-0 truncate text-sm font-medium text-fg" title={hit.title}>
          {hit.title}
        </span>
        {hit.heading && <span className="truncate text-xs text-muted-foreground">{hit.heading}</span>}
        <span className="ml-auto shrink-0 text-xs text-muted-foreground">
          {loc ? `${loc} · ` : ''}
          {C.scoreKindLabel(hit.scoreKind)} {hit.score.toFixed(4)}
        </span>
      </div>
      <p className="line-clamp-3 text-sm text-muted-foreground">{hit.quote}</p>
      {hit.faq && (
        <div className="flex flex-col gap-1 text-sm">
          <span className="text-sm text-muted-foreground">
            {hit.faq.questionKind === 'similar' ? '相似问' : '标准问'}：{hit.faq.matchedQuestion}
          </span>
          <span className="text-xs text-muted-foreground">
            {hit.faq.answerStrategy === 'random' ? '随机答案 · 本次 1 条' : `全部答案 · ${hit.faq.answers.length} 条`}
            {hit.faq.isRecommended ? ' · 推荐' : ''}
          </span>
          <ol className="flex list-decimal flex-col gap-1 pl-5 text-fg">
            {C.keyedEntries(hit.faq.answers, 'a').map((e) => (
              <li key={e.key}>{e.line}</li>
            ))}
          </ol>
        </div>
      )}
      {hit.parentContent && (
        <C.Disclosure label="父块上下文" className="text-sm text-muted-foreground" triggerClassName="text-sm">
          <p className="mt-1">{hit.parentContent}</p>
        </C.Disclosure>
      )}
      <Cit.ScoreBreakdown scores={hit.scores} scoreKind={hit.scoreKind} score={hit.score} />
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="link" size="xs" aria-label={openLabel} onClick={onOpen}>
          查看原文
        </Button>
        {onAddToEval && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={Boolean(inEval)}
            aria-label={inEval ? `${hit.title} 已在评估集` : `将「${hit.title}」加入评估集`}
            onClick={onAddToEval}
          >
            {inEval ? (
              <Check data-icon="inline-start" aria-hidden="true" />
            ) : (
              <Plus data-icon="inline-start" aria-hidden="true" />
            )}
            {inEval ? '已在评估集' : '加入评估集'}
          </Button>
        )}
        {hit.sourceUrl && (
          <a
            href={hit.sourceUrl}
            target="_blank"
            rel="noreferrer"
            className="w-fit text-xs text-muted-foreground underline underline-offset-2"
          >
            查看来源
          </a>
        )}
      </div>
    </li>
  );
}

export function KnowledgeSearchResults({
  result,
  emptyTitle,
  isInEval,
  onAddToEval,
}: {
  result: KnowledgeSearchResponse;
  emptyTitle: string;
  isInEval?: (hit: KnowledgeSearchHit) => boolean;
  onAddToEval?: (hit: KnowledgeSearchHit) => void;
}) {
  const [cited, setCited] = useState<Cit.KnowledgeCitation | null>(null);
  const d = result.diagnostics;
  const rerankLabel = d?.rerank === 'applied' ? '已应用' : d?.rerank === 'unavailable' ? '不可用' : '关闭';

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {result.degraded && (
        <PageNote title="向量检索不可用" description="当前结果只来自关键词匹配；请检查 embedding 模型配置。" />
      )}
      {(result.warnings?.length ?? 0) > 0 && (
        <ul className="flex flex-col gap-1">
          {result.warnings?.map((w) => (
            <li key={w.code} className="text-sm text-warning">
              {w.message}
            </li>
          ))}
        </ul>
      )}
      {result.directAnswer && (
        <div className="flex flex-col gap-1 rounded-item border border-line px-3 py-2">
          <span className="text-xs font-medium text-fg">
            直接答案{' '}
            <span className="ml-2 font-normal text-2xs text-muted-foreground">
              cosine {result.directAnswer.vectorScore.toFixed(3)}
            </span>
          </span>
          <ol className="flex list-decimal flex-col gap-1 pl-5 text-sm leading-relaxed text-fg">
            {C.keyedEntries(result.directAnswer.answers, 'd').map((e) => (
              <li key={e.key}>{e.line}</li>
            ))}
          </ol>
        </div>
      )}
      {!result.hits.length ? (
        <St.EmptyState
          variant="filter"
          scale="section"
          title={emptyTitle}
          description="尝试减少关键词、调整筛选条件或检查文档是否已完成解析。"
        />
      ) : (
        <ul className="flex flex-col">
          {result.hits.map((h, i) => (
            <HitRow
              key={h.chunkId}
              hit={h}
              index={i}
              onOpen={() => setCited(Cit.citationFromHit(h))}
              {...(onAddToEval
                ? {
                    inEval: isInEval?.(h) ?? false,
                    onAddToEval: () => onAddToEval(h),
                  }
                : {})}
            />
          ))}
        </ul>
      )}
      {d && (
        <C.Disclosure
          label={`诊断 · ${d.elapsedMs} ms · 返回 ${d.returned} / 融合 ${d.fused}`}
          className="rounded-item border border-line px-3 py-2"
        >
          <div className="mt-2 flex flex-col gap-2">
            <dl className="flex flex-wrap gap-x-4 gap-y-1 text-2xs text-muted-foreground">
              {(
                [
                  ['关键词路径', d.paths.keyword, true],
                  ['向量路径', d.paths.vector, true],
                  ['图片向量路径', d.paths.imageVector, true],
                  ['重排', rerankLabel, false],
                ] as const
              ).map(([k, v, mono]) => (
                <div key={k} className="flex gap-1">
                  <dt>{k}</dt>
                  <dd className={mono ? 'font-mono' : undefined}>{v}</dd>
                </div>
              ))}
            </dl>
            {d.candidates.length > 0 && (
              <div className="max-h-64 overflow-y-auto">
                <T.Table aria-label="检索诊断候选" size="xs">
                  <T.TableHeader>
                    <T.TableRow>
                      <T.TableHead scope="col" className="h-auto px-0 py-1 pr-2 text-2xs font-normal">
                        候选
                      </T.TableHead>
                      {DIAG_COLS.map((h, i) => (
                        <T.TableHead
                          key={h}
                          scope="col"
                          className={`h-auto px-0 py-1 ${i < 3 ? 'pr-2 ' : ''}text-right text-2xs font-normal`}
                        >
                          {h}
                        </T.TableHead>
                      ))}
                    </T.TableRow>
                  </T.TableHeader>
                  <T.TableBody>
                    {d.candidates.map((c) => {
                      const vals = [
                        c.scores.keyword?.toFixed(3) ?? '—',
                        c.scores.vector?.toFixed(3) ?? '—',
                        c.scores.rrf.toFixed(4),
                        c.scores.rerank?.toFixed(3) ?? '—',
                      ];
                      return (
                        <T.TableRow key={c.chunkId} hover="none">
                          <T.TableCell className="max-w-0 truncate px-0 py-1 pr-2 font-mono">{c.chunkId}</T.TableCell>
                          {DIAG_COLS.map((h, i) => (
                            <T.TableCell
                              key={h}
                              className={`px-0 py-1 ${i < 3 ? 'pr-2 ' : ''}text-right font-mono tabular-nums`}
                            >
                              {vals[i]}
                            </T.TableCell>
                          ))}
                        </T.TableRow>
                      );
                    })}
                  </T.TableBody>
                </T.Table>
              </div>
            )}
          </div>
        </C.Disclosure>
      )}
      {cited && <Cit.KnowledgeHitDialog citation={cited} onClose={() => setCited(null)} />}
    </div>
  );
}

const TUNED_KEYS = [
  'kinds',
  'rerank',
  'minVectorScore',
  'onlyRecommended',
  'faqPriority',
  'faqDirectAnswerThreshold',
] as const;

type KnowledgeSearchDefaults = Pick<KnowledgeSearchState, (typeof TUNED_KEYS)[number]>;

function defaultsFromBase(base: KnowledgeBase): KnowledgeSearchDefaults | null {
  const rd = base.settings.retrievalDefaults;
  if (!rd) return null;
  const out: KnowledgeSearchDefaults = {};
  if (rd.kinds && rd.kinds.length > 0 && rd.kinds.length < ALL_KINDS.length) {
    out.kinds = rd.kinds;
  }
  if (rd.rerank !== undefined) out.rerank = rd.rerank;
  if (rd.minVectorScore !== undefined) out.minVectorScore = rd.minVectorScore;
  if (rd.onlyRecommended !== undefined) out.onlyRecommended = rd.onlyRecommended;
  if (rd.faqPriority !== undefined) out.faqPriority = rd.faqPriority;
  if (rd.faqDirectAnswerThreshold !== undefined) out.faqDirectAnswerThreshold = rd.faqDirectAnswerThreshold;
  return Object.keys(out).length > 0 ? out : null;
}

const SEARCH_MODES = [
  { value: 'text', label: '文本检索', icon: Search },
  { value: 'image', label: '以图搜图', icon: ImagePlus },
] as const;

export function SearchTab({
  baseId,
  base,
  canExecute,
  canUpdate = false,
  state,
  onChange,
  onOpenDocument,
  onOpenEvaluations,
}: {
  baseId: string;
  base?: KnowledgeBase | undefined;
  canExecute: boolean;
  canUpdate?: boolean;
  state: KnowledgeSearchState;
  onChange: (patch: Partial<KnowledgeSearchState>, replace?: boolean) => void;
  onOpenDocument?: ((documentId: string) => void) | undefined;
  onOpenEvaluations?: () => void;
}) {
  const [searchMode, setSearchMode] = useState<'text' | 'image'>('text');
  const q = state.q ?? '';
  const [draft, setDraft] = useState(q);
  const [prevQ, setPrevQ] = useState(q);
  if (q !== prevQ) {
    setPrevQ(q);
    setDraft(q);
  }
  const rd = base?.settings.retrievalDefaults;
  const [tuning, setTuning] = useState<{
    baseId: string;
    topK?: number;
    rrfK?: number;
    imageVectorMinScore?: number;
  } | null>(null);
  const curTuning = tuning?.baseId === baseId ? tuning : null;
  const topK = curTuning?.topK ?? rd?.topK ?? 10;
  const rrfK = curTuning?.rrfK ?? rd?.rrfK ?? 60;
  const imageVectorMinScore =
    curTuning?.imageVectorMinScore ??
    rd?.imageVectorMinScore ??
    base?.settings.imageProcessing.imageVectorMinScore ??
    0.3;
  const setTopK = (next: number) =>
    setTuning((prev) => ({ ...(prev?.baseId === baseId ? prev : {}), baseId, topK: next }));
  const setRrfK = (next: number) =>
    setTuning((prev) => ({ ...(prev?.baseId === baseId ? prev : {}), baseId, rrfK: next }));
  const setImageVectorMinScore = (next: number) =>
    setTuning((prev) => ({ ...(prev?.baseId === baseId ? prev : {}), baseId, imageVectorMinScore: next }));
  const updateBase = Q.useUpdateKnowledgeBase();
  const hydratedRef = useRef<string | null>(null);
  const [folders, tags] = [Q.useKnowledgeFolders(baseId), Q.useKnowledgeTags(baseId)];
  const terms = state.q ?? '';
  const result = Q.useKnowledgeSearch(baseId, { ...defined(state), limit: topK, q: terms });
  const ensureEvalBase = useKnowledgeEvalStore((s) => s.ensureBase);
  const addEvalHit = useKnowledgeEvalStore((s) => s.addHit);
  const evalCases = useKnowledgeEvalStore((s) => selectKnowledgeEvalBase(s, baseId).cases);

  useEffect(() => {
    ensureEvalBase(baseId);
  }, [baseId, ensureEvalBase]);

  useEffect(() => {
    if (!base || hydratedRef.current === base.id) return;
    hydratedRef.current = base.id;
    const hasExplicitTuning = TUNED_KEYS.some((k) => state[k] !== undefined);
    if (hasExplicitTuning) return;
    const saved = defaultsFromBase(base);
    if (saved) onChange(saved, true);
  }, [base, onChange, state]);

  const applyAsDefaults = async () => {
    if (!base || !canUpdate) return;
    const minVec = state.minVectorScore ?? 0.3;
    try {
      await updateBase.mutateAsync({
        baseId,
        patch: {
          settings: {
            ...base.settings,
            retrievalDefaults: {
              kinds: state.kinds ?? ALL_KINDS,
              rerank: state.rerank ?? true,
              topK,
              rrfK,
              minVectorScore: minVec,
              onlyRecommended: state.onlyRecommended ?? false,
              faqPriority: state.faqPriority ?? false,
              faqDirectAnswerThreshold: state.faqDirectAnswerThreshold ?? 0.9,
              imageVectorMinScore,
            },
            imageProcessing: {
              ...base.settings.imageProcessing,
              imageVectorMinScore,
            },
          },
        },
      });
      toastSuccess('已保存为本库默认检索配置');
    } catch (err) {
      toastError(err);
    }
  };

  if (!canExecute)
    return (
      <St.EmptyState
        variant="permission"
        scale="section"
        title="没有检索与处理权限"
        description="当前账号仅可查看内容，检索需要 knowledge.execute 权限。"
      />
    );

  const kindLabel = state.kinds ? state.kinds.map((k) => C.contentKindLabel[k]).join(' / ') : '全部类型';
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentedToggle label="检索方式" value={searchMode} options={SEARCH_MODES} onChange={setSearchMode} />
      </div>
      {searchMode === 'image' ? (
        <ImageSearchPanel baseId={baseId} base={base} canExecute={canExecute} onOpenDocument={onOpenDocument} />
      ) : (
        <>
          <form
            className="flex min-w-0 flex-wrap items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              const next = draft.trim();
              if (next === terms) return void (next && result.refetch());
              onChange({ q: next || undefined }, true);
            }}
          >
            <SearchInput
              label="检索知识库"
              placeholder="输入问题或关键词…"
              value={draft}
              onChange={setDraft}
              className="min-w-48 flex-1 sm:max-w-md"
              inputId="knowledge-search"
            />
            <Button type="submit" disabled={!draft.trim()}>
              <Search data-icon="inline-start" aria-hidden="true" /> 检索
            </Button>
          </form>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <MultiFilter
              label="目录"
              options={(folders.data ?? []).map((f) => ({ value: f.id, label: f.name }))}
              selected={state.folders}
              onChange={(folders) => onChange({ folders })}
            />
            <MultiFilter
              label="标签"
              options={(tags.data ?? []).map((t) => ({ value: t.name, label: t.name }))}
              selected={state.tags}
              onChange={(tags) => onChange({ tags })}
            />
            <MultiFilter
              label="按类型筛选"
              triggerLabel={kindLabel}
              options={ALL_KINDS.map((k) => ({ value: k, label: C.contentKindLabel[k] }))}
              selected={state.kinds}
              onChange={(kinds) => onChange({ kinds })}
              allByDefault
            />
            <C.InlineSwitch
              label="重排"
              ariaLabel="启用重排"
              checked={state.rerank ?? true}
              onChange={(c) => onChange({ rerank: c ? undefined : false })}
            />
            <C.NumericStepField
              id="knowledge-top-k"
              label="Top K"
              value={topK}
              min={1}
              max={50}
              step={1}
              className="w-28"
              onChange={(n) => setTopK(n && n >= 1 && n <= 50 ? Math.round(n) : 10)}
            />
            <C.NumericStepField
              id="knowledge-rrf-k"
              label="RRF K"
              value={rrfK}
              min={1}
              max={500}
              step={5}
              className="w-28"
              onChange={(n) => setRrfK(n && n >= 1 && n <= 500 ? Math.round(n) : 60)}
            />
            {scoreStep('knowledge-min-vector', '向量门槛', state.minVectorScore ?? 0.3, (n) =>
              onChange({ minVectorScore: n ?? undefined }),
            )}
            {scoreStep('knowledge-img-min-vector', '图片向量门槛', imageVectorMinScore, (n) =>
              setImageVectorMinScore(n ?? 0.3),
            )}
            <FaqRetrievalControls idPrefix="knowledge-search" value={state} onChange={(p) => onChange(p)} />
            <span className="flex items-center gap-2 text-xs text-muted-foreground">
              <Checkbox
                checked={state.diagnostics === true}
                onCheckedChange={(c) => onChange({ diagnostics: c ? true : undefined })}
                aria-label="显示诊断"
              />{' '}
              诊断
            </span>
            {canUpdate && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="ml-auto"
                disabled={updateBase.isPending}
                aria-busy={updateBase.isPending}
                onClick={() => void applyAsDefaults()}
              >
                <Save data-icon="inline-start" aria-hidden="true" />
                {updateBase.isPending ? '应用中…' : '应用为本库默认检索配置'}
              </Button>
            )}
          </div>
          {terms === '' ? (
            <St.EmptyState
              variant="idle"
              scale="section"
              icon={<Search aria-hidden="true" />}
              title="输入问题测试知识库召回"
              description="将按当前分块与向量配置返回匹配片段与得分。"
            />
          ) : result.isPending ? (
            <St.LoadingState />
          ) : result.isError ? (
            <St.ErrorState error={result.error} onRetry={() => void result.refetch()} />
          ) : (
            result.data && (
              <KnowledgeSearchResults
                result={result.data}
                emptyTitle="没有匹配的分块"
                isInEval={(hit) => isHitInEvalCases(evalCases, terms, hit)}
                onAddToEval={(hit) => {
                  const res = addEvalHit(baseId, terms, hit);
                  if (!res.added) return;
                  toast.success(
                    res.merged
                      ? `已合并到现有评估用例（共 ${res.total} 条）`
                      : `已加入评估集（共 ${res.total} 条用例）`,
                    onOpenEvaluations
                      ? {
                          duration: 5000,
                          action: { label: '去批量评估', onAction: onOpenEvaluations },
                        }
                      : undefined,
                  );
                }}
              />
            )
          )}
        </>
      )}
    </div>
  );
}
