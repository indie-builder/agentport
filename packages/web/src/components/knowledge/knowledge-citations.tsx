import { knowledgeSearchHitSchema, knowledgeSearchResultSchema } from '@agentport/shared';
import { ChevronRight } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  ApiError,
  api,
  type KnowledgeContentKind,
  type KnowledgeLocator,
  type KnowledgeSearchDirectAnswer,
  type KnowledgeSearchHit,
  type KnowledgeSearchScores,
} from '../../lib/api.js';
import { fetchResponse, responseApiError } from '../../lib/orpc.js';
import * as Q from '../../lib/queries.js';
import { FormDialog } from '../form-fields.js';
import { Markdown } from '../markdown.js';
import { BlobPdf } from '../media/blob-pdf.js';
import { LoadingState } from '../states.js';
import { Button } from '../ui/button.js';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible.js';
import { contentKindLabel, locatorLabel, scoreKindLabel } from './knowledge-shared.js';

export type KnowledgeCitation = Omit<
  KnowledgeSearchHit,
  'target' | 'targetVersionId' | 'locator' | 'image' | 'parentContent' | 'scores' | 'scoreKind'
> & {
  key: string;
  target: { kind: KnowledgeContentKind; id: string };
  targetVersionId: string;
  locator: KnowledgeLocator | null;
  image: KnowledgeSearchHit['image'];
  parentContent: string | null;
  scores?: KnowledgeSearchScores | undefined;
  scoreKind?: 'rrf' | 'rerank' | undefined;
};

export function citationFromHit(hit: KnowledgeSearchHit): KnowledgeCitation {
  const target = hit.target ?? { kind: 'document' as const, id: hit.documentId };
  return {
    ...hit,
    key: `${target.kind}:${target.id}:${hit.chunkId}`,
    target,
    targetVersionId: hit.targetVersionId ?? hit.versionId,
    locator: hit.locator ?? null,
    image: hit.image ?? null,
    parentContent: hit.parentContent ?? null,
  };
}

export function citationPageLabel(c: KnowledgeCitation): string | null {
  const loc = locatorLabel(c.locator);
  if (loc !== null) return loc;
  if (c.image !== null && c.image.page !== null) return `第 ${c.image.page} 页`;
  if (c.pageFrom === null) return null;
  return `第 ${c.pageTo !== null && c.pageTo !== c.pageFrom ? `${c.pageFrom}–${c.pageTo}` : c.pageFrom} 页`;
}

export const stripImageReferences = (md: string) =>
  md.replace(/!\[[^\]]*\]\(images\/[^)\s]*\)\s*/g, '');

function safeSourceUrl(value: string | null): string | null {
  if (value === null) return null;
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
}

const HTTP_ERR: Record<number, [string, string]> = {
  401: ['登录已失效，请重新登录后再试。', '登录已失效，请重新登录后再试。'],
  403: ['无权访问这个来源，或知识库已停用。', '无权读取这张图片，或知识库已停用。'],
  404: ['来源已删除或尚未解析，无法查看原文。', '图片已删除或不存在，请重新解析该版本。'],
};
const httpFailureMessage = (status: number, kind: 'source' | 'image') =>
  HTTP_ERR[status]?.[kind === 'image' ? 1 : 0] ??
  (kind === 'image'
    ? `图片没有加载出来（HTTP ${status}）。`
    : `原文没有加载出来（HTTP ${status}）。`);

/** 图片走鉴权端点：状态码是唯一能区分失权与缺图的信号，img 的 onError 拿不到。 */
async function fetchVersionImage(
  versionId: string,
  name: string,
  signal: AbortSignal,
): Promise<Blob> {
  const res = await fetchResponse(api.knowledgeVersionImageUrl(versionId, name), {
    credentials: 'include',
    signal,
  });
  if (res.ok) return res.blob();
  throw await responseApiError(res);
}

type LoadedImage =
  | { status: 'loading' }
  | { status: 'ready'; url: string }
  | { status: 'error'; message: string };

export function KnowledgeImage({
  versionId,
  name,
  alt,
  className,
}: {
  versionId: string;
  name: string;
  alt: string;
  className: string;
}) {
  const [image, setImage] = useState<LoadedImage>({ status: 'loading' });

  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | null = null;
    setImage({ status: 'loading' });
    fetchVersionImage(versionId, name, controller.signal).then(
      (blob) => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setImage({ status: 'ready', url: objectUrl });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setImage({
          status: 'error',
          message:
            error instanceof ApiError && error.status !== 0
              ? httpFailureMessage(error.status, 'image')
              : '连不上服务，请稍后重试。',
        });
      },
    );
    return () => {
      controller.abort();
      if (objectUrl !== null) URL.revokeObjectURL(objectUrl);
    };
  }, [versionId, name]);

  if (image.status === 'ready') {
    return (
      <img
        src={image.url}
        alt={alt}
        loading="lazy"
        className={className}
        onError={() => setImage({ status: 'error', message: '图片已下载但无法显示，请下载原件。' })}
      />
    );
  }
  return image.status === 'error' ? (
    <p role="alert" className="text-sm text-danger">
      {image.message}
    </p>
  ) : null;
}

const ErrorText = ({ children }: { children: string }) => (
  <p role="alert" className="text-sm text-danger">
    {children}
  </p>
);

function DocumentCitationBody({ citation }: { citation: KnowledgeCitation }) {
  const vid = citation.targetVersionId;
  const markdown = Q.useKnowledgeMarkdown(vid);
  const details = Q.useKnowledgeVersionDetails(vid);
  const isPdf = details.data?.mimeType === 'application/pdf';
  const original = Q.useKnowledgeOriginalBlob(vid, isPdf);

  if (details.isPending) return <LoadingState rows={2} />;
  if (details.isError)
    return (
      <ErrorText>{httpFailureMessage((details.error as ApiError).status, 'source')}</ErrorText>
    );
  if (isPdf) {
    if (original.isError) return <ErrorText>PDF 没有加载出来，请下载原件。</ErrorText>;
    if (original.isPending) return <LoadingState rows={3} />;
    const page = citation.locator?.pageFrom ?? citation.pageFrom ?? undefined;
    return (
      <BlobPdf
        blob={original.data}
        title={citation.title}
        {...(page === undefined ? {} : { page })}
        className="h-[60vh] w-full rounded-card border border-line"
      />
    );
  }
  if (markdown.isPending) return <LoadingState rows={3} />;
  if (markdown.isError)
    return (
      <ErrorText>{httpFailureMessage((markdown.error as ApiError).status, 'source')}</ErrorText>
    );
  return <Markdown text={stripImageReferences(markdown.data)} />;
}

function FaqCitationBody({ documentId, versionId }: { documentId: string; versionId: string }) {
  const detail = Q.useKnowledgeFaq(documentId);
  const known = detail.data
    ? [detail.data.publishedVersion, detail.data.draftVersion].find((v) => v?.id === versionId)
    : undefined;
  const exact = Q.useKnowledgeFaqCitationVersion(
    documentId,
    versionId,
    detail.data !== undefined && !known,
  );
  if (detail.isPending) return <LoadingState rows={3} />;
  if (detail.isError || exact.isError) return <ErrorText>FAQ 没有加载出来。</ErrorText>;
  const version = known ?? exact.data;
  if (version === undefined && exact.isPending) return <LoadingState rows={3} />;
  if (!version) return <ErrorText>该版本已不可读。</ErrorText>;
  const faq = version.faq;
  if (!faq) return <ErrorText>FAQ 尚未解析完成。</ErrorText>;
  const counts = new Map<string, number>();
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <p className="text-sm font-medium text-fg">{faq.question}</p>
      <p className="text-sm text-muted-foreground">
        {faq.answerStrategy === 'random' ? '检索随机返回一条' : '检索返回全部答案'} · 此处展示完整
        {faq.answers.length} 条{faq.isRecommended ? ' · 推荐' : ''}
      </p>
      {faq.similarQuestions.length > 0 ? (
        <p className="text-xs text-muted-foreground">相似问：{faq.similarQuestions.join(' · ')}</p>
      ) : null}
      <ol className="flex list-decimal flex-col gap-2 pl-5 text-sm text-fg">
        {faq.answers.map((ans) => {
          const n = counts.get(ans) ?? 0;
          counts.set(ans, n + 1);
          return <li key={`${ans}:${n}`}>{ans}</li>;
        })}
      </ol>
      {faq.negativeQuestions.length > 0 ? (
        <p className="text-xs text-muted-foreground">反例：{faq.negativeQuestions.join(' · ')}</p>
      ) : null}
    </div>
  );
}

function WikiCitationBody({ pageId, versionId }: { pageId: string; versionId: string }) {
  const exact = Q.useKnowledgeWikiCitationVersion(pageId, versionId);
  if (exact.isPending) return <LoadingState rows={3} />;
  if (exact.isError) return <ErrorText>Wiki 页面没有加载出来。</ErrorText>;
  return exact.data ? (
    <Markdown text={exact.data.markdown} />
  ) : (
    <ErrorText>该版本已不可读。</ErrorText>
  );
}

export function ScoreBreakdown({
  scores,
  scoreKind,
  score,
}: {
  scores: KnowledgeSearchScores | undefined;
  scoreKind: 'rrf' | 'rerank' | undefined;
  score: number;
}) {
  if (!scores) return null;
  const items = [
    [scoreKindLabel(scoreKind), score.toFixed(4), true],
    ['关键词', scores.keyword === null ? '—' : scores.keyword.toFixed(3), false],
    ['向量', scores.vector === null ? '—' : scores.vector.toFixed(3), false],
    ['RRF', scores.rrf.toFixed(4), false],
    ['重排', scores.rerank === null ? '—' : scores.rerank.toFixed(3), false],
  ] as const;
  return (
    <dl className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
      {items.map(([label, value, hi]) => (
        <div key={label} className="flex gap-1">
          <dt>{label}</dt>
          <dd className={hi ? 'font-mono tabular-nums text-fg' : 'font-mono tabular-nums'}>
            {value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function KnowledgeHitDialog({
  citation,
  onClose,
}: {
  citation: KnowledgeCitation;
  onClose: () => void;
}) {
  const page = citationPageLabel(citation);
  const sourceUrl = safeSourceUrl(citation.sourceUrl);
  return (
    <FormDialog title="引用原文" size="xl" readOnly footer={null} onClose={onClose}>
      <p className="text-sm font-medium text-fg">{citation.title}</p>
      <div className="flex min-w-0 flex-wrap items-center gap-3 text-xs">
        {page === null ? null : <span className="text-muted-foreground">{page}</span>}
        {citation.target.kind !== 'document' ? (
          <span className="text-muted-foreground">
            {citation.target.kind === 'faq' ? 'FAQ' : 'Wiki'}
          </span>
        ) : (
          <a
            href={api.knowledgeOriginalUrl(citation.targetVersionId)}
            className="text-link underline underline-offset-2"
            download
          >
            下载原件
          </a>
        )}
        {sourceUrl === null ? null : (
          <a
            href={sourceUrl}
            target="_blank"
            rel="noreferrer noopener"
            className="text-link underline underline-offset-2"
          >
            查看来源
          </a>
        )}
      </div>
      {citation.quote ? (
        <p className="border-l border-line pl-3 text-sm text-fg">
          <mark className="bg-warning-soft text-fg">{citation.quote}</mark>
        </p>
      ) : null}
      {citation.parentContent ? (
        <Collapsible className="rounded-item border border-line px-3 py-2">
          <CollapsibleTrigger className="group flex w-full cursor-pointer items-center gap-1 text-left text-xs text-muted-foreground">
            <ChevronRight
              className="size-3.5 shrink-0 transition-transform group-aria-expanded:rotate-90"
              aria-hidden="true"
            />
            父块上下文
          </CollapsibleTrigger>
          <CollapsibleContent keepMounted hiddenUntilFound>
            <p className="mt-2 text-sm text-muted-foreground">{citation.parentContent}</p>
          </CollapsibleContent>
        </Collapsible>
      ) : null}
      {citation.target.kind === 'faq' ? (
        <FaqCitationBody documentId={citation.target.id} versionId={citation.targetVersionId} />
      ) : citation.target.kind === 'wiki' ? (
        <WikiCitationBody pageId={citation.target.id} versionId={citation.targetVersionId} />
      ) : citation.image !== null ? (
        <KnowledgeImage
          versionId={citation.targetVersionId}
          name={citation.image.name}
          alt={citation.quote || citation.image.name}
          className="max-h-96 w-full rounded-card border border-line object-contain"
        />
      ) : (
        <DocumentCitationBody citation={citation} />
      )}
      <ScoreBreakdown
        scores={citation.scores}
        scoreKind={citation.scoreKind}
        score={citation.score}
      />
    </FormDialog>
  );
}

const KNOWLEDGE_TOOL = /^mcp__.+__knowledge_(search|read|list|read_image)$/;
interface KnowledgeListItem {
  target: { kind: KnowledgeContentKind; id: string };
  versionId: string;
  title: string;
}
type ParsedToolResult =
  | { kind: 'search'; hits: KnowledgeSearchHit[]; directAnswer: KnowledgeSearchDirectAnswer | null }
  | {
      kind: 'read';
      title: string;
      hits: KnowledgeSearchHit[];
      nextOffset: number | null;
      totalCharacters: number | null;
    }
  | { kind: 'list'; items: KnowledgeListItem[] }
  | { kind: 'read_image'; hits: KnowledgeSearchHit[] };

const asRecord = (v: unknown) =>
  typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null;
const targetField = (v: unknown): { kind: KnowledgeContentKind; id: string } | null => {
  const r = asRecord(v);
  return (r?.kind === 'document' || r?.kind === 'faq' || r?.kind === 'wiki') &&
    typeof r.id === 'string'
    ? { kind: r.kind, id: r.id }
    : null;
};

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
  const rec = asRecord(raw);
  if (!rec) return null;
  const tool = name.match(KNOWLEDGE_TOOL)?.[1];
  if (tool === 'search') {
    const p = knowledgeSearchResultSchema.safeParse(raw);
    return p.success
      ? { kind: 'search', hits: p.data.hits, directAnswer: p.data.directAnswer }
      : null;
  }
  if (tool === 'read_image') {
    const p = knowledgeSearchHitSchema.safeParse(rec.hit);
    return p.success ? { kind: 'read_image', hits: [p.data] } : null;
  }
  if (tool === 'read') {
    const target = targetField(rec.target);
    if (!target || typeof rec.title !== 'string' || typeof rec.versionId !== 'string') return null;
    const hits = Array.isArray(rec.citations)
      ? rec.citations.flatMap((v) => {
          const p = knowledgeSearchHitSchema.safeParse(v);
          return p.success ? [p.data] : [];
        })
      : [];
    return {
      kind: 'read',
      title: rec.title,
      hits,
      nextOffset: typeof rec.nextOffset === 'number' ? rec.nextOffset : null,
      totalCharacters: typeof rec.totalCharacters === 'number' ? rec.totalCharacters : null,
    };
  }
  const items = Array.isArray(rec.items)
    ? rec.items.flatMap((v) => {
        const it = asRecord(v);
        const target = targetField(it?.target);
        return target && typeof it?.title === 'string' && typeof it?.versionId === 'string'
          ? [{ target, versionId: it.versionId, title: it.title }]
          : [];
      })
    : [];
  return { kind: 'list', items };
}

const listHitBase = (item: KnowledgeListItem): KnowledgeSearchHit => ({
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
});

export function knowledgeHitsFromTool(
  name: string,
  result: string | undefined,
): KnowledgeSearchHit[] | null {
  const parsed = parseKnowledgeToolResult(name, result);
  if (parsed === null) return null;
  return parsed.kind === 'list' ? parsed.items.map(listHitBase) : parsed.hits;
}

function CitationList({
  citations,
  onOpen,
}: {
  citations: KnowledgeCitation[];
  onOpen: (c: KnowledgeCitation) => void;
}) {
  return (
    <ul className="flex flex-col">
      {citations.map((c) => {
        const page = citationPageLabel(c);
        return (
          <li key={c.key}>
            <Button
              variant="ghost"
              size="sm"
              className="h-auto w-full min-w-0 justify-start text-left whitespace-normal"
              onClick={() => onOpen(c)}
            >
              <span className="flex min-w-0 flex-1 items-center gap-2 py-1">
                <span className="min-w-0 flex-1 truncate text-xs text-fg" title={c.title}>
                  {c.title}
                  {c.heading ? <span className="text-muted-foreground"> · {c.heading}</span> : null}
                </span>
                <span className="shrink-0 text-2xs text-muted-foreground">
                  {contentKindLabel[c.target.kind]}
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
        <CitationList
          citations={parsed.items.map((item) => ({
            ...citationFromHit(listHitBase(item)),
            key: `${item.target.kind}:${item.target.id}`,
            scores: undefined,
            scoreKind: undefined,
          }))}
          onOpen={setCited}
        />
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
