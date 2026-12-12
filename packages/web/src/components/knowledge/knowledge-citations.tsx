import { knowledgeSearchHitSchema, knowledgeSearchResultSchema, knowledgeTargetSchema } from '@agentport/shared';
import { useEffect, useState } from 'react';
import { z } from 'zod';

import {
  api,
  ApiError,
  type KnowledgeContentKind,
  type KnowledgeLocator,
  type KnowledgeSearchDirectAnswer,
  type KnowledgeSearchHit,
  type KnowledgeSearchScores,
} from '../../lib/api.js';
import { useDialogClose } from '../../lib/dialog-guard.js';
import { fetchResponse, responseApiError } from '../../lib/orpc.js';
import {
  useKnowledgeFaq,
  useKnowledgeFaqCitationVersion,
  useKnowledgeMarkdown,
  useKnowledgeOriginalBlob,
  useKnowledgeVersionDetails,
  useKnowledgeWikiCitationVersion,
} from '../../lib/queries.js';
import { DialogShell } from '../dialog-shell.js';
import { LazyMarkdown as Markdown } from '../lazy-markdown.js';
import { BlobPdf } from '../media/blob-pdf.js';
import { LoadingState } from '../states.js';
import { Button } from '../ui/button.js';
import { Dialog } from '../ui/dialog.js';
import { contentKindLabel, Disclosure, keyedEntries, locatorLabel, scoreKindLabel } from './knowledge-common.js';

const KNOWLEDGE_TOOL = /^mcp__.+__knowledge_(search|read|list|read_image)$/;

export type KnowledgeCitation = Pick<
  KnowledgeSearchHit,
  'chunkId' | 'versionId' | 'title' | 'heading' | 'quote' | 'pageFrom' | 'pageTo' | 'sourceUrl' | 'image' | 'score'
> & {
  key: string;
  target: { kind: KnowledgeContentKind; id: string };
  targetVersionId: string;
  locator: KnowledgeLocator | null;
  parentContent: string | null;
  scores: KnowledgeSearchScores | undefined;
  scoreKind: 'rrf' | 'rerank' | undefined;
};

type ParsedTool = {
  kind: 'search' | 'read' | 'list' | 'read_image';
  citations: KnowledgeCitation[];
  directAnswer?: KnowledgeSearchDirectAnswer | null;
  title?: string;
  nextOffset?: number | null;
  totalCharacters?: number | null;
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

const targetRefSchema = z.object({ target: knowledgeTargetSchema, title: z.string(), versionId: z.string() });
const readToolSchema = targetRefSchema.extend({
  citations: z.array(z.unknown()).optional(),
  nextOffset: z.number().nullable().optional(),
  totalCharacters: z.number().nullable().optional(),
});
const listToolSchema = z.object({ items: z.array(z.unknown()).optional() });
const readImageSchema = z.object({ hit: knowledgeSearchHitSchema });

const fromListItem = ({ target, versionId, title }: z.infer<typeof targetRefSchema>): KnowledgeCitation => ({
  key: `${target.kind}:${target.id}`,
  chunkId: target.id,
  target,
  targetVersionId: versionId,
  versionId,
  title,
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
});

function parseTool(name: string, result: string | undefined): ParsedTool | null {
  const tool = result === undefined ? undefined : name.match(KNOWLEDGE_TOOL)?.[1];
  if (!tool) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(result as string);
  } catch {
    return null;
  }
  if (tool === 'search') {
    const p = knowledgeSearchResultSchema.safeParse(raw);
    return p.success
      ? { kind: 'search', citations: p.data.hits.map(citationFromHit), directAnswer: p.data.directAnswer }
      : null;
  }
  if (tool === 'read_image') {
    const p = readImageSchema.safeParse(raw);
    return p.success ? { kind: 'read_image', citations: [citationFromHit(p.data.hit)] } : null;
  }
  if (tool === 'read') {
    const p = readToolSchema.safeParse(raw);
    if (!p.success) return null;
    const citations = (p.data.citations ?? []).flatMap((v) => {
      const h = knowledgeSearchHitSchema.safeParse(v);
      return h.success ? [citationFromHit(h.data)] : [];
    });
    return {
      kind: 'read',
      title: p.data.title,
      citations,
      nextOffset: p.data.nextOffset ?? null,
      totalCharacters: p.data.totalCharacters ?? null,
    };
  }
  const p = listToolSchema.safeParse(raw);
  const citations = (p.success ? (p.data.items ?? []) : []).flatMap((v) => {
    const it = targetRefSchema.safeParse(v);
    return it.success ? [fromListItem(it.data)] : [];
  });
  return { kind: 'list', citations };
}

export function knowledgeHitsFromTool(name: string, result: string | undefined): KnowledgeSearchHit[] | null {
  const parsed = parseTool(name, result);
  if (!parsed) return null;
  return parsed.citations.map(({ key: _, ...c }): KnowledgeSearchHit => ({
    ...c,
    documentId: c.target.id,
    scores: c.scores ?? { keyword: null, vector: null, rrf: 0, rerank: null },
    scoreKind: c.scoreKind ?? 'rrf',
    faq: null,
  }));
}

function safeUrl(v: string | null) {
  if (!v || !URL.canParse(v)) return null;
  const u = new URL(v);
  return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : null;
}

export const citationPageLabel = (c: KnowledgeCitation): string | null =>
  locatorLabel(c.locator) ??
  (c.image?.page != null
    ? `第 ${c.image.page} 页`
    : c.pageFrom === null
      ? null
      : `第 ${c.pageTo != null && c.pageTo !== c.pageFrom ? `${c.pageFrom}–${c.pageTo}` : c.pageFrom} 页`);

export function KnowledgeCitations({ name, result }: { name: string; result: string | undefined }) {
  const parsed = parseTool(name, result);
  const [cited, setCited] = useState<KnowledgeCitation | null>(null);
  if (!parsed) return null;
  const list = parsed.citations;
  if ((parsed.kind === 'list' || parsed.kind === 'search') && !list.length) return null;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="px-1 text-2xs uppercase tracking-label text-muted-foreground">
        {parsed.kind === 'list' ? `对象 · ${list.length}` : parsed.kind === 'read' ? '引用' : `来源 · ${list.length}`}
      </div>
      {parsed.kind === 'read' && (
        <p className="px-1 text-xs text-muted-foreground">
          已读取 {parsed.title}
          {parsed.totalCharacters != null && ` · 共 ${parsed.totalCharacters} 字`}
          {parsed.nextOffset != null && ` · 可继续读取 ${parsed.nextOffset}`}
        </p>
      )}
      {parsed.kind === 'search' && parsed.directAnswer && (
        <div className="px-1 text-xs">
          <span className="font-medium text-fg">
            直接答案{' '}
            <span className="ml-2 font-normal text-2xs text-muted-foreground">
              cosine {parsed.directAnswer.vectorScore.toFixed(3)}
            </span>
          </span>
          <ol className="mt-1 flex list-decimal flex-col gap-1 pl-5 text-fg">
            {keyedEntries(parsed.directAnswer.answers, 'd').map((e) => (
              <li key={e.key}>{e.line}</li>
            ))}
          </ol>
        </div>
      )}
      <ul className="flex flex-col">
        {list.map((c) => {
          const page = citationPageLabel(c);
          return (
            <li key={c.key}>
              <Button
                variant="ghost"
                size="sm"
                className="h-auto w-full min-w-0 justify-start text-left whitespace-normal"
                onClick={() => setCited(c)}
              >
                <span className="flex min-w-0 flex-1 items-center gap-2 py-1">
                  <span className="min-w-0 flex-1 truncate text-xs text-fg" title={c.title}>
                    {c.title}
                    {c.heading && <span className="text-muted-foreground"> · {c.heading}</span>}
                  </span>
                  <span className="shrink-0 text-2xs text-muted-foreground">{contentKindLabel[c.target.kind]}</span>
                  {page && <span className="shrink-0 text-2xs text-muted-foreground">{page}</span>}
                </span>
              </Button>
            </li>
          );
        })}
      </ul>
      {cited && <KnowledgeHitDialog citation={cited} onClose={() => setCited(null)} />}
    </div>
  );
}

const alert = (msg: string) => (
  <p role="alert" className="text-sm text-danger">
    {msg}
  </p>
);
const HTTP_ERR: Record<number, [string, string]> = {
  401: ['登录已失效，请重新登录后再试。', '登录已失效，请重新登录后再试。'],
  403: ['无权访问这个来源，或知识库已停用。', '无权读取这张图片，或知识库已停用。'],
  404: ['来源已删除或尚未解析，无法查看原文。', '图片已删除或不存在，请重新解析该版本。'],
};
const httpMsg = (s: number, img: boolean) =>
  HTTP_ERR[s]?.[img ? 1 : 0] ?? `${img ? '图片' : '原文'}没有加载出来（HTTP ${s}）。`;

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
  const reqKey = `${versionId}\0${name}`;
  const [img, setImg] = useState<{ key: string; url?: string; err?: string } | null>(null);
  useEffect(() => {
    const ac = new AbortController();
    let url: string | null = null;
    fetchResponse(api.knowledgeVersionImageUrl(versionId, name), { credentials: 'include', signal: ac.signal })
      .then(async (res) => (res.ok ? res.blob() : Promise.reject(await responseApiError(res))))
      .then(
        (blob) => {
          if (ac.signal.aborted) return;
          url = URL.createObjectURL(blob);
          setImg({ key: reqKey, url });
        },
        (e: unknown) => {
          if (!ac.signal.aborted)
            setImg({
              key: reqKey,
              err: e instanceof ApiError && e.status ? httpMsg(e.status, true) : '连不上服务，请稍后重试。',
            });
        },
      );
    return () => {
      ac.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [versionId, name, reqKey]);
  const active = img?.key === reqKey ? img : null;
  if (active?.url)
    return (
      <img
        src={active.url}
        alt={alt}
        loading="lazy"
        className={className}
        onError={() => setImg({ key: reqKey, err: '图片已下载但无法显示，请下载原件。' })}
      />
    );
  return active?.err ? alert(active.err) : null;
}

export const stripImageReferences = (md: string) => md.replace(/!\[[^\]]*\]\(images\/[^)\s]*\)\s*/g, '');

function DocumentBody({ c }: { c: KnowledgeCitation }) {
  const md = useKnowledgeMarkdown(c.targetVersionId);
  const det = useKnowledgeVersionDetails(c.targetVersionId);
  const isPdf = det.data?.mimeType === 'application/pdf';
  const orig = useKnowledgeOriginalBlob(c.targetVersionId, isPdf);
  if (det.isPending) return <LoadingState rows={2} />;
  if (det.isError) return alert(httpMsg((det.error as ApiError).status, false));
  if (isPdf) {
    if (orig.isError) return alert('PDF 没有加载出来，请下载原件。');
    if (orig.isPending) return <LoadingState rows={3} />;
    const page = c.locator?.pageFrom ?? c.pageFrom ?? undefined;
    return (
      <BlobPdf
        blob={orig.data}
        title={c.title}
        {...(page === undefined ? {} : { page })}
        className="h-[60vh] w-full rounded-card border border-line"
      />
    );
  }
  if (md.isPending) return <LoadingState rows={3} />;
  return md.isError ? (
    alert(httpMsg((md.error as ApiError).status, false))
  ) : (
    <Markdown text={stripImageReferences(md.data)} />
  );
}

function FaqBody({ documentId, versionId }: { documentId: string; versionId: string }) {
  const d = useKnowledgeFaq(documentId);
  const known = d.data ? [d.data.publishedVersion, d.data.draftVersion].find((v) => v?.id === versionId) : undefined;
  const ex = useKnowledgeFaqCitationVersion(documentId, versionId, Boolean(d.data) && !known);
  if (d.isPending || (!known && ex.isPending)) return <LoadingState rows={3} />;
  const ver = known ?? ex.data;
  const faq = ver?.faq;
  if (d.isError || ex.isError) return alert('FAQ 没有加载出来。');
  if (!ver) return alert('该版本已不可读。');
  if (!faq) return alert('FAQ 尚未解析完成。');
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <p className="text-sm font-medium text-fg">{faq.question}</p>
      <p className="text-sm text-muted-foreground">
        {faq.answerStrategy === 'random' ? '检索随机返回一条' : '检索返回全部答案'} · 此处展示完整
        {faq.answers.length} 条{faq.isRecommended ? ' · 推荐' : ''}
      </p>
      {faq.similarQuestions.length > 0 && (
        <p className="text-xs text-muted-foreground">相似问：{faq.similarQuestions.join(' · ')}</p>
      )}
      <ol className="flex list-decimal flex-col gap-2 pl-5 text-sm text-fg">
        {keyedEntries(faq.answers, 'a').map((e) => (
          <li key={e.key}>{e.line}</li>
        ))}
      </ol>
      {faq.negativeQuestions.length > 0 && (
        <p className="text-xs text-muted-foreground">反例：{faq.negativeQuestions.join(' · ')}</p>
      )}
    </div>
  );
}

function WikiBody({ pageId, versionId }: { pageId: string; versionId: string }) {
  const ex = useKnowledgeWikiCitationVersion(pageId, versionId);
  if (ex.isPending) return <LoadingState rows={3} />;
  return ex.data ? (
    <Markdown text={ex.data.markdown} />
  ) : (
    alert(ex.isError ? 'Wiki 页面没有加载出来。' : '该版本已不可读。')
  );
}

export function KnowledgeHitDialog({ citation: c, onClose }: { citation: KnowledgeCitation; onClose: () => void }) {
  const dialog = useDialogClose(onClose);
  const page = citationPageLabel(c);
  const src = safeUrl(c.sourceUrl);
  return (
    <Dialog
      open={dialog.open}
      onOpenChange={(n) => !n && dialog.close()}
      onOpenChangeComplete={dialog.onOpenChangeComplete}
    >
      <DialogShell title="引用原文" className="max-w-215 sm:max-w-215">
        <div className="flex min-w-0 flex-col gap-4">
          <p className="text-sm font-medium text-fg">{c.title}</p>
          <div className="flex min-w-0 flex-wrap items-center gap-3 text-xs">
            {page && <span className="text-muted-foreground">{page}</span>}
            {c.target.kind !== 'document' && (
              <span className="text-muted-foreground">{c.target.kind === 'faq' ? 'FAQ' : 'Wiki'}</span>
            )}
            {c.target.kind === 'document' && (
              <a
                href={api.knowledgeOriginalUrl(c.targetVersionId)}
                className="text-link underline underline-offset-2"
                download
              >
                下载原件
              </a>
            )}
            {src && (
              <a
                href={src}
                target="_blank"
                rel="noreferrer noopener"
                className="text-link underline underline-offset-2"
              >
                查看来源
              </a>
            )}
          </div>
          {c.quote && (
            <p className="border-l border-line pl-3 text-sm text-fg">
              <mark className="bg-warning-soft text-fg">{c.quote}</mark>
            </p>
          )}
          {c.parentContent && (
            <Disclosure label="父块上下文" className="rounded-item border border-line px-3 py-2">
              <p className="mt-2 text-sm text-muted-foreground">{c.parentContent}</p>
            </Disclosure>
          )}
          {c.target.kind === 'faq' ? (
            <FaqBody documentId={c.target.id} versionId={c.targetVersionId} />
          ) : c.target.kind === 'wiki' ? (
            <WikiBody pageId={c.target.id} versionId={c.targetVersionId} />
          ) : c.image ? (
            <KnowledgeImage
              versionId={c.targetVersionId}
              name={c.image.name}
              alt={c.quote || c.image.name}
              className="max-h-96 w-full rounded-card border border-line object-contain"
            />
          ) : (
            <DocumentBody c={c} />
          )}
          <ScoreBreakdown scores={c.scores} scoreKind={c.scoreKind} score={c.score} />
        </div>
      </DialogShell>
    </Dialog>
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
  const rows: Array<[string, string, boolean]> = [
    [scoreKindLabel(scoreKind), score.toFixed(4), true],
    ['关键词', scores.keyword?.toFixed(3) ?? '—', false],
    ['向量', scores.vector?.toFixed(3) ?? '—', false],
    ['RRF', scores.rrf.toFixed(4), false],
    ['重排', scores.rerank?.toFixed(3) ?? '—', false],
  ];
  return (
    <dl className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
      {rows.map(([k, v, main]) => (
        <div key={k} className="flex gap-1">
          <dt>{k}</dt>
          <dd className={main ? 'font-mono tabular-nums text-fg' : 'font-mono tabular-nums'}>{v}</dd>
        </div>
      ))}
    </dl>
  );
}
