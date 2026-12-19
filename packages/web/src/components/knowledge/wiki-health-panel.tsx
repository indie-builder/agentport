import type { KnowledgeWikiLintIssue } from '@agentport/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUpRight, BookOpen, Link2, RefreshCw, ShieldCheck, Sparkles } from 'lucide-react';
import { useState } from 'react';

import { cn } from '../../lib/cn.js';
import { rpc } from '../../lib/orpc.js';
import { knowledgeKeys } from '../../lib/queries.js';
import { toastError, toastSuccess } from '../../lib/toast.js';
import { PageNote } from '../page.js';
import { EmptyState, ErrorState, LoadingState } from '../states.js';
import { StatusBadge } from '../status-badge.js';
import { Button } from '../ui/button.js';

type IssueKind = KnowledgeWikiLintIssue['kind'];

const KIND_META: Record<IssueKind, { label: string; statKey: keyof StatsShape; tone: 'danger' | 'warn' | 'outline' }> =
  {
    broken_link: { label: '断链', statKey: 'brokenLinks', tone: 'danger' },
    orphan_page: { label: '孤立页', statKey: 'orphanPages', tone: 'warn' },
    stale_page: { label: '待更新', statKey: 'stalePages', tone: 'warn' },
    empty_stub: { label: '空草稿', statKey: 'emptyStubs', tone: 'outline' },
    duplicate_title: { label: '重名', statKey: 'duplicateTitles', tone: 'warn' },
  };

const SEVERITY_TONE = {
  error: 'danger',
  warning: 'warn',
  info: 'outline',
} as const;

type StatsShape = {
  totalPages: number;
  brokenLinks: number;
  orphanPages: number;
  stalePages: number;
  emptyStubs: number;
  duplicateTitles: number;
};

const KIND_ORDER: readonly IssueKind[] = ['broken_link', 'stale_page', 'orphan_page', 'empty_stub', 'duplicate_title'];

export function WikiHealthPanel({
  baseId,
  canManage,
  canExecute,
  onSelectPage,
}: {
  baseId: string;
  canManage: boolean;
  canExecute: boolean;
  onSelectPage: (pageId: string) => void;
}) {
  const queryClient = useQueryClient();
  const [filterKind, setFilterKind] = useState<'all' | IssueKind>('all');
  const [refreshingIds, setRefreshingIds] = useState<ReadonlySet<string>>(() => new Set());

  const lint = useQuery({
    queryKey: ['knowledge', 'wiki-lint', baseId],
    queryFn: ({ signal }) => rpc.knowledge.wiki.lint({ params: { baseId } }, { signal }),
    staleTime: 0,
  });

  const rebuildLinks = useMutation({
    mutationFn: () => rpc.knowledge.wiki.rebuildLinks({ params: { baseId } }),
    onSuccess: (res) => {
      const brokenNote = res.brokenLinks > 0 ? `（发现 ${res.brokenLinks} 条断链）` : '';
      toastSuccess(`已更新 ${res.updatedPages} 页，共 ${res.totalLinks} 条链接${brokenNote}`);
      void queryClient.invalidateQueries({ queryKey: ['knowledge', 'wiki-lint', baseId] });
      void queryClient.invalidateQueries({ queryKey: ['knowledge', 'wiki-graph', baseId] });
      void queryClient.invalidateQueries({ queryKey: knowledgeKeys.wikiPages(baseId) });
    },
    onError: toastError,
  });

  const triggerRefresh = async (issue: KnowledgeWikiLintIssue) => {
    setRefreshingIds((prev) => new Set(prev).add(issue.pageId));
    try {
      await rpc.knowledge.wiki.generate({ params: { pageId: issue.pageId }, body: {} });
      void queryClient.invalidateQueries({ queryKey: knowledgeKeys.jobs(baseId) });
      toastSuccess(`已提交「${issue.pageTitle}」AI 刷新任务`);
    } catch (err) {
      toastError(err);
    } finally {
      setRefreshingIds((prev) => {
        const next = new Set(prev);
        next.delete(issue.pageId);
        return next;
      });
    }
  };

  if (lint.isPending) return <LoadingState rows={4} />;
  if (lint.isError) return <ErrorState title="健康巡检失败" error={lint.error} onRetry={() => void lint.refetch()} />;

  const data = lint.data;
  if (!data) return null;

  const { stats, issues } = data;
  const filtered = filterKind === 'all' ? issues : issues.filter((i) => i.kind === filterKind);

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-base font-medium text-fg">Wiki 健康巡检</h3>
          <span className="text-xs text-muted-foreground">共扫描 {stats.totalPages} 个页面</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={lint.isFetching}
            aria-busy={lint.isFetching}
            onClick={() => void lint.refetch()}
          >
            <RefreshCw data-icon="inline-start" aria-hidden="true" />
            {lint.isFetching ? '检查中…' : '重新检查'}
          </Button>
          {canManage && (
            <Button
              variant="outline"
              size="sm"
              disabled={rebuildLinks.isPending || stats.totalPages === 0}
              aria-busy={rebuildLinks.isPending}
              onClick={() => rebuildLinks.mutate()}
            >
              <Link2 data-icon="inline-start" aria-hidden="true" />
              {rebuildLinks.isPending ? '重建中…' : '重建链接'}
            </Button>
          )}
        </div>
      </div>

      {stats.totalPages === 0 ? (
        <EmptyState
          variant="idle"
          scale="section"
          icon={<BookOpen aria-hidden="true" />}
          title="暂无 Wiki 页面，生成或新建页面后可进行健康巡检"
          description="创建或由文档生成 Wiki 页面后，此处将自动巡检断链、孤立页、待更新与重名问题。"
        />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label="按问题类型筛选">
            <button
              type="button"
              onClick={() => setFilterKind('all')}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-item border px-2.5 py-1 text-xs outline-none transition-colors duration-150 ease-out-soft focus-visible:ring-2 focus-visible:ring-ring',
                filterKind === 'all'
                  ? 'border-line-strong bg-selected font-medium text-fg'
                  : 'border-line bg-surface text-muted-foreground hover:bg-hover hover:text-fg',
              )}
            >
              全部问题
              <span className="font-mono tabular-nums">{issues.length}</span>
            </button>
            {KIND_ORDER.map((kind) => {
              const meta = KIND_META[kind];
              const count = stats[meta.statKey];
              const active = filterKind === kind;
              return (
                <button
                  key={kind}
                  type="button"
                  onClick={() => setFilterKind(active ? 'all' : kind)}
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-item border px-2.5 py-1 text-xs outline-none transition-colors duration-150 ease-out-soft focus-visible:ring-2 focus-visible:ring-ring',
                    active
                      ? 'border-line-strong bg-selected font-medium text-fg'
                      : 'border-line bg-surface text-muted-foreground hover:bg-hover hover:text-fg',
                  )}
                >
                  <span>{meta.label}</span>
                  <StatusBadge tone={count > 0 ? meta.tone : 'outline'}>
                    <span className="font-mono tabular-nums">{count}</span>
                  </StatusBadge>
                </button>
              );
            })}
          </div>

          {stats.brokenLinks > 0 && canManage && (
            <PageNote
              title={`检测到 ${stats.brokenLinks} 条断链`}
              description="可先点击「重建链接」重新解析双向链接，或打开对应页面修正链接目标。"
              action={
                <Button
                  variant="outline"
                  size="sm"
                  disabled={rebuildLinks.isPending}
                  onClick={() => rebuildLinks.mutate()}
                >
                  重建链接
                </Button>
              }
            />
          )}

          {issues.length === 0 ? (
            <EmptyState
              variant="clear"
              scale="section"
              icon={<ShieldCheck aria-hidden="true" />}
              title="Wiki 健康状况良好"
              description={`已检查 ${stats.totalPages} 个页面，未发现断链、孤立页、待更新或重名问题。`}
            />
          ) : filtered.length === 0 ? (
            <EmptyState
              variant="filter"
              scale="section"
              title={`没有「${KIND_META[filterKind as IssueKind].label}」类型的问题`}
              action={
                <Button variant="outline" size="sm" onClick={() => setFilterKind('all')}>
                  查看全部问题
                </Button>
              }
            />
          ) : (
            <ul className="divide-y divide-line rounded-card border border-line bg-surface">
              {filtered.map((issue, idx) => {
                const meta = KIND_META[issue.kind];
                const isRefreshing = refreshingIds.has(issue.pageId);
                return (
                  <li
                    key={`${issue.kind}:${issue.pageId}:${issue.targetSlug ?? idx}`}
                    className="flex flex-wrap items-start justify-between gap-3 px-4 py-3"
                  >
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <StatusBadge tone={SEVERITY_TONE[issue.severity]}>{meta.label}</StatusBadge>
                        <button
                          type="button"
                          onClick={() => onSelectPage(issue.pageId)}
                          className="min-w-0 truncate text-left text-sm font-medium text-fg underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          {issue.pageTitle}
                        </button>
                        <span className="truncate font-mono text-2xs text-muted-foreground">/{issue.pageSlug}</span>
                        {issue.targetSlug && (
                          <span className="rounded-tag bg-sunken px-1.5 py-0.5 font-mono text-2xs text-danger">
                            → {issue.targetSlug}
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-muted-foreground">{issue.message}</p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {issue.kind === 'stale_page' && canExecute && (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={isRefreshing}
                          aria-busy={isRefreshing}
                          onClick={() => void triggerRefresh(issue)}
                        >
                          <Sparkles data-icon="inline-start" aria-hidden="true" />
                          {isRefreshing ? '提交中…' : 'AI 刷新'}
                        </Button>
                      )}
                      <Button variant="ghost" size="sm" onClick={() => onSelectPage(issue.pageId)}>
                        打开页面
                        <ArrowUpRight data-icon="inline-end" aria-hidden="true" />
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
