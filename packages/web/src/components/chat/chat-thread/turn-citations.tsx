import { Bookmark, BookOpen, Clock, ExternalLink, FileText, Table2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import type { ChatItem } from '../../../lib/chat-state.js';
import { cn } from '../../../lib/cn.js';
import { formatTimestamp } from '../../../lib/format.js';
import { InspectorSheet } from '../../inspector-sheet.js';
import {
  citationFromHit,
  type KnowledgeCitation,
  KnowledgeHitDialog,
  knowledgeHitsFromTool,
  ScoreBreakdown,
} from '../../knowledge/knowledge-citations.js';
import { contentKindLabel, Disclosure } from '../../knowledge/knowledge-common.js';
import { StatusBadge } from '../../status-badge.js';
import { Button } from '../../ui/button.js';

export function extractTurnCitations(items: readonly ChatItem[]): KnowledgeCitation[] {
  const seen = new Map<string, KnowledgeCitation>();
  for (const item of items) {
    if (item.kind !== 'tool' || item.result === undefined) continue;
    const hits = knowledgeHitsFromTool(item.name, item.result);
    if (!hits?.length) continue;
    for (const hit of hits) {
      const citation = citationFromHit(hit);
      if (!seen.has(citation.key)) seen.set(citation.key, citation);
    }
  }
  return [...seen.values()];
}

function safeSourceUrl(url: string | null): string | null {
  if (!url || !URL.canParse(url)) return null;
  const parsed = new URL(url);
  return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : null;
}

type HighlightSegment = { offset: number; text: string; hit: boolean };

function findRanges(haystack: string, needles: readonly string[]): Array<[number, number]> {
  const lowerHaystack = haystack.toLowerCase();
  const raw: Array<[number, number]> = [];
  for (const needle of needles) {
    const clean = needle.trim().toLowerCase();
    if (clean.length < 4) continue;
    let pos = lowerHaystack.indexOf(clean);
    while (pos !== -1) {
      raw.push([pos, pos + clean.length]);
      pos = lowerHaystack.indexOf(clean, pos + clean.length);
    }
  }
  if (raw.length === 0) return [];
  raw.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of raw) {
    const prev = merged.at(-1);
    if (!prev || start > prev[1]) merged.push([start, end]);
    else if (end > prev[1]) prev[1] = end;
  }
  return merged;
}

function buildHighlightedSegments(context: string, quote: string): { segments: HighlightSegment[]; matched: boolean } {
  const trimmed = quote.trim();
  if (!trimmed || !context) return { segments: [{ offset: 0, text: context, hit: false }], matched: false };

  let ranges = findRanges(context, [trimmed]);
  if (ranges.length === 0) {
    const clauses = trimmed
      .split(/(?:\.{3,}|…|\n+|[。！？!?；;])/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 6);
    if (clauses.length > 0) ranges = findRanges(context, clauses);
  }
  if (ranges.length === 0) return { segments: [{ offset: 0, text: context, hit: false }], matched: false };

  const segments: HighlightSegment[] = [];
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start > cursor) segments.push({ offset: cursor, text: context.slice(cursor, start), hit: false });
    segments.push({ offset: start, text: context.slice(start, end), hit: true });
    cursor = end;
  }
  if (cursor < context.length) segments.push({ offset: cursor, text: context.slice(cursor), hit: false });
  return { segments, matched: true };
}

function HighlightedText({ segments }: { segments: readonly HighlightSegment[] }) {
  return (
    <>
      {segments.map((seg) =>
        seg.hit ? (
          <mark key={seg.offset} className="rounded-xs bg-warning-soft px-0.5 font-medium text-fg">
            {seg.text}
          </mark>
        ) : (
          <span key={seg.offset}>{seg.text}</span>
        ),
      )}
    </>
  );
}

function resolveLocators(c: KnowledgeCitation) {
  const loc = c.locator;
  const pageFrom = loc?.pageFrom ?? c.image?.page ?? c.pageFrom ?? null;
  const pageTo = loc?.pageTo ?? (c.image?.page != null ? c.image.page : c.pageTo) ?? null;
  const pageLabel =
    pageFrom !== null ? `第 ${pageTo !== null && pageTo !== pageFrom ? `${pageFrom}–${pageTo}` : pageFrom} 页` : null;

  let audioRangeLabel: string | null = null;
  if (loc?.timeFromMs !== undefined && loc?.timeToMs !== undefined) {
    const withHours = loc.timeFromMs >= 3_600_000 || loc.timeToMs >= 3_600_000;
    audioRangeLabel = `${formatTimestamp(loc.timeFromMs, withHours)} - ${formatTimestamp(loc.timeToMs, withHours)}`;
  }

  const sectionLabel = loc?.headingPath?.length ? loc.headingPath.join(' › ') : c.heading || null;
  const lineLabel =
    loc?.lineFrom !== undefined
      ? `第 ${loc.lineTo && loc.lineTo !== loc.lineFrom ? `${loc.lineFrom}–${loc.lineTo}` : loc.lineFrom} 行`
      : null;
  const sheetLabel = loc?.sheet ? `工作表 ${loc.sheet}${loc.cellRange ? ` · ${loc.cellRange}` : ''}` : null;

  return { pageFrom, pageLabel, audioRangeLabel, sectionLabel, lineLabel, sheetLabel };
}

function ReferencesDrawer(p: {
  citations: readonly KnowledgeCitation[];
  activeKey: string | null;
  onSelectKey: (key: string) => void;
  onClose: () => void;
}) {
  const [inspectHit, setInspectHit] = useState<KnowledgeCitation | null>(null);
  const [expandedKeys, setExpandedKeys] = useState<Record<string, boolean>>({});
  const itemRefs = useRef<Map<string, HTMLLIElement>>(new Map());

  useEffect(() => {
    if (!p.activeKey) return;
    const node = itemRefs.current.get(p.activeKey);
    node?.scrollIntoView({ block: 'nearest' });
  }, [p.activeKey]);

  const jumpToCitation = (c: KnowledgeCitation) => {
    p.onSelectKey(c.key);
    setInspectHit(c);
  };

  return (
    <>
      <InspectorSheet
        open={p.activeKey !== null}
        onOpenChange={(open) => !open && p.onClose()}
        title={`参考来源（${p.citations.length}）`}
        description="命中片段已在上下文中高亮标记，支持按页码或时间定位查看原文。"
        size="md"
      >
        <ol className="flex min-w-0 flex-col gap-3">
          {p.citations.map((c, idx) => {
            const active = c.key === p.activeKey;
            const loc = resolveLocators(c);
            const extUrl = safeSourceUrl(c.sourceUrl);
            const contextHighlight = c.parentContent ? buildHighlightedSegments(c.parentContent, c.quote) : null;
            const jumpLabel = loc.pageLabel
              ? `跳转${loc.pageLabel}`
              : loc.audioRangeLabel
                ? '定位音频片段'
                : '查看原文';

            return (
              <li
                key={c.key}
                ref={(el) => {
                  if (el) itemRefs.current.set(c.key, el);
                  else itemRefs.current.delete(c.key);
                }}
                className={cn(
                  'flex min-w-0 flex-col gap-2.5 rounded-card border bg-surface p-3.5 transition-colors',
                  active ? 'border-line-strong ring-1 ring-line-strong' : 'border-line',
                )}
              >
                <div className="flex min-w-0 items-start justify-between gap-2">
                  <div className="flex min-w-0 items-start gap-2">
                    <span className="mt-0.5 inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-tag bg-chip px-1.5 font-mono text-2xs font-medium text-fg">
                      {idx + 1}
                    </span>
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-fg [overflow-wrap:anywhere]">{c.title}</p>
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                        <StatusBadge>{contentKindLabel[c.target.kind]}</StatusBadge>
                        {loc.pageLabel && (
                          <button
                            type="button"
                            onClick={() => jumpToCitation(c)}
                            title={`打开原文并跳转到${loc.pageLabel}`}
                            className="inline-flex h-5 items-center gap-1 rounded-tag border border-line bg-sunken px-1.5 text-2xs font-medium text-fg transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                          >
                            <FileText className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                            <span>{loc.pageLabel}</span>
                          </button>
                        )}
                        {loc.audioRangeLabel && (
                          <button
                            type="button"
                            onClick={() => jumpToCitation(c)}
                            title={`定位到音频区间 ${loc.audioRangeLabel}`}
                            className="inline-flex h-5 items-center gap-1 rounded-tag border border-line bg-sunken px-1.5 font-mono text-2xs font-medium text-fg tabular-nums transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                          >
                            <Clock className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                            <span>{loc.audioRangeLabel}</span>
                          </button>
                        )}
                        {loc.sectionLabel && (
                          <StatusBadge className="max-w-full">
                            <Bookmark className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                            <span className="truncate">{loc.sectionLabel}</span>
                          </StatusBadge>
                        )}
                        {loc.lineLabel && <StatusBadge>{loc.lineLabel}</StatusBadge>}
                        {loc.sheetLabel && (
                          <StatusBadge>
                            <Table2 className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                            <span className="truncate">{loc.sheetLabel}</span>
                          </StatusBadge>
                        )}
                      </div>
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    className="shrink-0"
                    onClick={() => jumpToCitation(c)}
                  >
                    <FileText data-icon="inline-start" aria-hidden="true" /> {jumpLabel}
                  </Button>
                </div>

                {c.quote && (!contextHighlight || !contextHighlight.matched) && (
                  <blockquote className="rounded-item bg-sunken px-3 py-2 text-xs leading-relaxed text-fg [overflow-wrap:anywhere]">
                    <mark className="rounded-xs bg-warning-soft px-0.5 font-medium text-fg">{c.quote}</mark>
                  </blockquote>
                )}

                {c.parentContent && contextHighlight && (
                  <Disclosure
                    label={contextHighlight.matched ? '完整上下文（已高亮命中片段）' : '展开父块上下文'}
                    open={expandedKeys[c.key] ?? (active && contextHighlight.matched)}
                    onOpenChange={(next) => setExpandedKeys((prev) => ({ ...prev, [c.key]: next }))}
                    className="rounded-item border border-line bg-sunken px-2.5 py-1.5"
                  >
                    <p className="mt-1.5 max-h-56 overflow-y-auto whitespace-pre-wrap text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                      <HighlightedText segments={contextHighlight.segments} />
                    </p>
                  </Disclosure>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                  <ScoreBreakdown scores={c.scores} scoreKind={c.scoreKind} score={c.score} />
                  {extUrl && (
                    <a
                      href={extUrl}
                      target="_blank"
                      rel="noreferrer noopener"
                      onClick={(e) => e.stopPropagation()}
                      className="inline-flex items-center gap-1 text-2xs text-link underline underline-offset-2"
                    >
                      外部来源 <ExternalLink className="size-3" aria-hidden="true" />
                    </a>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      </InspectorSheet>

      {inspectHit && <KnowledgeHitDialog citation={inspectHit} onClose={() => setInspectHit(null)} />}
    </>
  );
}

export function TurnCitationStrip({ citations }: { citations: readonly KnowledgeCitation[] }) {
  const [activeKey, setActiveKey] = useState<string | null>(null);
  if (citations.length === 0) return null;

  return (
    <div className="mt-2 flex min-w-0 flex-col gap-1.5">
      <div className="flex items-center gap-1.5 text-2xs text-muted-foreground">
        <BookOpen className="size-3 shrink-0" aria-hidden="true" />
        <span>参考来源（{citations.length}）</span>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {citations.map((c, idx) => {
          const loc = resolveLocators(c);
          const locHint = loc.pageLabel ?? loc.audioRangeLabel ?? loc.sectionLabel;
          return (
            <button
              key={c.key}
              type="button"
              title={`${c.title}${locHint ? ` · ${locHint}` : ''}`}
              onClick={() => setActiveKey(c.key)}
              className="inline-flex h-6 max-w-64 items-center gap-1 rounded-pill border border-line bg-chip px-2.5 text-xs text-fg transition-colors duration-150 ease-out-soft hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              <span className="shrink-0 font-mono text-2xs text-muted-foreground">[{idx + 1}]</span>
              <span className="truncate">{c.title}</span>
              {loc.pageLabel && <span className="shrink-0 text-2xs text-muted-foreground">· {loc.pageLabel}</span>}
              {!loc.pageLabel && loc.audioRangeLabel && (
                <span className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums">
                  · {loc.audioRangeLabel}
                </span>
              )}
            </button>
          );
        })}
      </div>
      {activeKey !== null && (
        <ReferencesDrawer
          citations={citations}
          activeKey={activeKey}
          onSelectKey={setActiveKey}
          onClose={() => setActiveKey(null)}
        />
      )}
    </div>
  );
}
