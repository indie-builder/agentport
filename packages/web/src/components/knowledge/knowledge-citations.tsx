import { knowledgeSearchHitSchema, knowledgeSearchResultSchema } from '@agentport/shared';
import { useState } from 'react';
import type {
  KnowledgeContentKind,
  KnowledgeSearchDirectAnswer,
  KnowledgeSearchHit,
} from '../../lib/api.js';
import { Button } from '../ui/button.js';
import {
  citationFromHit,
  citationPageLabel,
  type KnowledgeCitation,
  KnowledgeHitDialog,
} from './knowledge-hit-dialog.js';
import { contentKindLabel } from './knowledge-shared.js';

export { KnowledgeImage, stripImageReferences } from './knowledge-hit-dialog.js';

const KNOWLEDGE_TOOL = /^mcp__.+__knowledge_(search|read|list|read_image)$/;

interface KnowledgeListItem {
  target: { kind: KnowledgeContentKind; id: string };
  versionId: string;
  title: string;
}

type ParsedToolResult =
  | {
      kind: 'search';
      hits: KnowledgeSearchHit[];
      directAnswer: KnowledgeSearchDirectAnswer | null;
    }
  | {
      kind: 'read';
      title: string;
      hits: KnowledgeSearchHit[];
      nextOffset: number | null;
      totalCharacters: number | null;
    }
  | { kind: 'list'; items: KnowledgeListItem[] }
  | { kind: 'read_image'; hits: KnowledgeSearchHit[] };

function citationFromListItem(item: KnowledgeListItem): KnowledgeCitation {
  return {
    key: `${item.target.kind}:${item.target.id}`,
    chunkId: item.target.id,
    target: item.target,
    targetVersionId: item.versionId,
    versionId: item.versionId,
    title: item.title,
    heading: null,
    quote: '',
    locator: null,
    pageFrom: null,
    pageTo: null,
    sourceUrl: null,
    image: null,
    parentContent: null,
    scores: undefined,
    scoreKind: undefined,
    score: 0,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function stringField(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function targetField(value: unknown): { kind: KnowledgeContentKind; id: string } | null {
  const record = asRecord(value);
  const kind = record?.kind;
  const id = record?.id;
  if ((kind === 'document' || kind === 'faq' || kind === 'wiki') && typeof id === 'string') {
    return { kind, id };
  }
  return null;
}

function parseHitList(raw: unknown): KnowledgeSearchHit[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((value) => knowledgeSearchHitSchema.safeParse(value))
    .filter((parsed) => parsed.success)
    .map((parsed) => parsed.data);
}

function parseKnowledgeToolResult(
  name: string,
  result: string | undefined,
): ParsedToolResult | null {
  if (!KNOWLEDGE_TOOL.test(name) || result === undefined) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(result);
  } catch {
    return null;
  }
  const record = asRecord(raw);
  if (!record) return null;
  const tool = name.match(KNOWLEDGE_TOOL)?.[1];
  if (tool === 'search') {
    const parsed = knowledgeSearchResultSchema.safeParse(raw);
    return parsed.success
      ? {
          kind: 'search',
          hits: parsed.data.hits,
          directAnswer: parsed.data.directAnswer,
        }
      : null;
  }
  if (tool === 'read_image') {
    const parsed = knowledgeSearchHitSchema.safeParse(record.hit);
    return parsed.success ? { kind: 'read_image', hits: [parsed.data] } : null;
  }
  if (tool === 'read') {
    const target = targetField(record.target);
    const title = stringField(record.title);
    const versionId = stringField(record.versionId);
    if (!target || !title || !versionId) return null;
    return {
      kind: 'read',
      title,
      hits: parseHitList(record.citations),
      nextOffset: typeof record.nextOffset === 'number' ? record.nextOffset : null,
      totalCharacters: typeof record.totalCharacters === 'number' ? record.totalCharacters : null,
    };
  }
  const items = Array.isArray(record.items)
    ? record.items
        .map((value) => {
          const item = asRecord(value);
          const target = targetField(item?.target);
          const title = stringField(item?.title);
          const versionId = stringField(item?.versionId);
          return target && title && versionId ? { target, versionId, title } : null;
        })
        .filter((value): value is KnowledgeListItem => value !== null)
    : [];
  return { kind: 'list', items };
}

export function knowledgeHitsFromTool(
  name: string,
  result: string | undefined,
): KnowledgeSearchHit[] | null {
  const parsed = parseKnowledgeToolResult(name, result);
  if (parsed === null) return null;
  if (parsed.kind !== 'list') return parsed.hits;
  return parsed.items.map((item) => ({
    chunkId: item.target.id,
    documentId: item.target.id,
    versionId: item.versionId,
    title: item.title,
    heading: null,
    quote: '',
    pageFrom: null,
    pageTo: null,
    sourceUrl: null,
    score: 0,
    image: null,
    target: item.target,
    targetVersionId: item.versionId,
    locator: null,
    parentContent: null,
    scores: { keyword: null, vector: null, rrf: 0, rerank: null },
    scoreKind: 'rrf',
    faq: null,
  }));
}

function CitationList({
  citations,
  onOpen,
}: {
  citations: KnowledgeCitation[];
  onOpen: (citation: KnowledgeCitation) => void;
}) {
  return (
    <ul className="flex flex-col">
      {citations.map((citation) => {
        const page = citationPageLabel(citation);
        return (
          <li key={citation.key}>
            <Button
              variant="ghost"
              size="sm"
              className="h-auto w-full min-w-0 justify-start text-left whitespace-normal"
              onClick={() => onOpen(citation)}
            >
              <span className="flex min-w-0 flex-1 items-center gap-2 py-1">
                <span className="min-w-0 flex-1 truncate text-xs text-fg" title={citation.title}>
                  {citation.title}
                  {citation.heading ? (
                    <span className="text-muted-foreground"> · {citation.heading}</span>
                  ) : null}
                </span>
                <span className="shrink-0 text-2xs text-muted-foreground">
                  {contentKindLabel[citation.target.kind]}
                </span>
                {page === null ? null : (
                  <span className="shrink-0 text-2xs text-muted-foreground">{page}</span>
                )}
              </span>
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

export function KnowledgeCitations({ name, result }: { name: string; result: string | undefined }) {
  const parsed = parseKnowledgeToolResult(name, result);
  const [cited, setCited] = useState<KnowledgeCitation | null>(null);
  if (parsed === null) return null;
  if (parsed.kind === 'list' && parsed.items.length === 0) return null;
  if (parsed.kind === 'search' && parsed.hits.length === 0) return null;

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="px-1 text-2xs uppercase tracking-label text-muted-foreground">
        {parsed.kind === 'list'
          ? `对象 · ${parsed.items.length}`
          : parsed.kind === 'read'
            ? '引用'
            : `来源 · ${parsed.hits.length}`}
      </div>
      {parsed.kind === 'read' ? (
        <p className="px-1 text-xs text-muted-foreground">
          已读取 {parsed.title}
          {parsed.totalCharacters === null ? '' : ` · 共 ${parsed.totalCharacters} 字`}
          {parsed.nextOffset === null ? '' : ` · 可继续读取 ${parsed.nextOffset}`}
        </p>
      ) : null}
      {parsed.kind === 'list' ? (
        <CitationList citations={parsed.items.map(citationFromListItem)} onOpen={setCited} />
      ) : (
        <>
          {parsed.kind === 'search' && parsed.directAnswer ? (
            <div className="px-1 text-xs">
              <span className="font-medium text-fg">
                直接答案
                <span className="ml-2 font-normal text-2xs text-muted-foreground">
                  cosine {parsed.directAnswer.vectorScore.toFixed(3)}
                </span>
              </span>
              <ol className="mt-1 flex list-decimal flex-col gap-1 pl-5 text-fg">
                {parsed.directAnswer.answers.map((answer, index) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: 答案按服务端顺序展示
                  <li key={`direct-${index}`}>{answer}</li>
                ))}
              </ol>
            </div>
          ) : null}
          <CitationList citations={parsed.hits.map(citationFromHit)} onOpen={setCited} />
        </>
      )}
      {cited === null ? null : (
        <KnowledgeHitDialog citation={cited} onClose={() => setCited(null)} />
      )}
    </div>
  );
}
