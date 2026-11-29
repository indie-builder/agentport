import type { PluginWithAgentCount } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { Download, EllipsisVertical, Package, Puzzle } from 'lucide-react';
import { useRef, useState } from 'react';
import { BackLink } from '../../components/back-link.js';
import { Page, PageBody, PageHeader, PageNote, PageTopbar } from '../../components/page.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/states.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs.js';
import { can } from '../../lib/access.js';
import { ApiError, errorMessage } from '../../lib/api.js';
import { meQuery, usePlugin } from '../../lib/queries.js';
import {
  defaultPluginFile,
  PluginFilesSection,
  type PluginViewMode,
} from './plugin-files-section.js';
import { PluginOverview } from './plugin-overview.js';

type Tab = 'intro' | 'content';
const DETAIL_COLUMN = 'mx-auto w-full max-w-[960px]';

interface DetailSearch {
  tab: Tab;
  file?: string | undefined;
  mode?: PluginViewMode | undefined;
}

function detailSearch({ tab, file, mode }: DetailSearch): DetailSearch {
  return { tab, ...(file === undefined ? {} : { file }), ...(mode === undefined ? {} : { mode }) };
}

export function PluginDetailPage() {
  const { pluginId } = useParams({ from: '/_shell/plugins/$pluginId' });
  const search = useSearch({ from: '/_shell/plugins/$pluginId' });
  const plugin = usePlugin(pluginId);
  const navigate = useNavigate();

  if (!plugin.data) {
    const notFound = plugin.error instanceof ApiError && plugin.error.status === 404;
    return (
      <Page>
        <PageTopbar className={DETAIL_COLUMN}>
          <BackLink to="/plugins" label="返回插件列表" showLabel />
          <PageHeader title={notFound ? '插件不存在' : '插件详情'} />
        </PageTopbar>
        <PageBody className={DETAIL_COLUMN}>
          {plugin.isPending ? (
            <LoadingState rows={6} />
          ) : notFound ? (
            <EmptyState
              variant="permission"
              scale="page"
              icon={<Puzzle aria-hidden="true" />}
              title="这个插件已不存在"
              description="它可能已被卸载或删除。"
              action={
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void navigate({ to: '/plugins' })}
                >
                  返回插件列表
                </Button>
              }
            />
          ) : (
            <ErrorState error={plugin.error} onRetry={() => void plugin.refetch()} />
          )}
        </PageBody>
      </Page>
    );
  }

  return (
    <PluginDetailContent
      plugin={plugin.data}
      tab={search.tab ?? 'intro'}
      file={search.file}
      mode={search.mode}
      onNavigate={(next) => {
        void navigate({
          to: '/plugins/$pluginId',
          params: { pluginId },
          search: detailSearch(next),
          resetScroll: false,
        });
      }}
      refetchError={plugin.isRefetchError ? plugin.error : null}
      onRetry={() => void plugin.refetch()}
    />
  );
}

function PluginDetailContent({
  plugin,
  tab,
  file,
  mode,
  onNavigate,
  refetchError,
  onRetry,
}: {
  plugin: PluginWithAgentCount;
  tab: Tab;
  file: string | undefined;
  mode: PluginViewMode | undefined;
  onNavigate: (next: DetailSearch) => void;
  refetchError: unknown;
  onRetry: () => void;
}) {
  const me = useQuery(meQuery);
  const canExport = can(me.data, 'plugins.export');
  const { files } = plugin;
  const hasFiles = files.length > 0;
  const activeTab = hasFiles ? tab : 'intro';
  const filesTab = useRef<HTMLButtonElement>(null);
  const [introVisited, setIntroVisited] = useState(activeTab === 'intro');
  if (activeTab === 'intro' && !introVisited) setIntroVisited(true);
  const [contentVisited, setContentVisited] = useState(activeTab === 'content');
  if (activeTab === 'content' && !contentVisited) setContentVisited(true);

  const selectFile = (path: string): void => onNavigate({ tab: 'content', file: path });
  const openFileFromOverview = (path: string): void => {
    filesTab.current?.focus();
    selectFile(path);
  };
  const selectMode = (next: PluginViewMode): void => {
    const path = files.find((item) => item.path === file)?.path ?? defaultPluginFile(files)?.path;
    if (path !== undefined) onNavigate({ tab: 'content', file: path, mode: next });
  };
  const changeTab = (next: Tab): void => {
    if (next === 'intro') onNavigate({ tab: 'intro', file, mode });
    else onNavigate({ tab: 'content', file: file ?? defaultPluginFile(files)?.path, mode });
  };

  const description = plugin.description.trim();
  const subtitle = description ? `${plugin.slug} · ${description}` : plugin.slug;

  return (
    <Page>
      <Tabs<Tab>
        value={activeTab}
        onValueChange={changeTab}
        className="min-h-0 min-w-0 flex-1 gap-4"
      >
        <PageTopbar className={DETAIL_COLUMN}>
          <BackLink to="/plugins" label="返回插件列表" showLabel />
          <PageHeader
            leading={
              <div className="grid size-11 place-items-center rounded-lg border bg-surface text-fg">
                <Package aria-hidden="true" />
              </div>
            }
            title={plugin.name}
            eyebrow={plugin.version ? <Badge variant="outline">{plugin.version}</Badge> : null}
            subtitle={<span title={subtitle}>{subtitle}</span>}
            actions={
              canExport ? (
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button variant="ghost" size="icon" aria-label="更多操作">
                        <EllipsisVertical aria-hidden="true" />
                      </Button>
                    }
                  />
                  <DropdownMenuContent align="end" sideOffset={4} className="w-44">
                    <DropdownMenuItem render={<a href={`/api/plugins/${plugin.id}/export`} />}>
                      <Download /> 导出 ZIP
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : undefined
            }
          />
          <div className="border-b">
            <TabsList variant="line" aria-label="插件视图">
              <TabsTrigger value="intro">概览</TabsTrigger>
              {hasFiles ? (
                <TabsTrigger ref={filesTab} value="content">
                  文件{' '}
                  <span className="text-xs tabular-nums text-muted-foreground">{files.length}</span>
                </TabsTrigger>
              ) : null}
            </TabsList>
          </div>
          {refetchError ? (
            <PageNote
              tone="danger"
              title="刷新失败，已保留加载的内容"
              description={errorMessage(refetchError)}
              action={
                <Button variant="outline" size="sm" onClick={onRetry}>
                  重试
                </Button>
              }
            />
          ) : null}
        </PageTopbar>
        <PageBody className={`${DETAIL_COLUMN} gap-0 overflow-hidden`}>
          <TabsContent
            value="intro"
            keepMounted
            className="@container min-h-0 flex-1 overflow-y-auto"
          >
            {introVisited ? (
              <PluginOverview plugin={plugin} onOpenFile={openFileFromOverview} />
            ) : null}
          </TabsContent>
          {hasFiles ? (
            <TabsContent value="content" keepMounted className="min-h-0 flex-1 overflow-hidden">
              {contentVisited ? (
                <PluginFilesSection
                  files={files}
                  file={file}
                  mode={mode ?? 'read'}
                  onSelectFile={selectFile}
                  onSelectMode={selectMode}
                />
              ) : null}
            </TabsContent>
          ) : null}
        </PageBody>
      </Tabs>
    </Page>
  );
}
