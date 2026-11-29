import { ChevronRight, Filter, Search } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import type {
  KnowledgeContentKind,
  KnowledgeSearchHit,
  KnowledgeSearchResponse,
} from '../../lib/api.js';
import { useKnowledgeFolders, useKnowledgeSearch, useKnowledgeTags } from '../../lib/queries.js';
import { FormField, NumberField } from '../form-fields.js';
import { ListStateBoundary } from '../list-scaffold.js';
import { PageNote } from '../page.js';
import { SearchInput } from '../search-input.js';
import { EmptyState } from '../states.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible.js';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover.js';
import { Switch } from '../ui/switch.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';
import {
  citationFromHit,
  citationPageLabel,
  type KnowledgeCitation,
  KnowledgeHitDialog,
  ScoreBreakdown,
} from './knowledge-citations.js';
import { contentKindLabel, locatorLabel, scoreKindLabel } from './knowledge-shared.js';

export interface RetrievalOptionValues {
  rerank?: boolean | undefined;
  minVectorScore?: number | undefined;
  onlyRecommended?: boolean | undefined;
  faqPriority?: boolean | undefined;
  faqDirectAnswerThreshold?: number | undefined;
}

interface KnowledgeSearchState extends RetrievalOptionValues {
  q?: string | undefined;
  folders?: string[] | undefined;
  tags?: string[] | undefined;
  kinds?: KnowledgeContentKind[] | undefined;
  diagnostics?: boolean | undefined;
}

export function RetrievalOptionControls({
  idPrefix,
  value,
  onChange,
}: {
  idPrefix: string;
  value: RetrievalOptionValues;
  onChange: (patch: RetrievalOptionValues) => void;
}) {
  const sw = (
    checked: boolean,
    ariaLabel: string,
    label: string,
    onChecked: (c: boolean) => void,
  ) => (
    <span className="flex items-center gap-2 text-sm text-muted-foreground">
      <Switch checked={checked} onCheckedChange={onChecked} aria-label={ariaLabel} />
      {label}
    </span>
  );
  const num = (id: string, label: string, val: number, onNum: (n: number | null) => void) => (
    <FormField label={label} htmlFor={id} className="w-32 gap-1">
      <NumberField id={id} min={-1} max={1} step={0.05} value={val} onValueChange={onNum} />
    </FormField>
  );

  return (
    <>
      {sw(value.rerank ?? true, '启用重排', '重排', (c) =>
        onChange({ rerank: c ? undefined : false }),
      )}
      {num(`${idPrefix}-min-vector`, '向量门槛', value.minVectorScore ?? 0.3, (n) =>
        onChange({ minVectorScore: n === null ? undefined : n }),
      )}
      {sw(value.onlyRecommended ?? false, '只返回推荐 FAQ', '只推荐 FAQ', (c) =>
        onChange({ onlyRecommended: c ? true : undefined }),
      )}
      {sw(value.faqPriority ?? false, 'FAQ 优先', 'FAQ 优先', (c) =>
        onChange({ faqPriority: c ? true : undefined }),
      )}
      {num(
        `${idPrefix}-direct-threshold`,
        '直接答案门槛',
        value.faqDirectAnswerThreshold ?? 0.9,
        (n) => onChange({ faqDirectAnswerThreshold: n === null ? undefined : n }),
      )}
    </>
  );
}

const ALL_KINDS: KnowledgeContentKind[] = ['document', 'faq', 'wiki'];

function FilterPopover<T extends string>({
  triggerLabel,
  ariaLabel,
  icon = false,
  badgeCount = 0,
  width = 'w-64',
  options,
  isChecked,
  onToggle,
  onClear,
}: {
  triggerLabel: string;
  ariaLabel: string;
  icon?: boolean;
  badgeCount?: number;
  width?: string;
  options: Array<{ value: T; label: string }>;
  isChecked: (val: T) => boolean;
  onToggle: (val: T, checked: boolean) => void;
  onClear?: () => void;
}) {
  const idPrefix = useId();
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button variant="outline" size="sm" aria-label={ariaLabel}>
            {icon ? <Filter data-icon="inline-start" aria-hidden="true" /> : null}
            {triggerLabel}
            {badgeCount > 0 ? (
              <span className="ml-1 rounded-full bg-selected px-1.5 text-xs">{badgeCount}</span>
            ) : null}
          </Button>
        }
      />
      <PopoverContent align="start" className={width}>
        {options.length === 0 ? (
          <p className="text-xs text-muted-foreground">没有可选项</p>
        ) : (
          options.map((opt) => {
            const id = `${idPrefix}-${opt.value}`;
            const checked = isChecked(opt.value);
            return (
              <label
                key={opt.value}
                htmlFor={id}
                className="flex cursor-pointer items-center gap-2 rounded-item px-1 py-1 text-sm text-fg transition-colors duration-150 ease-out-soft hover:bg-hover"
              >
                <Checkbox
                  id={id}
                  aria-label={opt.label}
                  checked={checked}
                  onCheckedChange={() => onToggle(opt.value, checked)}
                />
                <span className="truncate">{opt.label}</span>
              </label>
            );
          })
        )}
        {onClear && badgeCount > 0 ? (
          <Button variant="link" size="xs" className="self-start" onClick={onClear}>
            清除
          </Button>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

function DedupedOrderedList({ items, className }: { items: string[]; className: string }) {
  const seen = new Map<string, number>();
  return (
    <ol className={className}>
      {items.map((text) => {
        const n = seen.get(text) ?? 0;
        seen.set(text, n + 1);
        return <li key={`${text}:${n}`}>{text}</li>;
      })}
    </ol>
  );
}

const RERANK_LABEL = {
  applied: '已应用',
  unavailable: '不可用',
  off: '关闭',
  disabled: '关闭',
} as const;
const METRIC_HEADS = ['关键词', '向量', 'RRF', '重排'] as const;

function HitRow({
  hit,
  index,
  onOpen,
}: {
  hit: KnowledgeSearchHit;
  index: number;
  onOpen: () => void;
}) {
  const locator = locatorLabel(hit.locator) ?? citationPageLabel(citationFromHit(hit));
  const location = [locator, hit.heading].filter(Boolean).join(' · ');
  const quoteExcerpt = hit.quote.length > 40 ? `${hit.quote.slice(0, 40)}…` : hit.quote;
  return (
    <li className="flex flex-col gap-1 border-b py-3 last:border-b-0">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="rounded-tag border border-line px-1.5 text-xs text-muted-foreground">
          {contentKindLabel[hit.target?.kind ?? 'document']}
        </span>
        <span className="min-w-0 truncate text-sm font-medium text-fg" title={hit.title}>
          {hit.title}
        </span>
        {hit.heading ? (
          <span className="truncate text-xs text-muted-foreground">{hit.heading}</span>
        ) : null}
        <span className="ml-auto shrink-0 text-xs text-muted-foreground">
          {locator === null ? null : `${locator} · `}
          {scoreKindLabel(hit.scoreKind)} {hit.score.toFixed(4)}
        </span>
      </div>
      <p className="line-clamp-3 text-sm text-muted-foreground">{hit.quote}</p>
      {hit.faq ? (
        <div className="flex flex-col gap-1 text-sm">
          <span className="text-sm text-muted-foreground">
            {hit.faq.questionKind === 'similar' ? '相似问' : '标准问'}：{hit.faq.matchedQuestion}
          </span>
          <span className="text-xs text-muted-foreground">
            {hit.faq.answerStrategy === 'random'
              ? '随机答案 · 本次 1 条'
              : `全部答案 · ${hit.faq.answers.length} 条`}
            {hit.faq.isRecommended ? ' · 推荐' : ''}
          </span>
          <DedupedOrderedList
            items={hit.faq.answers}
            className="flex list-decimal flex-col gap-1 pl-5 text-fg"
          />
        </div>
      ) : null}
      {hit.parentContent ? (
        <Collapsible className="text-sm text-muted-foreground">
          <CollapsibleTrigger className="group flex w-full cursor-pointer items-center gap-1 text-left">
            <ChevronRight
              className="size-3.5 shrink-0 transition-transform group-aria-expanded:rotate-90"
              aria-hidden="true"
            />
            父块上下文
          </CollapsibleTrigger>
          <CollapsibleContent keepMounted hiddenUntilFound>
            <p className="mt-1">{hit.parentContent}</p>
          </CollapsibleContent>
        </Collapsible>
      ) : null}
      <ScoreBreakdown scores={hit.scores} scoreKind={hit.scoreKind} score={hit.score} />
      <div className="flex flex-wrap items-center gap-3">
        <Button
          variant="link"
          size="xs"
          aria-label={`查看原文：${hit.title}${location ? `（${location}）` : ''}${quoteExcerpt ? `：${quoteExcerpt}` : ''}，命中 ${index + 1}`}
          onClick={onOpen}
        >
          查看原文
        </Button>
        {hit.sourceUrl ? (
          <a
            href={hit.sourceUrl}
            target="_blank"
            rel="noreferrer"
            className="w-fit text-xs text-muted-foreground underline underline-offset-2"
          >
            查看来源
          </a>
        ) : null}
      </div>
    </li>
  );
}

export function KnowledgeSearchResults({
  result,
  emptyTitle,
}: {
  result: KnowledgeSearchResponse;
  emptyTitle: string;
}) {
  const [cited, setCited] = useState<KnowledgeCitation | null>(null);
  const warnings = result.warnings ?? [];
  const d = result.diagnostics;
  const rerankLabel =
    d && d.rerank in RERANK_LABEL ? RERANK_LABEL[d.rerank as keyof typeof RERANK_LABEL] : '关闭';

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {result.degraded ? (
        <PageNote
          title="向量检索不可用"
          description="当前结果只来自关键词匹配；请检查 embedding 模型配置。"
        />
      ) : null}
      {warnings.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {warnings.map((w) => (
            <li key={w.code} className="text-sm text-warning">
              {w.message}
            </li>
          ))}
        </ul>
      ) : null}
      {result.directAnswer ? (
        <div className="flex flex-col gap-1 rounded-item border border-line px-3 py-2">
          <span className="text-xs font-medium text-fg">
            直接答案
            <span className="ml-2 font-normal text-2xs text-muted-foreground">
              cosine {result.directAnswer.vectorScore.toFixed(3)}
            </span>
          </span>
          <DedupedOrderedList
            items={result.directAnswer.answers}
            className="flex list-decimal flex-col gap-1 pl-5 text-sm leading-relaxed text-fg"
          />
        </div>
      ) : null}
      {result.hits.length === 0 ? (
        <EmptyState
          variant="filter"
          scale="section"
          title={emptyTitle}
          description="尝试减少关键词、调整筛选条件或检查文档是否已完成解析。"
        />
      ) : (
        <ul className="flex flex-col">
          {result.hits.map((hit, i) => (
            <HitRow
              key={hit.chunkId}
              hit={hit}
              index={i}
              onOpen={() => setCited(citationFromHit(hit))}
            />
          ))}
        </ul>
      )}
      {d ? (
        <Collapsible className="rounded-item border border-line px-3 py-2">
          <CollapsibleTrigger className="group flex w-full cursor-pointer items-center gap-1 text-left text-xs text-muted-foreground">
            <ChevronRight
              className="size-3.5 shrink-0 transition-transform group-aria-expanded:rotate-90"
              aria-hidden="true"
            />
            诊断 · {d.elapsedMs} ms · 返回 {d.returned} / 融合 {d.fused}
          </CollapsibleTrigger>
          <CollapsibleContent keepMounted hiddenUntilFound>
            <div className="mt-2 flex flex-col gap-2">
              <dl className="flex flex-wrap gap-x-4 gap-y-1 text-2xs text-muted-foreground">
                {[
                  ['关键词路径', d.paths.keyword, true],
                  ['向量路径', d.paths.vector, true],
                  ['图片向量路径', d.paths.imageVector, true],
                  ['重排', rerankLabel, false],
                ].map(([label, value, mono]) => (
                  <div key={String(label)} className="flex gap-1">
                    <dt>{label}</dt>
                    <dd className={mono ? 'font-mono' : undefined}>{value}</dd>
                  </div>
                ))}
              </dl>
              {d.candidates.length === 0 ? null : (
                <div className="max-h-64 overflow-y-auto">
                  <Table aria-label="检索诊断候选" size="xs">
                    <TableHeader>
                      <TableRow>
                        <TableHead
                          scope="col"
                          className="h-auto px-0 py-1 pr-2 text-2xs font-normal"
                        >
                          候选
                        </TableHead>
                        {METRIC_HEADS.map((label, idx) => (
                          <TableHead
                            key={label}
                            scope="col"
                            className={`h-auto px-0 py-1 ${idx < 3 ? 'pr-2 ' : ''}text-right text-2xs font-normal`}
                          >
                            {label}
                          </TableHead>
                        ))}
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {d.candidates.map((c) => (
                        <TableRow key={c.chunkId} hover="none">
                          <TableCell className="max-w-0 truncate px-0 py-1 pr-2 font-mono">
                            {c.chunkId}
                          </TableCell>
                          {[
                            c.scores.keyword?.toFixed(3) ?? '—',
                            c.scores.vector?.toFixed(3) ?? '—',
                            c.scores.rrf.toFixed(4),
                            c.scores.rerank?.toFixed(3) ?? '—',
                          ].map((val, idx) => (
                            <TableCell
                              key={METRIC_HEADS[idx]}
                              className={`px-0 py-1 ${idx < 3 ? 'pr-2 ' : ''}text-right font-mono tabular-nums`}
                            >
                              {val}
                            </TableCell>
                          ))}
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </div>
          </CollapsibleContent>
        </Collapsible>
      ) : null}
      {cited === null ? null : (
        <KnowledgeHitDialog citation={cited} onClose={() => setCited(null)} />
      )}
    </div>
  );
}

export function SearchTab({
  baseId,
  canExecute,
  state,
  onChange,
}: {
  baseId: string;
  canExecute: boolean;
  state: KnowledgeSearchState;
  onChange: (patch: Partial<KnowledgeSearchState>, replace?: boolean) => void;
}) {
  const [draft, setDraft] = useState(state.q ?? '');
  useEffect(() => setDraft(state.q ?? ''), [state.q]);
  const folders = useKnowledgeFolders(baseId);
  const tags = useKnowledgeTags(baseId);
  const terms = state.q ?? '';
  const searchParams = Object.fromEntries(
    Object.entries({
      folders: state.folders,
      tags: state.tags,
      kinds: state.kinds,
      rerank: state.rerank,
      minVectorScore: state.minVectorScore,
      onlyRecommended: state.onlyRecommended,
      faqPriority: state.faqPriority,
      faqDirectAnswerThreshold: state.faqDirectAnswerThreshold,
      diagnostics: state.diagnostics,
    }).filter(([, v]) => v !== undefined),
  );
  const result = useKnowledgeSearch(baseId, { q: terms, ...searchParams });

  if (!canExecute) {
    return (
      <EmptyState
        variant="permission"
        scale="section"
        title="没有检索与处理权限"
        description="当前账号仅可查看内容，检索需要 knowledge.execute 权限。"
      />
    );
  }

  const toggleArr = (list: string[] | undefined, val: string, checked: boolean) => {
    const cur = list ?? [];
    const next = checked ? cur.filter((v) => v !== val) : [...cur, val];
    return next.length === 0 ? undefined : next;
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <form
        className="flex min-w-0 flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          const next = draft.trim();
          if (next === terms) {
            if (next !== '') void result.refetch();
            return;
          }
          onChange({ q: next === '' ? undefined : next }, true);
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
        <Button type="submit" disabled={draft.trim() === ''}>
          <Search data-icon="inline-start" aria-hidden="true" /> 检索
        </Button>
      </form>

      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <FilterPopover
          triggerLabel="目录"
          ariaLabel="目录"
          icon
          badgeCount={(state.folders ?? []).length}
          options={(folders.data ?? []).map((f) => ({ value: f.id, label: f.name }))}
          isChecked={(v) => (state.folders ?? []).includes(v)}
          onToggle={(v, checked) => onChange({ folders: toggleArr(state.folders, v, checked) })}
          onClear={() => onChange({ folders: undefined })}
        />
        <FilterPopover
          triggerLabel="标签"
          ariaLabel="标签"
          icon
          badgeCount={(state.tags ?? []).length}
          options={(tags.data ?? []).map((t) => ({ value: t.name, label: t.name }))}
          isChecked={(v) => (state.tags ?? []).includes(v)}
          onToggle={(v, checked) => onChange({ tags: toggleArr(state.tags, v, checked) })}
          onClear={() => onChange({ tags: undefined })}
        />
        <FilterPopover
          triggerLabel={
            state.kinds === undefined
              ? '全部类型'
              : state.kinds.map((k) => contentKindLabel[k]).join(' / ')
          }
          ariaLabel="按类型筛选"
          width="w-48"
          options={ALL_KINDS.map((k) => ({ value: k, label: contentKindLabel[k] }))}
          isChecked={(k) => state.kinds === undefined || state.kinds.includes(k)}
          onToggle={(k, active) => {
            const cur = state.kinds ?? ALL_KINDS;
            if (active && cur.length === 1) return;
            const next = cur.includes(k) ? cur.filter((i) => i !== k) : [...cur, k];
            onChange({ kinds: next.length === ALL_KINDS.length ? undefined : next });
          }}
        />
        <RetrievalOptionControls
          idPrefix="knowledge-search"
          value={state}
          onChange={(patch) => onChange(patch)}
        />
        <span className="flex items-center gap-2 text-xs text-muted-foreground">
          <Checkbox
            checked={state.diagnostics === true}
            onCheckedChange={(c) => onChange({ diagnostics: c ? true : undefined })}
            aria-label="显示诊断"
          />
          诊断
        </span>
      </div>

      {terms === '' ? (
        <EmptyState
          variant="idle"
          scale="section"
          icon={<Search aria-hidden="true" />}
          title="输入问题测试知识库召回"
          description="将按当前分块与向量配置返回匹配片段与得分。"
        />
      ) : (
        <ListStateBoundary
          isLoading={result.isPending}
          error={result.error}
          onRetry={() => void result.refetch()}
          loadingRows={3}
          isEmpty={false}
        >
          {result.data ? (
            <KnowledgeSearchResults result={result.data} emptyTitle="没有匹配的分块" />
          ) : null}
        </ListStateBoundary>
      )}
    </div>
  );
}
