import type { KnowledgeImageAsset } from '@agentport/contract/knowledge';
import type { KnowledgeBase } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { Copy, Image, Users } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import {
  agentsQuery,
  useKnowledgeBaseActivity,
  useKnowledgeBaseSummary,
  useKnowledgeImages,
  useKnowledgeModelProfileSelections,
} from '../../lib/queries.js';
import { useDebouncedValue } from '../../lib/use-debounced-value.js';
import { CursorListFooter } from '../cursor-list-footer.js';
import { PageSection, PageToolbar } from '../page.js';
import { SearchInput } from '../search-input.js';
import { EmptyState } from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Button, buttonVariants } from '../ui/button.js';
import { KnowledgeImage } from './knowledge-citations.js';
import { DuplicateBaseDialog } from './knowledge-settings.js';
import {
  focusOf,
  jobStatusLabel,
  jobStatusTone,
  jobTypeLabel,
  ModalDialog,
  QueryView,
} from './knowledge-shared.js';

const ACTION_LABELS: Record<string, string> = {
  'knowledge.base.created': '创建知识库',
  'knowledge.base.updated': '更新知识库',
  'knowledge.base.duplicated': '复制知识库',
  'knowledge.base.imported': '导入知识库',
  'knowledge.base.rebuilt': '重建索引',
  'knowledge.document.uploaded': '上传文档',
  'knowledge.document.updated': '更新文档',
  'knowledge.document.reprocessed': '重新解析文档',
  'knowledge.document.copied': '复制文档',
  'knowledge.document.manual_draft_saved': '保存手写文档',
  'knowledge.tag.created': '新建标签',
  'knowledge.tag.renamed': '重命名标签',
  'knowledge.tag.deleted': '删除标签',
  'knowledge.faq.imported': '导入 FAQ',
};
const actionName = (a: string) =>
  a.startsWith('knowledge.document.') && a.endsWith('_imported')
    ? '导入文档'
    : (ACTION_LABELS[a] ?? a);

function ExpertUsage({ base }: { base: KnowledgeBase }) {
  const agents = useQuery(agentsQuery);
  const used = (agents.data?.items ?? []).filter((a) => a.serverIds?.includes(base.serverId));
  const unknown = (agents.data?.items ?? []).filter((a) => !a.serverIds).length;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <QueryView
        pending={agents.isPending}
        error={agents.isError ? agents.error : null}
        onRetry={() => void agents.refetch()}
        rows={2}
        empty={agents.isSuccess && used.length === 0 && unknown === 0}
        emptyProps={{
          variant: 'idle',
          scale: 'inline',
          icon: <Users aria-hidden="true" />,
          title: '还没有专家绑定此知识库',
          description: '在专家的能力配置中勾选此库即可启用检索。',
          action: (
            <Link to="/agents" className={buttonVariants({ variant: 'outline', size: 'sm' })}>
              前往找专家
            </Link>
          ),
        }}
      >
        {used.length > 0 && (
          <>
            <ul className="flex flex-col gap-1">
              {used.map((a) => (
                <li key={a.id} className="flex min-w-0 items-center justify-between gap-2">
                  <Link
                    to="/agents/$agentId"
                    params={{ agentId: a.id }}
                    search={{ tab: 'config', section: 'capability' }}
                    className="min-w-0 truncate text-sm text-fg underline underline-offset-2"
                  >
                    {a.name}
                  </Link>
                  <span className="shrink-0 text-sm text-muted-foreground">配置 · 能力</span>
                </li>
              ))}
            </ul>
            <Link to="/agents" className="self-start text-xs text-fg underline underline-offset-2">
              选择其他专家
            </Link>
          </>
        )}
        {unknown > 0 && (
          <span className="text-xs text-muted-foreground">部分专家的使用关系无法确认</span>
        )}
      </QueryView>
    </div>
  );
}

export function KnowledgeOverview({
  base,
  canCreate,
  canUpload,
  canReadAgents,
  onOpenJobs,
  onOpenDocuments,
  onDuplicated,
}: {
  base: KnowledgeBase;
  canCreate: boolean;
  canUpload: boolean;
  canReadAgents: boolean;
  onOpenJobs: () => void;
  onOpenDocuments: () => void;
  onOpenSearch?: () => void;
  onDuplicated: (baseId: string) => void;
}) {
  const summary = useKnowledgeBaseSummary(base.id);
  const activity = useKnowledgeBaseActivity(base.id);
  const profiles = useKnowledgeModelProfileSelections();
  const [duplicating, setDuplicating] = useState(false);
  const [dupId, setDupId] = useState<string | null>(null);
  const copyRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!duplicating && dupId) {
      setDupId(null);
      onDuplicated(dupId);
    }
  }, [duplicating, dupId, onDuplicated]);

  const pName = (id: string | null) =>
    !id
      ? '未启用'
      : profiles.isPending
        ? '加载中'
        : profiles.isError
          ? '读取失败'
          : ((profiles.data ?? []).find((p) => p.id === id)?.name ?? '已不可见');

  const img = base.settings.imageProcessing;
  const imgNote = img.enabled
    ? [img.model, img.imageVectorEnabled ? `图片向量 ≥ ${img.imageVectorMinScore}` : null]
        .filter(Boolean)
        .join(' · ')
    : undefined;
  const cfg: Array<[string, string, string | undefined]> = [
    ['向量模型', pName(base.embeddingProfileId), undefined],
    ['重排', pName(base.rerankProfileId), undefined],
    ['音频转录', pName(base.asrProfileId), undefined],
    ['分块', `${base.settings.chunkTokens} tokens · 重叠 ${base.settings.chunkOverlap}`, undefined],
    ['Wiki 自动更新', base.settings.wikiAutoUpdate ? '已开启' : '未开启', undefined],
    ['图片处理', img.enabled ? '已启用' : '未启用', imgNote],
  ];
  const s = summary.data;
  const lastJob = s?.lastJob ?? null;

  return (
    <div className="flex min-w-0 flex-col gap-6">
      {base.description && (
        <p className="min-w-0 break-words text-sm leading-relaxed text-fg">{base.description}</p>
      )}
      <PageSection
        title="配置"
        divided={false}
        actions={
          profiles.isError || canCreate ? (
            <>
              {profiles.isError && (
                <Button variant="link" size="xs" onClick={() => void profiles.refetch()}>
                  重试
                </Button>
              )}
              {canCreate && (
                <Button
                  ref={copyRef}
                  variant="outline"
                  size="sm"
                  onClick={() => setDuplicating(true)}
                >
                  <Copy data-icon="inline-start" aria-hidden="true" /> 复制知识库
                </Button>
              )}
            </>
          ) : undefined
        }
      >
        <dl className="grid gap-x-8 gap-y-4 sm:grid-cols-2 xl:grid-cols-3">
          {cfg.map(([label, val, note]) => (
            <div key={label} className="flex min-w-0 flex-col gap-0.5">
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="min-w-0 break-words text-sm text-fg">{val}</dd>
              {note && (
                <dd className="min-w-0 break-words text-xs text-muted-foreground">{note}</dd>
              )}
            </div>
          ))}
        </dl>
      </PageSection>
      <PageSection
        title="内容"
        actions={
          <Button variant="link" size="sm" onClick={onOpenJobs}>
            处理记录
          </Button>
        }
      >
        <QueryView
          pending={summary.isPending}
          error={summary.isError ? summary.error : null}
          onRetry={() => void summary.refetch()}
          rows={2}
        >
          {s && (
            <>
              <dl className="grid max-w-2xl gap-x-8 gap-y-2 sm:grid-cols-3">
                {(
                  [
                    ['文档', s.documents],
                    ['FAQ', s.faqs],
                    ['Wiki', s.wikiPages],
                    ['来源', s.sources],
                    ['文件夹', s.folders],
                    ['标签', s.tags],
                  ] as const
                ).map(([k, n]) => (
                  <div key={k} className="flex min-w-0 items-baseline justify-between gap-3">
                    <dt className="text-sm text-muted-foreground">{k}</dt>
                    <dd className="shrink-0 text-sm tabular-nums text-fg">{n}</dd>
                  </div>
                ))}
              </dl>
              {s.documents === 0 && s.faqs === 0 && s.wikiPages === 0 && (
                <EmptyState
                  variant="stage"
                  scale="section"
                  specimen="documents"
                  title="这个知识库还是空的"
                  description="上传文档后即可测试检索效果，并绑定给专家使用。"
                  action={
                    canUpload ? (
                      <Button size="sm" onClick={onOpenDocuments}>
                        上传文档
                      </Button>
                    ) : undefined
                  }
                />
              )}
              {lastJob && (
                <div className="flex flex-wrap items-center gap-3">
                  <span className="text-sm text-fg">
                    {jobTypeLabel[lastJob.type as keyof typeof jobTypeLabel] ?? lastJob.type}
                  </span>
                  <StatusBadge tone={jobStatusTone[lastJob.status]}>
                    {jobStatusLabel[lastJob.status]}
                  </StatusBadge>
                  <span
                    className="text-xs tabular-nums text-muted-foreground"
                    title={formatDateTime(lastJob.updatedAt)}
                  >
                    {formatRelative(lastJob.updatedAt)}
                  </span>
                </div>
              )}
            </>
          )}
        </QueryView>
      </PageSection>
      {canReadAgents && (
        <div id="knowledge-expert-usage" tabIndex={-1} className="scroll-mt-4">
          <PageSection title="使用此库的专家">
            <ExpertUsage base={base} />
          </PageSection>
        </div>
      )}
      {(activity.isPending || activity.isError || (activity.data?.length ?? 0) > 0) && (
        <PageSection title="最近活动">
          <QueryView
            pending={activity.isPending}
            error={activity.isError ? activity.error : null}
            onRetry={() => void activity.refetch()}
            rows={2}
          >
            <ul className="flex flex-col gap-2">
              {(activity.data ?? []).map((e) => (
                <li key={e.id} className="flex min-w-0 items-baseline justify-between gap-3">
                  <span className="flex min-w-0 items-baseline gap-1.5">
                    <span className="min-w-0 truncate text-sm text-fg">{actionName(e.action)}</span>
                    <span
                      className="shrink-0 text-xs tabular-nums text-muted-foreground"
                      title={formatDateTime(e.createdAt)}
                    >
                      · {formatRelative(e.createdAt)}
                    </span>
                  </span>
                  <span
                    className="min-w-0 shrink-0 truncate text-xs text-muted-foreground"
                    title={e.actor}
                  >
                    {e.actor}
                  </span>
                </li>
              ))}
            </ul>
          </QueryView>
        </PageSection>
      )}
      {duplicating && (
        <DuplicateBaseDialog
          base={base}
          finalFocus={focusOf(copyRef.current)}
          onClose={() => setDuplicating(false)}
          onDuplicated={(id) => {
            setDuplicating(false);
            setDupId(id);
          }}
        />
      )}
    </div>
  );
}

const imgPage = (a: KnowledgeImageAsset) => (a.page === null ? '' : ` 第 ${a.page} 页`);
const imgAlt = (a: KnowledgeImageAsset) =>
  a.caption || `${a.documentTitle}${imgPage(a)} · ${a.name}`;

function LazyImg(p: { versionId: string; name: string; alt: string; className: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const obs = new IntersectionObserver(([e]) => setNear(e?.isIntersecting === true), {
      rootMargin: '200px 0px',
    });
    obs.observe(el);
    return () => obs.disconnect();
  }, []);
  return (
    <span ref={ref} className="block h-full w-full">
      {near && <KnowledgeImage {...p} />}
    </span>
  );
}

export function ImagesTab({
  baseId,
  onOpenDocument,
}: {
  baseId: string;
  onOpenDocument?: (documentId: string) => void;
}) {
  const [query, setQuery] = useState('');
  const settled = useDebouncedValue(query.trim(), 300);
  const images = useKnowledgeImages(baseId, { q: settled });
  const items = Array.from(
    new Map(
      (images.data?.pages.flatMap((p) => p.items) ?? []).map(
        (a) => [`${a.versionId}:${a.name}`, a] as const,
      ),
    ).values(),
  );
  const [active, setActive] = useState<KnowledgeImageAsset | null>(null);
  const [trigger, setTrigger] = useState<HTMLElement | null>(null);

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <PageToolbar>
        <SearchInput
          label="搜索图片"
          placeholder="按描述或 OCR 文本搜索图片…"
          value={query}
          onChange={setQuery}
          maxLength={200}
          className="w-72"
        />
        <span role="status" className="ml-auto text-xs text-muted-foreground">
          {images.isPending
            ? '加载中…'
            : images.hasNextPage
              ? `已加载 ${items.length} 张图片`
              : `共 ${items.length} 张图片`}
        </span>
      </PageToolbar>
      <QueryView
        pending={images.isPending}
        error={images.isError && !images.isFetchNextPageError ? images.error : null}
        onRetry={() => void images.refetch()}
        layout="cards"
        rows={8}
        empty={images.isSuccess && items.length === 0}
        emptyProps={
          settled === ''
            ? {
                variant: 'stage',
                scale: 'section',
                icon: <Image aria-hidden="true" />,
                title: '还没有可浏览的图片',
                description: '上传含图片的文档并开启图片处理后，提取的图片会展示在这里。',
              }
            : {
                variant: 'filter',
                scale: 'section',
                title: `未找到与「${settled}」匹配的图片`,
                activeFilters: [
                  { key: 'q', label: '关键词', value: settled, onRemove: () => setQuery('') },
                ],
                action: (
                  <Button variant="outline" size="sm" onClick={() => setQuery('')}>
                    清除搜索
                  </Button>
                ),
              }
        }
      >
        <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,180px),1fr))] gap-4 pt-2">
          {items.map((a) => (
            <li key={`${a.versionId}:${a.name}`}>
              <div
                data-hover="lift"
                className="cds-card-surface relative flex flex-col overflow-hidden rounded-card bg-card"
              >
                <div className="h-36 overflow-hidden bg-sunken">
                  <LazyImg
                    versionId={a.versionId}
                    name={a.name}
                    alt={imgAlt(a)}
                    className="h-full w-full object-cover"
                  />
                </div>
                <div className="flex min-w-0 items-center justify-between gap-2 px-3 py-2">
                  <span
                    className="min-w-0 flex-1 truncate text-xs font-medium text-fg"
                    title={a.documentTitle}
                  >
                    {a.documentTitle}
                  </span>
                  {a.page !== null && (
                    <span className="shrink-0 rounded-tag bg-sunken px-1.5 py-0.5 text-2xs text-muted-foreground">
                      第 {a.page} 页
                    </span>
                  )}
                </div>
                <ButtonPrimitive
                  aria-label={`查看 ${a.documentTitle}${imgPage(a)} 的图片：${a.name}`}
                  onClick={(e) => {
                    setTrigger(e.currentTarget);
                    setActive(a);
                  }}
                  className="absolute inset-0 rounded-card focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
                />
              </div>
            </li>
          ))}
        </ul>
      </QueryView>
      <CursorListFooter
        query={images}
        label="图片"
        errorTitle="更多图片没有加载出来"
        className="justify-start"
      />
      {active && (
        <ModalDialog
          title={active.documentTitle}
          className="max-w-215 sm:max-w-215"
          finalFocus={focusOf(trigger)}
          onClose={() => setActive(null)}
        >
          {({ finish }) => (
            <div className="flex min-w-0 flex-col gap-4">
              <KnowledgeImage
                versionId={active.versionId}
                name={active.name}
                alt={imgAlt(active)}
                className="max-h-[60vh] w-full rounded-card border border-line object-contain"
              />
              <div className="flex min-w-0 flex-wrap items-center gap-3 text-xs text-muted-foreground">
                {active.page !== null && <span>第 {active.page} 页</span>}
                <span>{active.mimeType}</span>
                <span>{formatRelative(active.createdAt)}</span>
              </div>
              {active.caption && <p className="text-sm text-fg">{active.caption}</p>}
              {active.ocrText && (
                <div className="flex min-w-0 flex-col gap-1">
                  <span className="text-xs font-medium text-fg">OCR 文本</span>
                  <p className="max-h-48 overflow-y-auto break-words whitespace-pre-wrap text-sm text-muted-foreground">
                    {active.ocrText}
                  </p>
                </div>
              )}
              {onOpenDocument && (
                <div className="flex justify-end">
                  <Button
                    onClick={() =>
                      finish(() => {
                        setActive(null);
                        onOpenDocument(active.documentId);
                      })
                    }
                  >
                    查看文档
                  </Button>
                </div>
              )}
            </div>
          )}
        </ModalDialog>
      )}
    </div>
  );
}
