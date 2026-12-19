import type { KnowledgeBase } from '@agentport/shared';
import {
  ArrowUpRight,
  Check,
  ClipboardCheck,
  ExternalLink,
  FileText,
  Filter,
  ImagePlus,
  Plus,
  Save,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';

import type { KnowledgeContentKind, KnowledgeSearchHit, KnowledgeSearchResponse } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { isHitInEvalCases, selectKnowledgeEvalBase, useKnowledgeEvalStore } from '../../lib/knowledge-eval.js';
import * as Q from '../../lib/queries.js';
import { toast, toastError, toastSuccess } from '../../lib/toast.js';
import { PageNote } from '../page.js';
import { SearchInput } from '../search-input.js';
import * as St from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { defined } from '../ui/part-class.js';
import * as Pop from '../ui/popover.js';
import { Switch } from '../ui/switch.js';
import { SegmentedToggle } from '../view-toggle.js';
import { HighlightedText, ImageSearchPanel, ScoreDetails, SearchDiagnosticsDisclosure } from './image-search-panel.js';
import * as Cit from './knowledge-citations.js';
import * as C from './knowledge-common.js';
import { KnowledgeEvaluations } from './knowledge-eval-panel.js';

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
type SearchWorkbenchMode = 'search' | 'image' | 'eval';

const ALL_KINDS: KnowledgeContentKind[] = ['document', 'faq', 'wiki'];
const TUNED_KEYS = [
  'kinds',
  'rerank',
  'minVectorScore',
  'onlyRecommended',
  'faqPriority',
  'faqDirectAnswerThreshold',
] as const;
const OPT_CLS =
  'flex cursor-pointer items-center gap-2 rounded-item px-1.5 py-1 text-sm text-fg transition-colors duration-150 ease-out-soft hover:bg-hover';
const WORKBENCH_MODES = [
  { value: 'search', label: '文本检索', icon: Search },
  { value: 'image', label: '以图搜图', icon: ImagePlus },
  { value: 'eval', label: '离线评估', icon: ClipboardCheck },
] as const;

const scoreText = (h: Pick<KnowledgeSearchHit, 'score' | 'scoreKind'>) =>
  h.scoreKind === 'rerank' ? `重排 ${h.score.toFixed(3)}` : `RRF ${h.score.toFixed(4)}`;

const scoreStep = (id: string, label: string, value: number, onChange: (n: number | null) => void) => (
  <C.NumericStepField id={id} label={label} value={value} min={-1} max={1} step={0.05} onChange={onChange} />
);

const intStep = (
  id: string,
  label: string,
  value: number,
  max: number,
  step: number,
  onChange: (n: number) => void,
) => (
  <C.NumericStepField
    id={id}
    label={label}
    value={value}
    min={1}
    max={max}
    step={step}
    onChange={(n) => onChange(n && n >= 1 && n <= max ? Math.round(n) : value)}
  />
);

const SwitchRow = (p: { label: string; ariaLabel?: string; checked: boolean; onChange: (v: boolean) => void }) => (
  <div className="flex items-center justify-between gap-2 text-xs text-fg">
    <span>{p.label}</span>
    <Switch checked={p.checked} onCheckedChange={p.onChange} aria-label={p.ariaLabel ?? p.label} size="sm" />
  </div>
);

export const FaqRetrievalControls = (p: {
  idPrefix: string;
  value: FaqRetrievalOptions;
  onChange: (patch: FaqRetrievalOptions) => void;
}) => (
  <div className="flex flex-col gap-2.5">
    <SwitchRow
      label="只推荐 FAQ"
      ariaLabel="只返回推荐 FAQ"
      checked={p.value.onlyRecommended ?? false}
      onChange={(c) => p.onChange({ onlyRecommended: c ? true : undefined })}
    />
    <SwitchRow
      label="FAQ 优先"
      checked={p.value.faqPriority ?? false}
      onChange={(c) => p.onChange({ faqPriority: c ? true : undefined })}
    />
    {scoreStep(`${p.idPrefix}-direct-threshold`, '直接答案门槛', p.value.faqDirectAnswerThreshold ?? 0.9, (n) =>
      p.onChange({ faqDirectAnswerThreshold: n ?? undefined }),
    )}
  </div>
);

function MultiFilter<T extends string>(p: {
  label: string;
  triggerLabel?: string;
  options: Array<{ value: T; label: string }>;
  selected: T[] | undefined;
  onChange: (next: T[] | undefined) => void;
  allByDefault?: boolean;
}) {
  const idPrefix = useId();
  const active = p.selected ?? (p.allByDefault ? p.options.map((o) => o.value) : []);
  const toggle = (val: T, on: boolean) => {
    if (p.allByDefault && on && active.length === 1) return;
    const next = on ? active.filter((v) => v !== val) : [...active, val];
    p.onChange(p.allByDefault ? (next.length === p.options.length ? undefined : next) : next.length ? next : undefined);
  };
  return (
    <Pop.Popover>
      <Pop.PopoverTrigger
        render={
          <Button variant="outline" size="sm" aria-label={p.label} className="w-full justify-between">
            <span className="flex min-w-0 items-center gap-1.5 truncate">
              {!p.allByDefault && <Filter className="size-3.5 shrink-0" aria-hidden="true" />}
              <span className="truncate">{p.triggerLabel ?? p.label}</span>
            </span>
            {!p.allByDefault && active.length > 0 && (
              <span className="shrink-0 rounded-full bg-selected px-1.5 text-2xs tabular-nums text-fg">
                {active.length}
              </span>
            )}
          </Button>
        }
      />
      <Pop.PopoverContent align="start" className={p.allByDefault ? 'w-52' : 'w-64'}>
        {!p.options.length ? (
          <p className="text-xs text-muted-foreground">没有可选项</p>
        ) : (
          <div className="flex max-h-56 flex-col gap-0.5 overflow-y-auto">
            {p.options.map((opt, i) => (
              <label key={opt.value} htmlFor={`${idPrefix}-${i}`} className={OPT_CLS}>
                <Checkbox
                  id={`${idPrefix}-${i}`}
                  aria-label={opt.label}
                  checked={active.includes(opt.value)}
                  onCheckedChange={() => toggle(opt.value, active.includes(opt.value))}
                />
                <span className="truncate">{opt.label}</span>
              </label>
            ))}
          </div>
        )}
        {!p.allByDefault && active.length > 0 && (
          <Button variant="link" size="xs" className="mt-1 self-start" onClick={() => p.onChange(undefined)}>
            清除
          </Button>
        )}
      </Pop.PopoverContent>
    </Pop.Popover>
  );
}

function HitFaqBlock({
  faq,
  query,
  full,
}: {
  faq: NonNullable<KnowledgeSearchHit['faq']>;
  query?: string | undefined;
  full?: boolean;
}) {
  return (
    <div
      className={cn(
        'flex flex-col gap-1 rounded-item text-xs',
        full ? 'border border-line p-3' : 'bg-sunken/60 px-2.5 py-2',
      )}
    >
      <span className={full ? 'font-medium text-fg' : 'text-muted-foreground'}>
        {faq.questionKind === 'similar' ? '相似问' : '标准问'}：
        <HighlightedText text={faq.matchedQuestion} query={query} />
      </span>
      {full && (
        <span className="text-muted-foreground">
          {faq.answerStrategy === 'random' ? '随机答案 · 本次 1 条' : `全部答案 · ${faq.answers.length} 条`}
          {faq.isRecommended ? ' · 推荐' : ''}
        </span>
      )}
      <ol className="flex list-decimal flex-col gap-0.5 pl-4 text-fg">
        {C.keyedEntries(faq.answers, full ? 'pa' : 'a').map((e) => (
          <li key={e.key} className={full ? undefined : 'line-clamp-2'}>
            {e.line}
          </li>
        ))}
      </ol>
    </div>
  );
}

function HitActions(p: {
  hit: KnowledgeSearchHit;
  pane?: boolean;
  onOpenModal: () => void;
  onOpenDocument?: ((id: string) => void) | undefined;
  inEval?: boolean;
  onAddToEval?: (() => void) | undefined;
}) {
  const sz = p.pane ? 'sm' : 'xs';
  const v2 = p.pane ? 'outline' : 'ghost';
  return (
    <>
      {(p.hit.target?.kind ?? 'document') === 'document' && p.onOpenDocument && (
        <Button
          type="button"
          variant={p.pane ? 'default' : 'ghost'}
          size={sz}
          onClick={() => p.onOpenDocument?.(p.hit.documentId)}
        >
          {p.pane ? '跳转到文档' : '打开文档'}
          <ArrowUpRight data-icon="inline-end" aria-hidden="true" />
        </Button>
      )}
      <Button type="button" variant={v2} size={sz} onClick={p.onOpenModal}>
        {!p.pane && <FileText data-icon="inline-start" aria-hidden="true" />}
        {p.pane ? '查看完整原文' : '原文'}
      </Button>
      {p.onAddToEval && (
        <Button
          type="button"
          variant={v2}
          size={sz}
          disabled={Boolean(p.inEval)}
          aria-label={p.inEval ? `${p.hit.title} 已在评估集` : `将「${p.hit.title}」加入评估集`}
          onClick={p.onAddToEval}
        >
          {!p.pane &&
            (p.inEval ? (
              <Check data-icon="inline-start" aria-hidden="true" />
            ) : (
              <Plus data-icon="inline-start" aria-hidden="true" />
            ))}
          {p.inEval ? '已在评估集' : '加入评估集'}
        </Button>
      )}
      {p.pane && p.hit.sourceUrl && (
        <a
          href={p.hit.sourceUrl}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 text-xs text-muted-foreground underline underline-offset-2 hover:text-fg"
        >
          外部来源
          <ExternalLink className="size-3" aria-hidden="true" />
        </a>
      )}
    </>
  );
}

export function KnowledgeSearchResults(p: {
  result: KnowledgeSearchResponse;
  emptyTitle: string;
  highlightQuery?: string | undefined;
  splitPreview?: boolean;
  selectedChunkId?: string | null;
  onSelectHit?: ((hit: KnowledgeSearchHit | null) => void) | undefined;
  onOpenDocument?: ((documentId: string) => void) | undefined;
  isInEval?: (hit: KnowledgeSearchHit) => boolean;
  onAddToEval?: (hit: KnowledgeSearchHit) => void;
}) {
  const [cited, setCited] = useState<Cit.KnowledgeCitation | null>(null);
  const [internalId, setInternalId] = useState<string | null>(null);
  const activeId = p.selectedChunkId !== undefined ? p.selectedChunkId : internalId;
  const selectHit = (hit: KnowledgeSearchHit | null) => {
    setInternalId(hit?.chunkId ?? null);
    p.onSelectHit?.(hit);
  };
  const selHit = p.splitPreview ? (p.result.hits.find((h) => h.chunkId === activeId) ?? null) : null;
  const d = p.result.diagnostics;
  const extraWarnings = (p.result.warnings ?? []).filter(
    (w) => !(p.result.degraded && w.code === 'embedding_unavailable'),
  );
  const bannerTitle = p.result.degraded
    ? '向量检索不可用（已降级为关键词匹配）'
    : extraWarnings.length > 0
      ? '检索提示'
      : null;
  const bannerDesc = [
    ...new Set([
      ...(p.result.degraded ? ['请检查知识库绑定的 Embedding 模型配置。'] : []),
      ...extraWarnings.map((w) => w.message),
    ]),
  ].join(' ');
  const hitActionProps = (h: KnowledgeSearchHit) => ({
    hit: h,
    onOpenModal: () => setCited(Cit.citationFromHit(h)),
    onOpenDocument: p.onOpenDocument,
    inEval: p.isInEval?.(h) ?? false,
    onAddToEval: p.onAddToEval ? () => p.onAddToEval?.(h) : undefined,
  });

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {bannerTitle && <PageNote title={bannerTitle} {...(bannerDesc ? { description: bannerDesc } : {})} />}
      {p.result.directAnswer && (
        <div className="flex flex-col gap-1.5 rounded-card border border-line bg-sunken/50 px-3.5 py-3">
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-fg">FAQ 直接答案</span>
            <StatusBadge tone="mono">
              <span className="tabular-nums">cosine {p.result.directAnswer.vectorScore.toFixed(3)}</span>
            </StatusBadge>
          </div>
          <ol className="flex list-decimal flex-col gap-1 pl-5 text-sm leading-relaxed text-fg">
            {C.keyedEntries(p.result.directAnswer.answers, 'd').map((e) => (
              <li key={e.key}>{e.line}</li>
            ))}
          </ol>
        </div>
      )}
      {!p.result.hits.length ? (
        <St.EmptyState
          variant="filter"
          scale="section"
          title={p.emptyTitle}
          description="尝试减少关键词、调整筛选条件或检查文档是否已完成解析。"
        />
      ) : (
        <div
          className={cn(
            'grid min-w-0 gap-4',
            selHit ? 'lg:grid-cols-[minmax(0,1fr)_minmax(300px,380px)] lg:items-start' : 'grid-cols-1',
          )}
        >
          <ul className="flex min-w-0 flex-col gap-2.5">
            {p.result.hits.map((h, i) => {
              const loc = C.locatorLabel(h.locator) ?? Cit.citationPageLabel(Cit.citationFromHit(h));
              const isSel = selHit?.chunkId === h.chunkId;
              return (
                <li
                  key={h.chunkId}
                  className={cn(
                    'flex flex-col gap-2 rounded-card border p-3.5 transition-colors duration-150 ease-out-soft',
                    isSel ? 'border-line-strong bg-sunken/70' : 'border-line bg-surface hover:bg-hover/40',
                  )}
                >
                  <div className="flex min-w-0 items-start gap-2">
                    <button
                      type="button"
                      onClick={() => (p.splitPreview ? selectHit(isSel ? null : h) : setCited(Cit.citationFromHit(h)))}
                      aria-pressed={isSel}
                      className="flex min-w-0 flex-1 flex-col gap-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className="font-mono text-2xs tabular-nums text-muted-foreground">#{i + 1}</span>
                        <span className="rounded-tag bg-sunken px-1.5 py-0.5 text-2xs text-muted-foreground">
                          {C.contentKindLabel[h.target?.kind ?? 'document']}
                        </span>
                        <span className="min-w-0 truncate text-sm font-medium text-fg" title={h.title}>
                          {h.title}
                        </span>
                        {loc && <span className="shrink-0 text-xs text-muted-foreground">{loc}</span>}
                      </div>
                      {h.heading && <span className="truncate text-xs text-muted-foreground">{h.heading}</span>}
                      <p className="line-clamp-3 text-sm leading-relaxed text-muted-foreground">
                        <HighlightedText text={h.quote} query={p.highlightQuery} />
                      </p>
                    </button>
                    <StatusBadge tone="mono" className="shrink-0">
                      <span className="tabular-nums">{scoreText(h)}</span>
                    </StatusBadge>
                  </div>
                  {h.faq && <HitFaqBlock faq={h.faq} query={p.highlightQuery} />}
                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <C.Disclosure label="得分明细" className="min-w-0 flex-1" triggerClassName="w-auto text-2xs">
                      <ScoreDetails hit={h} />
                    </C.Disclosure>
                    <div className="ml-auto flex shrink-0 flex-wrap items-center gap-1.5">
                      <HitActions {...hitActionProps(h)} />
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
          {selHit && (
            <aside
              aria-label="命中片段详情预览"
              className="flex min-w-0 flex-col gap-3 rounded-card border border-line bg-surface p-4"
            >
              <div className="flex items-start justify-between gap-2 border-b border-line pb-3">
                <div className="flex min-w-0 flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <StatusBadge tone="outline">{C.contentKindLabel[selHit.target?.kind ?? 'document']}</StatusBadge>
                    <StatusBadge tone="mono">
                      <span className="tabular-nums">{scoreText(selHit)}</span>
                    </StatusBadge>
                  </div>
                  <h3 className="text-sm font-medium text-fg break-words">{selHit.title}</h3>
                  {(C.locatorLabel(selHit.locator) || selHit.heading) && (
                    <span className="text-xs text-muted-foreground">
                      {[C.locatorLabel(selHit.locator), selHit.heading].filter(Boolean).join(' · ')}
                    </span>
                  )}
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="关闭预览"
                  onClick={() => selectHit(null)}
                >
                  <X aria-hidden="true" />
                </Button>
              </div>
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-fg">命中分块正文</span>
                <div className="max-h-72 overflow-y-auto rounded-item bg-sunken/60 p-3 text-sm leading-relaxed whitespace-pre-wrap text-fg">
                  <HighlightedText text={selHit.quote} query={p.highlightQuery} />
                </div>
              </div>
              {selHit.parentContent && (
                <div className="flex flex-col gap-1.5">
                  <span className="text-xs font-medium text-fg">父块上下文</span>
                  <div className="max-h-56 overflow-y-auto rounded-item border border-line bg-surface p-3 text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">
                    <HighlightedText text={selHit.parentContent} query={p.highlightQuery} />
                  </div>
                </div>
              )}
              {selHit.faq && <HitFaqBlock faq={selHit.faq} query={p.highlightQuery} full />}
              <div className="flex flex-col gap-1 border-t border-line pt-2.5">
                <span className="text-xs font-medium text-muted-foreground">得分明细</span>
                <ScoreDetails hit={selHit} />
              </div>
              <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
                <HitActions {...hitActionProps(selHit)} pane />
              </div>
            </aside>
          )}
        </div>
      )}
      {d && <SearchDiagnosticsDisclosure diagnostics={d} />}
      {cited && <Cit.KnowledgeHitDialog citation={cited} onClose={() => setCited(null)} />}
    </div>
  );
}

const defaultsFromBase = (base: KnowledgeBase) => {
  const rd = base.settings.retrievalDefaults;
  if (!rd) return null;
  const out = defined({
    kinds: rd.kinds && rd.kinds.length > 0 && rd.kinds.length < ALL_KINDS.length ? rd.kinds : undefined,
    rerank: rd.rerank,
    minVectorScore: rd.minVectorScore,
    onlyRecommended: rd.onlyRecommended,
    faqPriority: rd.faqPriority,
    faqDirectAnswerThreshold: rd.faqDirectAnswerThreshold,
  });
  return Object.keys(out).length > 0 ? out : null;
};

const resolveMode = (initial: SearchWorkbenchMode | undefined, panel: string | undefined): SearchWorkbenchMode =>
  initial ??
  (panel === 'evaluations' ||
  (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('panel') === 'evaluations')
    ? 'eval'
    : 'search');

export function SearchTab({
  baseId,
  base,
  canExecute,
  canUpdate = false,
  initialMode,
  state,
  onChange,
  onOpenDocument,
  onOpenEvaluations,
}: {
  baseId: string;
  base?: KnowledgeBase | undefined;
  canExecute: boolean;
  canUpdate?: boolean;
  initialMode?: SearchWorkbenchMode | undefined;
  state: KnowledgeSearchState & { panel?: string | undefined };
  onChange: (patch: Partial<KnowledgeSearchState>, replace?: boolean) => void;
  onOpenDocument?: ((documentId: string) => void) | undefined;
  onOpenEvaluations?: () => void;
}) {
  const [mode, setMode] = useState<SearchWorkbenchMode>(() => resolveMode(initialMode, state.panel));
  const [paramsOpen, setParamsOpen] = useState(true);
  const [selectedChunkId, setSelectedChunkId] = useState<string | null>(null);
  const q = state.q ?? '';
  const [draft, setDraft] = useState(q);
  const [prevQ, setPrevQ] = useState(q);
  if (q !== prevQ) {
    setPrevQ(q);
    setDraft(q);
    setSelectedChunkId(null);
  }
  const rd = base?.settings.retrievalDefaults;
  const [tuning, setTuning] = useState<{
    baseId: string;
    topK?: number;
    rrfK?: number;
    imageVectorMinScore?: number;
  } | null>(null);
  const cur = tuning?.baseId === baseId ? tuning : null;
  const topK = cur?.topK ?? rd?.topK ?? 10;
  const rrfK = cur?.rrfK ?? rd?.rrfK ?? 60;
  const imgMin =
    cur?.imageVectorMinScore ?? rd?.imageVectorMinScore ?? base?.settings.imageProcessing.imageVectorMinScore ?? 0.3;
  const patchTuning = (p: Partial<{ topK: number; rrfK: number; imageVectorMinScore: number }>) =>
    setTuning((prev) => ({ ...(prev?.baseId === baseId ? prev : {}), baseId, ...p }));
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
    if (TUNED_KEYS.some((k) => state[k] !== undefined)) return;
    const saved = defaultsFromBase(base);
    if (saved) onChange(saved, true);
  }, [base, onChange, state]);

  const applyAsDefaults = async () => {
    if (!base || !canUpdate) return;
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
              minVectorScore: state.minVectorScore ?? 0.3,
              onlyRecommended: state.onlyRecommended ?? false,
              faqPriority: state.faqPriority ?? false,
              faqDirectAnswerThreshold: state.faqDirectAnswerThreshold ?? 0.9,
              imageVectorMinScore: imgMin,
            },
            imageProcessing: { ...base.settings.imageProcessing, imageVectorMinScore: imgMin },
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
  const filterCount =
    (state.folders?.length ?? 0) +
    (state.tags?.length ?? 0) +
    (state.kinds && state.kinds.length < ALL_KINDS.length ? 1 : 0);

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentedToggle label="检索与评估模式" value={mode} options={WORKBENCH_MODES} onChange={setMode} />
        {mode === 'search' && (
          <Button
            type="button"
            variant={paramsOpen ? 'secondary' : 'outline'}
            size="sm"
            aria-expanded={paramsOpen}
            onClick={() => setParamsOpen((v) => !v)}
          >
            <SlidersHorizontal data-icon="inline-start" aria-hidden="true" />
            检索参数
            {filterCount > 0 && (
              <span className="ml-1 rounded-full bg-selected px-1.5 text-2xs tabular-nums text-fg">{filterCount}</span>
            )}
          </Button>
        )}
      </div>

      {mode === 'image' ? (
        <ImageSearchPanel baseId={baseId} base={base} canExecute={canExecute} onOpenDocument={onOpenDocument} />
      ) : mode === 'eval' ? (
        <KnowledgeEvaluations baseId={baseId} canExecute={canExecute} />
      ) : (
        <div className="flex min-w-0 items-start gap-4">
          <div className="flex min-w-0 flex-1 flex-col gap-3">
            <form
              className="flex min-w-0 items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                const next = draft.trim();
                if (next === terms) return void (next && result.refetch());
                onChange({ q: next || undefined }, true);
              }}
            >
              <SearchInput
                label="检索知识库"
                placeholder="输入问题或关键词测试召回…"
                value={draft}
                onChange={setDraft}
                className="min-w-0 flex-1"
                inputId="knowledge-search"
              />
              <Button type="submit" disabled={!draft.trim()}>
                <Search data-icon="inline-start" aria-hidden="true" /> 检索
              </Button>
            </form>
            {terms === '' ? (
              <St.EmptyState
                variant="idle"
                scale="section"
                icon={<Search aria-hidden="true" />}
                title="输入问题测试知识库召回"
                description="将按当前分块与向量配置返回匹配片段与得分，点击任意命中项可展开分块与父块上下文。"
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
                  highlightQuery={terms}
                  splitPreview
                  selectedChunkId={selectedChunkId}
                  onSelectHit={(hit) => {
                    setSelectedChunkId(hit?.chunkId ?? null);
                    if (hit) setParamsOpen(false);
                  }}
                  onOpenDocument={onOpenDocument}
                  isInEval={(hit) => isHitInEvalCases(evalCases, terms, hit)}
                  onAddToEval={(hit) => {
                    const res = addEvalHit(baseId, terms, hit);
                    if (!res.added) return;
                    toast.success(
                      res.merged
                        ? `已合并到现有评估用例（共 ${res.total} 条）`
                        : `已加入评估集（共 ${res.total} 条用例）`,
                      {
                        duration: 5000,
                        action: {
                          label: '去批量评估',
                          onAction: () => (onOpenEvaluations ? onOpenEvaluations() : setMode('eval')),
                        },
                      },
                    );
                  }}
                />
              )
            )}
          </div>
          {paramsOpen && (
            <aside
              aria-label="检索参数面板"
              className="flex w-72 shrink-0 flex-col gap-4 rounded-card border border-line bg-surface p-4"
            >
              <div className="flex items-center justify-between border-b border-line pb-2.5">
                <span className="text-sm font-medium text-fg">检索参数</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="收起检索参数"
                  onClick={() => setParamsOpen(false)}
                >
                  <X aria-hidden="true" />
                </Button>
              </div>
              <section className="flex flex-col gap-2">
                <span className="text-xs font-medium text-muted-foreground">范围过滤</span>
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
              </section>
              <section className="flex flex-col gap-2.5 border-t border-line pt-3">
                <span className="text-xs font-medium text-muted-foreground">排序与阈值</span>
                <SwitchRow
                  label="启用重排"
                  ariaLabel="启用重排"
                  checked={state.rerank ?? true}
                  onChange={(c) => onChange({ rerank: c ? undefined : false })}
                />
                <div className="grid grid-cols-2 gap-2">
                  {intStep('knowledge-top-k', 'Top K', topK, 50, 1, (n) => patchTuning({ topK: n }))}
                  {intStep('knowledge-rrf-k', 'RRF K', rrfK, 500, 5, (n) => patchTuning({ rrfK: n }))}
                </div>
                {scoreStep('knowledge-min-vector', '向量门槛', state.minVectorScore ?? 0.3, (n) =>
                  onChange({ minVectorScore: n ?? undefined }),
                )}
                {scoreStep('knowledge-img-min-vector', '图片向量门槛', imgMin, (n) =>
                  patchTuning({ imageVectorMinScore: n ?? 0.3 }),
                )}
                <SwitchRow
                  label="显示诊断信息"
                  ariaLabel="显示诊断"
                  checked={state.diagnostics === true}
                  onChange={(c) => onChange({ diagnostics: c ? true : undefined })}
                />
              </section>
              <section className="flex flex-col gap-2.5 border-t border-line pt-3">
                <span className="text-xs font-medium text-muted-foreground">FAQ 策略</span>
                <FaqRetrievalControls idPrefix="knowledge-search" value={state} onChange={(p) => onChange(p)} />
              </section>
              {canUpdate && (
                <div className="border-t border-line pt-3">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="w-full"
                    disabled={updateBase.isPending}
                    aria-busy={updateBase.isPending}
                    onClick={() => void applyAsDefaults()}
                  >
                    <Save data-icon="inline-start" aria-hidden="true" />
                    {updateBase.isPending ? '应用中…' : '应用为本库默认配置'}
                  </Button>
                </div>
              )}
            </aside>
          )}
        </div>
      )}
    </div>
  );
}
