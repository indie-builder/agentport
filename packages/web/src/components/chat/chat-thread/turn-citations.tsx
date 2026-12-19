import { BookOpen, ExternalLink, FileText } from 'lucide-react';
import { useState } from 'react';

import type { ChatItem } from '../../../lib/chat-state.js';
import { cn } from '../../../lib/cn.js';
import { InspectorSheet } from '../../inspector-sheet.js';
import {
  citationFromHit,
  citationPageLabel,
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

function ReferencesDrawer(p: {
  citations: readonly KnowledgeCitation[];
  activeKey: string | null;
  onSelectKey: (key: string) => void;
  onClose: () => void;
}) {
  const [inspectHit, setInspectHit] = useState<KnowledgeCitation | null>(null);

  return (
    <>
      <InspectorSheet
        open={p.activeKey !== null}
        onOpenChange={(open) => !open && p.onClose()}
        title={`参考来源（${p.citations.length}）`}
        description="本轮回答检索命中的知识片段与定位信息。"
        size="md"
      >
        <ol className="flex min-w-0 flex-col gap-3">
          {p.citations.map((c, idx) => {
            const active = c.key === p.activeKey;
            const page = citationPageLabel(c);
            const extUrl = safeSourceUrl(c.sourceUrl);
            return (
              <li
                key={c.key}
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
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
                        <StatusBadge>{contentKindLabel[c.target.kind]}</StatusBadge>
                        {c.heading && <span className="truncate">{c.heading}</span>}
                        {page && <span>{page}</span>}
                      </div>
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    className="shrink-0"
                    onClick={() => {
                      p.onSelectKey(c.key);
                      setInspectHit(c);
                    }}
                  >
                    <FileText data-icon="inline-start" aria-hidden="true" /> 查看原文
                  </Button>
                </div>

                {c.quote && (
                  <blockquote className="rounded-item bg-sunken px-3 py-2 text-xs leading-relaxed text-fg [overflow-wrap:anywhere]">
                    <mark className="rounded-xs bg-warning-soft px-0.5 text-fg">{c.quote}</mark>
                  </blockquote>
                )}

                {c.parentContent && (
                  <Disclosure label="展开父块上下文" className="rounded-item border border-line px-2.5 py-1.5">
                    <p className="mt-1.5 whitespace-pre-wrap text-xs text-muted-foreground">{c.parentContent}</p>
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
        {citations.map((c, idx) => (
          <button
            key={c.key}
            type="button"
            title={`${c.title}${c.heading ? ` · ${c.heading}` : ''}`}
            onClick={() => setActiveKey(c.key)}
            className="inline-flex h-6 max-w-60 items-center gap-1 rounded-pill border border-line bg-chip px-2.5 text-xs text-fg transition-colors duration-150 ease-out-soft hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <span className="shrink-0 font-mono text-2xs text-muted-foreground">[{idx + 1}]</span>
            <span className="truncate">{c.title}</span>
          </button>
        ))}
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
