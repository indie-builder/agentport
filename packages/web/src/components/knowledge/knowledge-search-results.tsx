import { ChevronRight } from 'lucide-react';
import { useState } from 'react';
import type {
  KnowledgeContentKind,
  KnowledgeSearchHit,
  KnowledgeSearchResponse,
} from '../../lib/api.js';
import { PageNote } from '../page.js';
import { EmptyState } from '../states.js';
import { Button } from '../ui/button.js';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';
import {
  citationFromHit,
  citationPageLabel,
  type KnowledgeCitation,
  KnowledgeHitDialog,
  ScoreBreakdown,
} from './knowledge-hit-dialog.js';
import { contentKindLabel, locatorLabel, scoreKindLabel } from './knowledge-shared.js';

function hitKind(hit: KnowledgeSearchHit): KnowledgeContentKind {
  return hit.target?.kind ?? 'document';
}

function hitLocator(hit: KnowledgeSearchHit): string | null {
  return locatorLabel(hit.locator) ?? citationPageLabel(citationFromHit(hit));
}

function HitRow({
  hit,
  index,
  onOpen,
}: {
  hit: KnowledgeSearchHit;
  index: number;
  onOpen: () => void;
}) {
  const locator = hitLocator(hit);
  const location = [locator, hit.heading].filter(Boolean).join(' · ');
  const quoteExcerpt = hit.quote.length > 40 ? `${hit.quote.slice(0, 40)}…` : hit.quote;
  return (
    <li className="flex flex-col gap-1 border-b py-3 last:border-b-0">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="rounded-tag border border-line px-1.5 text-xs text-muted-foreground">
          {contentKindLabel[hitKind(hit)]}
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
          <ol className="flex list-decimal flex-col gap-1 pl-5 text-fg">
            {(() => {
              const seen = new Map<string, number>();
              return hit.faq.answers.map((answer) => {
                const count = seen.get(answer) ?? 0;
                seen.set(answer, count + 1);
                return <li key={`${answer}:${count}`}>{answer}</li>;
              });
            })()}
          </ol>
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

const RERANK_LABEL = {
  applied: '已应用',
  unavailable: '不可用',
  off: '关闭',
  disabled: '关闭',
} as const;

function Diagnostics({ result }: { result: KnowledgeSearchResponse }) {
  const diagnostics = result.diagnostics;
  if (!diagnostics) return null;
  const rerankLabel =
    diagnostics.rerank in RERANK_LABEL
      ? RERANK_LABEL[diagnostics.rerank as keyof typeof RERANK_LABEL]
      : '关闭';
  const metricHeads = ['关键词', '向量', 'RRF', '重排'];
  return (
    <Collapsible className="rounded-item border border-line px-3 py-2">
      <CollapsibleTrigger className="group flex w-full cursor-pointer items-center gap-1 text-left text-xs text-muted-foreground">
        <ChevronRight
          className="size-3.5 shrink-0 transition-transform group-aria-expanded:rotate-90"
          aria-hidden="true"
        />
        诊断 · {diagnostics.elapsedMs} ms · 返回 {diagnostics.returned} / 融合 {diagnostics.fused}
      </CollapsibleTrigger>
      <CollapsibleContent keepMounted hiddenUntilFound>
        <div className="mt-2 flex flex-col gap-2">
          <dl className="flex flex-wrap gap-x-4 gap-y-1 text-2xs text-muted-foreground">
            {[
              ['关键词路径', diagnostics.paths.keyword, true],
              ['向量路径', diagnostics.paths.vector, true],
              ['图片向量路径', diagnostics.paths.imageVector, true],
              ['重排', rerankLabel, false],
            ].map(([label, value, mono]) => (
              <div key={String(label)} className="flex gap-1">
                <dt>{label}</dt>
                <dd className={mono ? 'font-mono' : undefined}>{value}</dd>
              </div>
            ))}
          </dl>
          {diagnostics.candidates.length === 0 ? null : (
            <div className="max-h-64 overflow-y-auto">
              <Table aria-label="检索诊断候选" size="xs">
                <TableHeader>
                  <TableRow>
                    <TableHead scope="col" className="h-auto px-0 py-1 pr-2 text-2xs font-normal">
                      候选
                    </TableHead>
                    {metricHeads.map((label, idx) => (
                      <TableHead
                        key={label}
                        scope="col"
                        className={`h-auto px-0 py-1 ${idx < metricHeads.length - 1 ? 'pr-2 ' : ''}text-right text-2xs font-normal`}
                      >
                        {label}
                      </TableHead>
                    ))}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {diagnostics.candidates.map((candidate) => (
                    <TableRow key={candidate.chunkId} hover="none">
                      <TableCell className="max-w-0 truncate px-0 py-1 pr-2 font-mono">
                        {candidate.chunkId}
                      </TableCell>
                      <TableCell className="px-0 py-1 pr-2 text-right font-mono tabular-nums">
                        {candidate.scores.keyword?.toFixed(3) ?? '—'}
                      </TableCell>
                      <TableCell className="px-0 py-1 pr-2 text-right font-mono tabular-nums">
                        {candidate.scores.vector?.toFixed(3) ?? '—'}
                      </TableCell>
                      <TableCell className="px-0 py-1 pr-2 text-right font-mono tabular-nums">
                        {candidate.scores.rrf.toFixed(4)}
                      </TableCell>
                      <TableCell className="px-0 py-1 text-right font-mono tabular-nums">
                        {candidate.scores.rerank?.toFixed(3) ?? '—'}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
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
          {warnings.map((warning) => (
            <li key={warning.code} className="text-sm text-warning">
              {warning.message}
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
          <ol className="flex list-decimal flex-col gap-1 pl-5 text-sm leading-relaxed text-fg">
            {(() => {
              const seen = new Map<string, number>();
              return result.directAnswer.answers.map((answer) => {
                const count = seen.get(answer) ?? 0;
                seen.set(answer, count + 1);
                return <li key={`${answer}:${count}`}>{answer}</li>;
              });
            })()}
          </ol>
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
          {result.hits.map((hit, index) => (
            <HitRow
              key={hit.chunkId}
              hit={hit}
              index={index}
              onOpen={() => setCited(citationFromHit(hit))}
            />
          ))}
        </ul>
      )}
      <Diagnostics result={result} />
      {cited === null ? null : (
        <KnowledgeHitDialog citation={cited} onClose={() => setCited(null)} />
      )}
    </div>
  );
}
