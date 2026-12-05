import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { FileText, MessagesSquare } from 'lucide-react';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { FilterSelect } from '../../components/filter-select.js';
import * as P from '../../components/page.js';
import { SearchInput } from '../../components/search-input.js';
import {
  type EmptyFilterChip,
  EmptyState,
  ErrorState,
  LoadingState,
} from '../../components/states.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import * as T from '../../components/ui/tabs.js';
import { can } from '../../lib/access.js';
import { formatBytes, formatDateTime } from '../../lib/format.js';
import * as Q from '../../lib/queries.js';
import { useOptimisticValue } from '../../lib/use-optimistic-value.js';

type WorkTab = 'conversations' | 'outputs';
const TABS = [
  { value: 'conversations', label: '会话' },
  { value: 'outputs', label: '成果' },
] as const;
const SOURCES = [
  { value: 'all', label: '全部' },
  { value: 'manual', label: '手动对话' },
  { value: 'scheduled', label: '定时任务' },
] as const;
const ROW =
  'flex items-center gap-3 border-b border-line py-3 text-sm text-fg transition-colors duration-150 ease-out-soft last:border-b-0 hover:bg-hover';
const isSched = (t: string) => /^定时[:：]\s*/.test(t.trim());

export function PersonalWorkPage() {
  const me = useQuery(Q.meQuery);
  const s = useSearch({ from: '/_shell/personal/work' });
  const nav = useNavigate({ from: '/personal/work' });
  const tab: WorkTab = s.tab ?? 'conversations';
  const [optTab, commitTab] = useOptimisticValue(tab);
  const query = s.q ?? '';
  const source = s.source ?? 'all';
  const canRead = can(me.data, 'conversations.read');
  const conv = Q.usePersonalWorkConversations(canRead && tab === 'conversations');
  const out = Q.usePersonalWorkOutputs(canRead && tab === 'outputs');
  const q = query.trim().toLowerCase();
  const isConv = tab === 'conversations';
  const patch = (p: Record<string, unknown>, replace = false) =>
    void nav({ to: '/personal/work', search: (c) => ({ ...c, ...p }), replace });

  if (me.data !== undefined && !canRead) {
    return (
      <P.Page>
        <P.PageTopbar>
          <P.PageHeader title="会话与成果" />
        </P.PageTopbar>
        <P.PageBody>
          <EmptyState
            variant="permission"
            scale="page"
            title="无法查看会话与成果"
            description="当前账号缺少 conversations.read 权限。"
            action={
              <Button variant="outline" size="sm" onClick={() => void me.refetch()}>
                刷新权限
              </Button>
            }
          />
        </P.PageBody>
      </P.Page>
    );
  }

  const convItems = (conv.data ?? []).filter(
    (c) =>
      (source === 'all' || (source === 'scheduled') === isSched(c.title)) &&
      (!q ||
        (c.title || '未命名会话').toLowerCase().includes(q) ||
        c.agentName.toLowerCase().includes(q)),
  );
  const outItems = (out.data?.items ?? []).filter(
    (o) => !q || o.path.toLowerCase().includes(q) || o.conversationTitle.toLowerCase().includes(q),
  );

  const active = isConv ? conv : out;
  const rawCount = isConv ? (conv.data?.length ?? 0) : (out.data?.items.length ?? 0);
  const filteredCount = isConv ? convItems.length : outItems.length;
  const chips: EmptyFilterChip[] = [];
  if (query.trim())
    chips.push({
      key: 'q',
      label: '关键词',
      value: query.trim(),
      onRemove: () => patch({ q: undefined }, true),
    });
  if (isConv && source !== 'all')
    chips.push({
      key: 'source',
      label: '来源',
      value: SOURCES.find((o) => o.value === source)?.label ?? source,
      onRemove: () => patch({ source: undefined }),
    });

  const statusText = isConv
    ? conv.data && `${conv.hasNextPage ? '已加载' : '共'} ${convItems.length} 条会话`
    : out.data && `共 ${outItems.length} 份成果`;

  return (
    <P.Page>
      <T.Tabs
        value={optTab}
        onValueChange={(next, d) => {
          if (next === optTab || !TABS.some((t) => t.value === next)) return d.cancel();
          commitTab(next as WorkTab, () =>
            nav({
              to: '/personal/work',
              search: next === 'conversations' ? {} : { tab: next as WorkTab },
            }),
          );
        }}
        className="min-h-0 flex-1 gap-4"
      >
        <P.PageTopbar>
          <P.PageHeader title="会话与成果" />
          <P.PageToolbar>
            <T.TabsList variant="line" aria-label="切换会话与成果">
              {TABS.map((t) => (
                <T.TabsTrigger key={t.value} value={t.value}>
                  {t.label}
                </T.TabsTrigger>
              ))}
            </T.TabsList>
            <SearchInput
              label={isConv ? '搜索会话' : '搜索成果'}
              placeholder={isConv ? '搜索标题或专家…' : '搜索文件名或来源会话…'}
              value={query}
              onChange={(v) => patch({ q: v || undefined }, true)}
              className="w-56 min-w-0"
            />
            {isConv && (
              <FilterSelect
                value={source}
                onValueChange={(v) => patch({ source: v === 'all' ? undefined : v })}
                options={SOURCES}
                label="按来源筛选会话"
                className="w-full sm:w-36"
              />
            )}
            {statusText && (
              <p role="status" className="ml-auto text-xs text-muted-foreground">
                {statusText}
              </p>
            )}
          </P.PageToolbar>
        </P.PageTopbar>
        <P.PageBody>
          <T.TabsContent value={tab} className="min-w-0">
            {active.isPending && <LoadingState rows={3} layout="list" />}
            {active.isError && (
              <ErrorState error={active.error} onRetry={() => void active.refetch()} />
            )}
            {active.data && rawCount === 0 && (
              <EmptyState
                variant="stage"
                scale="section"
                specimen={isConv ? 'channels' : 'outputs'}
                title={isConv ? '还没有对话记录' : '还没有已发布的成果'}
                description={
                  isConv ? '与专家发起对话后会显示在这里。' : '专家在会话中发布文件后会显示在这里。'
                }
                action={
                  <Link to="/chat" className={buttonVariants({ size: 'sm' })}>
                    开始对话
                  </Link>
                }
              />
            )}
            {active.data && rawCount > 0 && filteredCount === 0 && (
              <EmptyState
                variant="filter"
                scale="section"
                title={isConv ? '没有匹配的会话' : '没有匹配的成果文件'}
                description={
                  isConv ? '调整关键词或来源筛选后重试。' : '更换文件名或来源会话关键词后重试。'
                }
                activeFilters={chips}
                action={
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      void nav({ to: '/personal/work', search: isConv ? {} : { tab: 'outputs' } })
                    }
                  >
                    {isConv ? '清除全部筛选' : '清除搜索'}
                  </Button>
                }
              />
            )}
            {filteredCount > 0 && (
              <ul>
                {isConv
                  ? convItems.map((c) => (
                      <li key={c.id}>
                        <Link to="/chat" search={{ conversation: c.id }} className={ROW}>
                          <MessagesSquare
                            aria-hidden="true"
                            className="size-4 shrink-0 text-muted-foreground"
                          />
                          <span className="min-w-0 flex-1 truncate">{c.title || '未命名会话'}</span>
                          <span className="shrink-0 text-xs text-muted-foreground">
                            {c.agentName}
                          </span>
                          <span className="shrink-0 text-xs text-muted-foreground">
                            {formatDateTime(c.updatedAt)}
                          </span>
                        </Link>
                      </li>
                    ))
                  : outItems.map((o) => (
                      <li key={`${o.conversationId}:${o.runId}:${o.path}`}>
                        <Link
                          to="/chat"
                          search={{
                            conversation: o.conversationId,
                            outputRun: o.runId,
                            outputPath: o.path,
                          }}
                          className={ROW}
                        >
                          <FileText
                            aria-hidden="true"
                            className="size-4 shrink-0 text-muted-foreground"
                          />
                          <span className="flex min-w-0 flex-1 flex-col">
                            <span className="truncate" title={o.path}>
                              {o.path}
                            </span>
                            <span className="truncate text-xs text-muted-foreground">{`${o.conversationTitle} · ${formatBytes(o.size)}`}</span>
                          </span>
                          <span className="shrink-0 text-xs text-muted-foreground">
                            {formatDateTime(o.createdAt)}
                          </span>
                        </Link>
                      </li>
                    ))}
              </ul>
            )}
            {isConv && <CursorListFooter query={conv} className="pt-2" />}
            {!isConv && out.data?.truncated && <P.PageNote title="仅显示部分成果" />}
          </T.TabsContent>
        </P.PageBody>
      </T.Tabs>
    </P.Page>
  );
}
