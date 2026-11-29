import type { KnowledgeBase } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Copy, Users } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { MappedStatusBadge } from '../list-scaffold.js';
import { PageSection } from '../page.js';
import { EmptyState, ErrorState, LoadingState } from '../states.js';
import { Button, buttonVariants } from '../ui/button.js';
import { DuplicateBaseDialog } from './knowledge-base-dialogs.js';
import { connectedEl, jobStatusMap, jobTypeLabel } from './knowledge-shared.js';

const activityActionLabel: Record<string, string> = {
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
const activityActionName = (a: string) =>
  a.startsWith('knowledge.document.') && a.endsWith('_imported')
    ? '导入文档'
    : (activityActionLabel[a] ?? a);

function ExpertUsage({ base }: { base: KnowledgeBase }) {
  const agents = useQuery(Q.agentsQuery);
  const used: Array<{ id: string; name: string }> = [];
  let unknown = 0;
  for (const a of agents.data?.items ?? []) {
    if (!a.serverIds) unknown += 1;
    else if (a.serverIds.includes(base.serverId)) used.push({ id: a.id, name: a.name });
  }
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {agents.isPending ? <LoadingState rows={2} /> : null}
      {agents.isError ? (
        <ErrorState error={agents.error} onRetry={() => void agents.refetch()} />
      ) : null}
      {used.length > 0 ? (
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
      ) : null}
      {agents.isSuccess && used.length === 0 && unknown === 0 ? (
        <EmptyState
          variant="idle"
          scale="inline"
          icon={<Users aria-hidden="true" />}
          title="还没有专家绑定此知识库"
          description="在专家的能力配置中勾选此库即可启用检索。"
          action={
            <Link to="/agents" className={buttonVariants({ variant: 'outline', size: 'sm' })}>
              前往找专家
            </Link>
          }
        />
      ) : null}
      {unknown > 0 ? (
        <span className="text-xs text-muted-foreground">部分专家的使用关系无法确认</span>
      ) : null}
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
  const summary = Q.useKnowledgeBaseSummary(base.id);
  const activity = Q.useKnowledgeBaseActivity(base.id);
  const profiles = Q.useKnowledgeModelProfileSelections();
  const [duplicating, setDuplicating] = useState(false);
  const [duplicatedBaseId, setDuplicatedBaseId] = useState<string | null>(null);
  const copyButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (duplicating || duplicatedBaseId === null) return;
    setDuplicatedBaseId(null);
    onDuplicated(duplicatedBaseId);
  }, [duplicating, duplicatedBaseId, onDuplicated]);

  const profileName = (id: string | null) =>
    id === null
      ? '未启用'
      : profiles.isPending
        ? '加载中'
        : profiles.isError
          ? '读取失败'
          : ((profiles.data ?? []).find((p) => p.id === id)?.name ?? '已不可见');

  const image = base.settings.imageProcessing;
  const lastJob = summary.data?.lastJob ?? null;
  const emptyContent =
    summary.data !== undefined &&
    summary.data.documents === 0 &&
    summary.data.faqs === 0 &&
    summary.data.wikiPages === 0;
  const configItems: Array<[string, string, string?]> = [
    ['向量模型', profileName(base.embeddingProfileId)],
    ['重排', profileName(base.rerankProfileId)],
    ['音频转录', profileName(base.asrProfileId)],
    ['分块', `${base.settings.chunkTokens} tokens · 重叠 ${base.settings.chunkOverlap}`],
    ['Wiki 自动更新', base.settings.wikiAutoUpdate ? '已开启' : '未开启'],
    image.enabled
      ? [
          '图片处理',
          '已启用',
          [image.model, image.imageVectorEnabled ? `图片向量 ≥ ${image.imageVectorMinScore}` : null]
            .filter(Boolean)
            .join(' · '),
        ]
      : ['图片处理', '未启用'],
  ];
  const countItems = summary.data
    ? ([
        ['文档', summary.data.documents],
        ['FAQ', summary.data.faqs],
        ['Wiki', summary.data.wikiPages],
        ['来源', summary.data.sources],
        ['文件夹', summary.data.folders],
        ['标签', summary.data.tags],
      ] as const)
    : [];

  return (
    <div className="flex min-w-0 flex-col gap-6">
      {base.description ? (
        <p className="min-w-0 break-words text-sm leading-relaxed text-fg">{base.description}</p>
      ) : null}
      <PageSection
        title="配置"
        divided={false}
        actions={
          profiles.isError || canCreate ? (
            <>
              {profiles.isError ? (
                <Button variant="link" size="xs" onClick={() => void profiles.refetch()}>
                  重试
                </Button>
              ) : null}
              {canCreate ? (
                <Button
                  ref={copyButtonRef}
                  variant="outline"
                  size="sm"
                  onClick={() => setDuplicating(true)}
                >
                  <Copy data-icon="inline-start" aria-hidden="true" /> 复制知识库
                </Button>
              ) : null}
            </>
          ) : undefined
        }
      >
        <dl className="grid gap-x-8 gap-y-4 sm:grid-cols-2 xl:grid-cols-3">
          {configItems.map(([label, value, note]) => (
            <div key={label} className="flex min-w-0 flex-col gap-0.5">
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="min-w-0 break-words text-sm text-fg">{value}</dd>
              {note ? (
                <dd className="min-w-0 break-words text-xs text-muted-foreground">{note}</dd>
              ) : null}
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
        {summary.isPending ? <LoadingState rows={2} /> : null}
        {summary.isError ? (
          <ErrorState error={summary.error} onRetry={() => void summary.refetch()} />
        ) : null}
        {summary.data ? (
          <>
            <dl className="grid max-w-2xl gap-x-8 gap-y-2 sm:grid-cols-3">
              {countItems.map(([label, count]) => (
                <div key={label} className="flex min-w-0 items-baseline justify-between gap-3">
                  <dt className="text-sm text-muted-foreground">{label}</dt>
                  <dd className="shrink-0 text-sm tabular-nums text-fg">{count}</dd>
                </div>
              ))}
            </dl>
            {emptyContent ? (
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
            ) : null}
            {lastJob ? (
              <div className="flex flex-wrap items-center gap-3">
                <span className="text-sm text-fg">
                  {jobTypeLabel[lastJob.type as keyof typeof jobTypeLabel] ?? lastJob.type}
                </span>
                <MappedStatusBadge value={lastJob.status} map={jobStatusMap} />
                <span
                  className="text-xs tabular-nums text-muted-foreground"
                  title={formatDateTime(lastJob.updatedAt)}
                >
                  {formatRelative(lastJob.updatedAt)}
                </span>
              </div>
            ) : null}
          </>
        ) : null}
      </PageSection>
      {canReadAgents ? (
        <div id="knowledge-expert-usage" tabIndex={-1} className="scroll-mt-4">
          <PageSection title="使用此库的专家">
            <ExpertUsage base={base} />
          </PageSection>
        </div>
      ) : null}
      {activity.isPending || activity.isError || (activity.data && activity.data.length > 0) ? (
        <PageSection title="最近活动">
          {activity.isPending ? (
            <LoadingState rows={2} />
          ) : activity.isError ? (
            <ErrorState error={activity.error} onRetry={() => void activity.refetch()} />
          ) : (
            <ul className="flex flex-col gap-2">
              {activity.data?.map((e) => (
                <li key={e.id} className="flex min-w-0 items-baseline justify-between gap-3">
                  <span className="flex min-w-0 items-baseline gap-1.5">
                    <span className="min-w-0 truncate text-sm text-fg">
                      {activityActionName(e.action)}
                    </span>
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
          )}
        </PageSection>
      ) : null}
      {duplicating ? (
        <DuplicateBaseDialog
          base={base}
          finalFocus={() => connectedEl(copyButtonRef.current)}
          onClose={() => setDuplicating(false)}
          onDuplicated={(id) => {
            setDuplicating(false);
            setDuplicatedBaseId(id);
          }}
        />
      ) : null}
    </div>
  );
}
