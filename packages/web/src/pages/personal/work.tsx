import type { ConversationSummary } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { FileText, MessagesSquare } from 'lucide-react';
import { CursorListFooter } from '../../components/cursor-list-footer.js';
import { FilterSelect } from '../../components/filter-select.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import {
  Page,
  PageBody,
  PageHeader,
  PageNote,
  PageToolbar,
  PageTopbar,
} from '../../components/page.js';
import { SearchInput } from '../../components/search-input.js';
import { type EmptyFilterChip, EmptyState } from '../../components/states.js';
import { Button, buttonVariants } from '../../components/ui/button.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs.js';
import { can } from '../../lib/access.js';
import { formatBytes, formatDateTime } from '../../lib/format.js';
import {
  meQuery,
  usePersonalWorkConversations,
  usePersonalWorkOutputs,
} from '../../lib/queries.js';
import { useOptimisticValue } from '../../lib/use-optimistic-value.js';

type WorkTab = 'conversations' | 'outputs';
type ConversationSource = 'all' | 'manual' | 'scheduled';

const WORK_TABS = [
  { value: 'conversations', label: '会话' },
  { value: 'outputs', label: '成果' },
] as const;

const CONVERSATION_SOURCE_OPTIONS = [
  { value: 'all', label: '全部' },
  { value: 'manual', label: '手动对话' },
  { value: 'scheduled', label: '定时任务' },
] as const;

const isScheduledConversation = (c: ConversationSummary) => /^定时[:：]\s*/.test(c.title.trim());

export function PersonalWorkPage() {
  const me = useQuery(meQuery);
  const search = useSearch({ from: '/_shell/personal/work' });
  const navigate = useNavigate({ from: '/personal/work' });
  const tab: WorkTab = search.tab ?? 'conversations';
  const [optimisticTab, commitTab] = useOptimisticValue(tab);
  const query = search.q ?? '';
  const source: ConversationSource = search.source ?? 'all';
  const canReadConversations = can(me.data, 'conversations.read');
  const conversations = usePersonalWorkConversations(
    canReadConversations && tab === 'conversations',
  );
  const outputs = usePersonalWorkOutputs(canReadConversations && tab === 'outputs');

  const normalizedQuery = query.trim().toLowerCase();
  const filteredConversations = (conversations.data ?? []).filter((c) => {
    if (source === 'scheduled' && !isScheduledConversation(c)) return false;
    if (source === 'manual' && isScheduledConversation(c)) return false;
    if (normalizedQuery === '') return true;
    return (
      (c.title || '未命名会话').toLowerCase().includes(normalizedQuery) ||
      c.agentName.toLowerCase().includes(normalizedQuery)
    );
  });
  const filteredOutputs = (outputs.data?.items ?? []).filter(
    (item) =>
      normalizedQuery === '' ||
      item.path.toLowerCase().includes(normalizedQuery) ||
      item.conversationTitle.toLowerCase().includes(normalizedQuery),
  );

  if (me.data !== undefined && !canReadConversations) {
    return (
      <Page>
        <PageTopbar>
          <PageHeader title="会话与成果" />
        </PageTopbar>
        <PageBody>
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
        </PageBody>
      </Page>
    );
  }

  const queryFilter: EmptyFilterChip[] = query.trim()
    ? [
        {
          key: 'q',
          label: '关键词',
          value: query.trim(),
          onRemove: () =>
            void navigate({
              to: '/personal/work',
              search: (current) => ({ ...current, q: undefined }),
              replace: true,
            }),
        },
      ]
    : [];

  const convFilters: EmptyFilterChip[] = [
    ...queryFilter,
    ...(source !== 'all'
      ? [
          {
            key: 'source',
            label: '来源',
            value: CONVERSATION_SOURCE_OPTIONS.find((o) => o.value === source)?.label ?? source,
            onRemove: () =>
              void navigate({
                to: '/personal/work',
                search: (current) => ({ ...current, source: undefined }),
              }),
          },
        ]
      : []),
  ];

  return (
    <Page>
      <Tabs
        value={optimisticTab}
        onValueChange={(next, details) => {
          if (next === optimisticTab || !WORK_TABS.some((item) => item.value === next)) {
            details.cancel();
            return;
          }
          commitTab(next as WorkTab, () =>
            navigate({
              to: '/personal/work',
              search: next === 'conversations' ? {} : { tab: next as WorkTab },
            }),
          );
        }}
        className="min-h-0 flex-1 gap-4"
      >
        <PageTopbar>
          <PageHeader title="会话与成果" />
          <PageToolbar>
            <TabsList variant="line" aria-label="切换会话与成果">
              {WORK_TABS.map((item) => (
                <TabsTrigger key={item.value} value={item.value}>
                  {item.label}
                </TabsTrigger>
              ))}
            </TabsList>
            <SearchInput
              label={tab === 'conversations' ? '搜索会话' : '搜索成果'}
              placeholder={tab === 'conversations' ? '搜索标题或专家…' : '搜索文件名或来源会话…'}
              value={query}
              onChange={(next) =>
                void navigate({
                  to: '/personal/work',
                  search: (current) => ({ ...current, q: next || undefined }),
                  replace: true,
                })
              }
              className="w-56 min-w-0"
            />
            {tab === 'conversations' ? (
              <FilterSelect
                value={source}
                onValueChange={(next) =>
                  void navigate({
                    to: '/personal/work',
                    search: (current) => ({
                      ...current,
                      source: next === 'all' ? undefined : (next as 'manual' | 'scheduled'),
                    }),
                  })
                }
                options={CONVERSATION_SOURCE_OPTIONS}
                label="按来源筛选会话"
                className="w-full sm:w-36"
              />
            ) : null}
            <div className="ml-auto flex items-center gap-3">
              {tab === 'conversations' && conversations.data ? (
                <p role="status" className="text-xs text-muted-foreground">
                  {conversations.hasNextPage
                    ? `已加载 ${filteredConversations.length} 条会话`
                    : `共 ${filteredConversations.length} 条会话`}
                </p>
              ) : null}
              {tab === 'outputs' && outputs.data ? (
                <p role="status" className="text-xs text-muted-foreground">
                  共 {filteredOutputs.length} 份成果
                </p>
              ) : null}
            </div>
          </PageToolbar>
        </PageTopbar>

        <PageBody>
          <TabsContent value="conversations" className="min-w-0">
            {tab === 'conversations' ? (
              <>
                <ListStateBoundary
                  isLoading={conversations.isPending}
                  loadingRows={3}
                  loadingLayout="list"
                  error={conversations.data === undefined ? conversations.error : undefined}
                  refreshError={
                    conversations.data !== undefined && conversations.isError
                      ? conversations.error
                      : undefined
                  }
                  onRetry={() => void conversations.refetch()}
                  isEmpty={filteredConversations.length === 0}
                  isFiltered={(conversations.data?.length ?? 0) > 0}
                  activeFilters={convFilters}
                  onClearFilters={() => void navigate({ to: '/personal/work', search: {} })}
                  empty={{
                    specimen: 'channels',
                    title: '还没有对话记录',
                    description: '与专家发起对话后会显示在这里。',
                    action: (
                      <Link to="/chat" className={buttonVariants({ size: 'sm' })}>
                        开始对话
                      </Link>
                    ),
                  }}
                  filteredEmpty={{
                    title: '没有匹配的会话',
                    description: '调整关键词或来源筛选后重试。',
                  }}
                >
                  <ul>
                    {filteredConversations.map((c) => (
                      <li key={c.id}>
                        <Link
                          to="/chat"
                          search={{ conversation: c.id }}
                          className="flex items-center gap-3 border-b border-line py-3 text-sm text-fg transition-colors duration-150 ease-out-soft last:border-b-0 hover:bg-hover"
                        >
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
                    ))}
                  </ul>
                </ListStateBoundary>
                <CursorListFooter query={conversations} className="pt-2" />
              </>
            ) : null}
          </TabsContent>

          <TabsContent value="outputs" className="min-w-0">
            {tab === 'outputs' ? (
              <>
                <ListStateBoundary
                  isLoading={outputs.isPending}
                  loadingRows={3}
                  loadingLayout="list"
                  error={outputs.data === undefined ? outputs.error : undefined}
                  refreshError={
                    outputs.data !== undefined && outputs.isError ? outputs.error : undefined
                  }
                  onRetry={() => void outputs.refetch()}
                  isEmpty={filteredOutputs.length === 0}
                  isFiltered={(outputs.data?.items.length ?? 0) > 0}
                  activeFilters={queryFilter}
                  empty={{
                    specimen: 'outputs',
                    title: '还没有已发布的成果',
                    description: '专家在会话中发布文件后会显示在这里。',
                    action: (
                      <Link to="/chat" className={buttonVariants({ size: 'sm' })}>
                        开始对话
                      </Link>
                    ),
                  }}
                  filteredEmpty={{
                    title: '没有匹配的成果文件',
                    description: '更换文件名或来源会话关键词后重试。',
                    action: (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() =>
                          void navigate({ to: '/personal/work', search: { tab: 'outputs' } })
                        }
                      >
                        清除搜索
                      </Button>
                    ),
                  }}
                >
                  <ul>
                    {filteredOutputs.map((item) => (
                      <li key={`${item.conversationId}:${item.runId}:${item.path}`}>
                        <Link
                          to="/chat"
                          search={{
                            conversation: item.conversationId,
                            outputRun: item.runId,
                            outputPath: item.path,
                          }}
                          className="flex items-center gap-3 border-b border-line py-3 text-sm text-fg transition-colors duration-150 ease-out-soft last:border-b-0 hover:bg-hover"
                        >
                          <FileText
                            aria-hidden="true"
                            className="size-4 shrink-0 text-muted-foreground"
                          />
                          <span className="flex min-w-0 flex-1 flex-col">
                            <span className="truncate" title={item.path}>
                              {item.path}
                            </span>
                            <span className="truncate text-xs text-muted-foreground">
                              {`${item.conversationTitle} · ${formatBytes(item.size)}`}
                            </span>
                          </span>
                          <span className="shrink-0 text-xs text-muted-foreground">
                            {formatDateTime(item.createdAt)}
                          </span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                </ListStateBoundary>
                {outputs.data?.truncated ? <PageNote title="仅显示部分成果" /> : null}
              </>
            ) : null}
          </TabsContent>
        </PageBody>
      </Tabs>
    </Page>
  );
}
