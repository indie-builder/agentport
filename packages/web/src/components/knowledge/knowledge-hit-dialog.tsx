import { ChevronRight } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  ApiError,
  api,
  type KnowledgeContentKind,
  type KnowledgeLocator,
  type KnowledgeSearchHit,
  type KnowledgeSearchScores,
} from '../../lib/api.js';
import { fetchResponse, responseApiError } from '../../lib/orpc.js';
import {
  useKnowledgeFaq,
  useKnowledgeFaqCitationVersion,
  useKnowledgeMarkdown,
  useKnowledgeOriginalBlob,
  useKnowledgeVersionDetails,
  useKnowledgeWikiCitationVersion,
} from '../../lib/queries.js';
import { FormDialog } from '../form-fields.js';
import { Markdown } from '../markdown.js';
import { BlobPdf } from '../media/blob-pdf.js';
import { LoadingState } from '../states.js';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible.js';
import { locatorLabel, scoreKindLabel } from './knowledge-shared.js';

export interface KnowledgeCitation {
  key: string;
  chunkId: string;
  target: { kind: KnowledgeContentKind; id: string };
  targetVersionId: string;
  versionId: string;
  title: string;
  heading: string | null;
  quote: string;
  locator: KnowledgeLocator | null;
  pageFrom: number | null;
  pageTo: number | null;
  sourceUrl: string | null;
  image: KnowledgeSearchHit['image'];
  parentContent: string | null;
  scores: KnowledgeSearchScores | undefined;
  scoreKind: 'rrf' | 'rerank' | undefined;
  score: number;
}

export function citationFromHit(hit: KnowledgeSearchHit): KnowledgeCitation {
  const target = hit.target ?? { kind: 'document' as const, id: hit.documentId };
  return {
    key: `${target.kind}:${target.id}:${hit.chunkId}`,
    chunkId: hit.chunkId,
    target,
    targetVersionId: hit.targetVersionId ?? hit.versionId,
    versionId: hit.versionId,
    title: hit.title,
    heading: hit.heading,
    quote: hit.quote,
    locator: hit.locator ?? null,
    pageFrom: hit.pageFrom,
    pageTo: hit.pageTo,
    sourceUrl: hit.sourceUrl,
    image: hit.image ?? null,
    parentContent: hit.parentContent ?? null,
    scores: hit.scores,
    scoreKind: hit.scoreKind,
    score: hit.score,
  };
}

export function citationPageLabel(citation: KnowledgeCitation): string | null {
  const locator = locatorLabel(citation.locator);
  if (locator !== null) return locator;
  if (citation.image !== null && citation.image.page !== null)
    return `第 ${citation.image.page} 页`;
  if (citation.pageFrom === null) return null;
  const range =
    citation.pageTo !== null && citation.pageTo !== citation.pageFrom
      ? `${citation.pageFrom}–${citation.pageTo}`
      : `${citation.pageFrom}`;
  return `第 ${range} 页`;
}

export function stripImageReferences(markdown: string): string {
  return markdown.replace(/!\[[^\]]*\]\(images\/[^)\s]*\)\s*/g, '');
}

function safeSourceUrl(value: string | null): string | null {
  if (value === null) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

function httpFailureMessage(status: number, kind: 'source' | 'image'): string {
  if (status === 401) return '登录已失效，请重新登录后再试。';
  if (status === 403) {
    return kind === 'image'
      ? '无权读取这张图片，或知识库已停用。'
      : '无权访问这个来源，或知识库已停用。';
  }
  if (status === 404) {
    return kind === 'image'
      ? '图片已删除或不存在，请重新解析该版本。'
      : '来源已删除或尚未解析，无法查看原文。';
  }
  return kind === 'image'
    ? `图片没有加载出来（HTTP ${status}）。`
    : `原文没有加载出来（HTTP ${status}）。`;
}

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
  if (image.status === 'error') {
    return <ErrorText>{image.message}</ErrorText>;
  }
  return null;
}

function ErrorText({ children }: { children: string }) {
  return (
    <p role="alert" className="text-sm text-danger">
      {children}
    </p>
  );
}

function DocumentCitationBody({ citation }: { citation: KnowledgeCitation }) {
  const versionId = citation.targetVersionId;
  const markdown = useKnowledgeMarkdown(versionId);
  const details = useKnowledgeVersionDetails(versionId);
  const isPdf = details.data?.mimeType === 'application/pdf';
  const original = useKnowledgeOriginalBlob(versionId, isPdf);

  if (details.isPending) return <LoadingState rows={2} />;
  if (details.isError) {
    return (
      <ErrorText>{httpFailureMessage((details.error as ApiError).status, 'source')}</ErrorText>
    );
  }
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
  const detail = useKnowledgeFaq(documentId);
  const knownVersion =
    detail.data === undefined
      ? undefined
      : [detail.data.publishedVersion, detail.data.draftVersion].find(
          (version) => version?.id === versionId,
        );
  const exact = useKnowledgeFaqCitationVersion(
    documentId,
    versionId,
    detail.data !== undefined && knownVersion === undefined,
  );
  if (detail.isPending) return <LoadingState rows={3} />;
  if (detail.isError) return <ErrorText>FAQ 没有加载出来。</ErrorText>;
  const version = knownVersion ?? exact.data;
  if (version === undefined && exact.isPending) return <LoadingState rows={3} />;
  if (exact.isError) return <ErrorText>FAQ 没有加载出来。</ErrorText>;
  if (!version) return <ErrorText>该版本已不可读。</ErrorText>;
  const faq = version.faq;
  if (!faq) return <ErrorText>FAQ 尚未解析完成。</ErrorText>;
  const answerCounts = new Map<string, number>();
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
        {faq.answers.map((answer) => {
          const count = answerCounts.get(answer) ?? 0;
          answerCounts.set(answer, count + 1);
          return <li key={`${answer}:${count}`}>{answer}</li>;
        })}
      </ol>
      {faq.negativeQuestions.length > 0 ? (
        <p className="text-xs text-muted-foreground">反例：{faq.negativeQuestions.join(' · ')}</p>
      ) : null}
    </div>
  );
}

function WikiCitationBody({ pageId, versionId }: { pageId: string; versionId: string }) {
  const exact = useKnowledgeWikiCitationVersion(pageId, versionId);
  if (exact.isPending) return <LoadingState rows={3} />;
  if (exact.isError) return <ErrorText>Wiki 页面没有加载出来。</ErrorText>;
  if (!exact.data) return <ErrorText>该版本已不可读。</ErrorText>;
  return <Markdown text={exact.data.markdown} />;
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
    { label: scoreKindLabel(scoreKind), value: score.toFixed(4), highlight: true },
    { label: '关键词', value: scores.keyword === null ? '—' : scores.keyword.toFixed(3) },
    { label: '向量', value: scores.vector === null ? '—' : scores.vector.toFixed(3) },
    { label: 'RRF', value: scores.rrf.toFixed(4) },
    { label: '重排', value: scores.rerank === null ? '—' : scores.rerank.toFixed(3) },
  ];
  return (
    <dl className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
      {items.map((item) => (
        <div key={item.label} className="flex gap-1">
          <dt>{item.label}</dt>
          <dd
            className={item.highlight ? 'font-mono tabular-nums text-fg' : 'font-mono tabular-nums'}
          >
            {item.value}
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
