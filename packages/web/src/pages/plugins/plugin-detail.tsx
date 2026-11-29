import { readPluginMarkdown } from '@agentport/core/plugin-display';
import type { PluginFileInput, PluginWithAgentCount } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import {
  Bot,
  ChevronRight,
  Download,
  EllipsisVertical,
  Package,
  PackageOpen,
  Plug,
  Puzzle,
  Terminal,
  Workflow,
  Wrench,
} from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { BackLink } from '../../components/back-link.js';
import {
  Page,
  PageBody,
  PageHeader,
  PageNote,
  PageSection,
  PageTopbar,
} from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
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
import { cn } from '../../lib/cn.js';
import { formatDate } from '../../lib/format.js';
import { meQuery, usePlugin } from '../../lib/queries.js';
import {
  defaultPluginFile,
  PluginDocument,
  PluginFilesSection,
  type PluginViewMode,
  pluginFileTitle,
  rootReadme,
} from './plugin-files.js';

type Tab = 'intro' | 'content';
const DETAIL_COLUMN = 'mx-auto w-full max-w-[960px]';

interface DetailSearch {
  tab: Tab;
  file?: string | undefined;
  mode?: PluginViewMode | undefined;
}

const parseJsonObject = (content: string | undefined) => {
  if (content === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(content);
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};

const mcpServerNames = (servers: unknown) =>
  servers !== null && typeof servers === 'object' && !Array.isArray(servers)
    ? Object.keys(servers)
    : [];

function readmeForPage(file: PluginFileInput, name: string): PluginFileInput {
  const parsed = readPluginMarkdown(file.content, pluginFileTitle(file.path));
  if (parsed.issue !== undefined) return file;
  const opening = /^(?:[ \t]*\r?\n)*[ \t]{0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*(?:\r?\n|$)/.exec(
    parsed.body,
  );
  return opening?.[1]?.trim() === name
    ? { ...file, content: parsed.body.slice(opening[0].length) }
    : file;
}

function PluginOverview({
  plugin,
  onOpenFile,
}: {
  plugin: PluginWithAgentCount;
  onOpenFile: (path: string) => void;
}) {
  const { capabilities, files } = plugin;
  const description = plugin.description.trim();

  const capabilityGroups = useMemo(() => {
    const markdownRows = (names: string[], pathOf: (n: string) => string) =>
      names.map((name) => {
        const item = files.find((f) => f.path === pathOf(name));
        return {
          name,
          path: item?.path,
          description: item && readPluginMarkdown(item.content, name).description,
        };
      });
    const commands = files
      .filter((item) => /^commands\/[^/]+\.md$/i.test(item.path))
      .map((item) => {
        const name = pluginFileTitle(item.path);
        const parsed = readPluginMarkdown(item.content, name);
        const heading = /^[ \t]{0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/m
          .exec(parsed.body)?.[1]
          ?.trim();
        return { name, path: item.path, description: parsed.description || heading };
      });
    const manifestFile = files.find((f) => f.path === '.claude-plugin/plugin.json');
    const manifest = parseJsonObject(manifestFile?.content);
    const hooksFile = files.find((f) => f.path === 'hooks/hooks.json');
    const hooks = [
      ...(hooksFile ? [{ name: 'hooks.json', path: hooksFile.path, description: '钩子配置' }] : []),
      ...(manifest?.hooks !== undefined
        ? [{ name: 'plugin.json', path: manifestFile?.path, description: '内联钩子' }]
        : []),
    ];
    if (capabilities.hasHooks && hooks.length === 0)
      hooks.push({ name: '钩子', path: undefined, description: '钩子配置' });
    const mcpFile = files.find((f) => f.path === '.mcp.json');
    const mcp = parseJsonObject(mcpFile?.content);
    const mcpServers = mcpServerNames(mcp?.mcpServers ?? mcp);
    const inlineMcpServers = mcpServerNames(manifest?.mcpServers);
    return [
      {
        title: '技能',
        icon: Wrench,
        rows: markdownRows(capabilities.skills, (n) => `skills/${n}/SKILL.md`),
      },
      { title: '命令', icon: Terminal, rows: commands },
      {
        title: '代理',
        icon: Bot,
        rows: markdownRows(capabilities.agents, (n) => `agents/${n}.md`),
      },
      { title: '钩子', icon: Workflow, rows: hooks },
      {
        title: 'MCP',
        icon: Plug,
        rows: capabilities.mcpServers.map((name) => ({
          name,
          path: mcpServers.includes(name)
            ? mcpFile?.path
            : inlineMcpServers.includes(name)
              ? manifestFile?.path
              : undefined,
          description: 'MCP 服务',
        })),
      },
    ].filter((group) => group.rows.length > 0);
  }, [capabilities, files]);

  const executableCount = files.filter((item) => item.executable).length;
  const mcpCount = capabilities.mcpServers.length;
  const readme = rootReadme(files);
  const metaSections = [
    {
      title: '包含',
      rows: [
        ...capabilityGroups.map(({ title, rows }) => ({ label: title, value: rows.length })),
        { label: '文件', value: files.length },
        { label: '关联专家', value: plugin.agentCount },
      ],
    },
    {
      title: '来源',
      rows: [
        plugin.sourceId
          ? { label: '市场来源', value: plugin.sourceId }
          : { label: '导入方式', value: '本地 ZIP 导入' },
        { label: '运行时名', value: plugin.runtimeName, mono: true },
      ],
    },
    {
      title: '版本',
      rows: [
        { label: '版本号', value: plugin.version || '未标注' },
        { label: '更新于', value: formatDate(plugin.updatedAt) },
        { label: '导入于', value: formatDate(plugin.createdAt) },
      ],
    },
    { title: '标识', rows: [{ label: 'slug', value: plugin.slug, mono: true }] },
  ];

  return (
    <div className="grid grid-cols-1 items-start gap-10 pb-4 @4xl:grid-cols-[minmax(0,1fr)_280px]">
      <div className="flex min-w-0 flex-col gap-6">
        {description ? (
          <p className="max-w-[68ch] whitespace-pre-wrap break-words text-sm">{description}</p>
        ) : null}
        {capabilityGroups.length > 0 ? (
          capabilityGroups.map(({ title, icon: Icon, rows }) => (
            <PageSection key={title} title={title} divided={false} className="gap-2">
              <ul className="divide-y overflow-hidden rounded-lg border">
                {rows.map(({ name, description: summary, path }) => {
                  const Row = path === undefined ? 'div' : 'button';
                  return (
                    <li key={path === undefined ? name : `${name}:${path}`}>
                      <Row
                        {...(path === undefined
                          ? {}
                          : { type: 'button' as const, onClick: () => onOpenFile(path) })}
                        className={cn(
                          'grid min-h-11 w-full min-w-0 grid-cols-[auto_minmax(0,150px)_minmax(0,1fr)_auto] items-center gap-2 px-3 py-2 text-left',
                          path !== undefined &&
                            'transition-colors duration-150 ease-out-soft hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
                        )}
                      >
                        <Icon className="size-4" aria-hidden="true" />
                        <span className="truncate font-medium" title={name}>
                          {name}
                        </span>
                        <span className="truncate text-muted-foreground" title={summary}>
                          {summary}
                        </span>
                        <ChevronRight
                          className={
                            path === undefined ? 'invisible size-4' : 'size-4 text-muted-foreground'
                          }
                          aria-hidden="true"
                        />
                      </Row>
                    </li>
                  );
                })}
              </ul>
            </PageSection>
          ))
        ) : (
          <EmptyState
            variant="idle"
            scale="inline"
            icon={<PackageOpen aria-hidden="true" />}
            title="未在此插件中检测到能力清单"
            description="未包含技能、命令、代理、钩子或 MCP 配置。"
          />
        )}
        {readme ? (
          <PageSection title="说明" divided={false}>
            <PluginDocument
              file={readmeForPage(readme, plugin.name)}
              mode="read"
              files={files}
              onSelectFile={onOpenFile}
            />
          </PageSection>
        ) : null}
      </div>
      <aside aria-label="插件信息" className="flex min-w-0 max-w-[320px] flex-col gap-6">
        {metaSections.map((section) => (
          <PageSection
            key={section.title}
            title={section.title}
            titleClassName="text-xs font-normal text-muted-foreground"
            divided={false}
            className="gap-2"
          >
            <RecordRows rows={section.rows} />
          </PageSection>
        ))}
        {capabilities.hasHooks || executableCount > 0 || mcpCount > 0 ? (
          <PageSection
            title="运行影响"
            titleClassName="text-xs font-normal text-muted-foreground"
            divided={false}
            className="gap-2"
          >
            <div className="flex flex-wrap gap-2">
              {capabilities.hasHooks ? <Badge>包含钩子</Badge> : null}
              {executableCount > 0 ? <Badge>可执行文件 {executableCount} 个</Badge> : null}
              {mcpCount > 0 ? <Badge>MCP {mcpCount} 个</Badge> : null}
            </div>
          </PageSection>
        ) : null}
      </aside>
    </div>
  );
}

export function PluginDetailPage() {
  const { pluginId } = useParams({ from: '/_shell/plugins/$pluginId' });
  const search = useSearch({ from: '/_shell/plugins/$pluginId' });
  const plugin = usePlugin(pluginId);
  const navigate = useNavigate();
  const me = useQuery(meQuery);
  const filesTab = useRef<HTMLButtonElement>(null);
  const files = plugin.data?.files ?? [];
  const hasFiles = files.length > 0;
  const activeTab: Tab = hasFiles ? (search.tab ?? 'intro') : 'intro';
  const [introVisited, setIntroVisited] = useState(activeTab === 'intro');
  if (activeTab === 'intro' && !introVisited) setIntroVisited(true);
  const [contentVisited, setContentVisited] = useState(activeTab === 'content');
  if (activeTab === 'content' && !contentVisited) setContentVisited(true);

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

  const current = plugin.data;
  const canExport = can(me.data, 'plugins.export');
  const go = ({ tab, file, mode }: DetailSearch) =>
    void navigate({
      to: '/plugins/$pluginId',
      params: { pluginId },
      search: {
        tab,
        ...(file === undefined ? {} : { file }),
        ...(mode === undefined ? {} : { mode }),
      },
      resetScroll: false,
    });
  const selectFile = (path: string) => go({ tab: 'content', file: path });
  const openFileFromOverview = (path: string) => {
    filesTab.current?.focus();
    selectFile(path);
  };
  const selectMode = (next: PluginViewMode) => {
    const path = files.find((i) => i.path === search.file)?.path ?? defaultPluginFile(files)?.path;
    if (path !== undefined) go({ tab: 'content', file: path, mode: next });
  };
  const description = current.description.trim();
  const subtitle = description ? `${current.slug} · ${description}` : current.slug;

  return (
    <Page>
      <Tabs<Tab>
        value={activeTab}
        onValueChange={(next) =>
          go(
            next === 'intro'
              ? { tab: 'intro', file: search.file, mode: search.mode }
              : {
                  tab: 'content',
                  file: search.file ?? defaultPluginFile(files)?.path,
                  mode: search.mode,
                },
          )
        }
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
            title={current.name}
            eyebrow={current.version ? <Badge variant="outline">{current.version}</Badge> : null}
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
                    <DropdownMenuItem render={<a href={`/api/plugins/${current.id}/export`} />}>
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
          {plugin.isRefetchError ? (
            <PageNote
              tone="danger"
              title="刷新失败，已保留加载的内容"
              description={errorMessage(plugin.error)}
              action={
                <Button variant="outline" size="sm" onClick={() => void plugin.refetch()}>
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
              <PluginOverview plugin={current} onOpenFile={openFileFromOverview} />
            ) : null}
          </TabsContent>
          {hasFiles ? (
            <TabsContent value="content" keepMounted className="min-h-0 flex-1 overflow-hidden">
              {contentVisited ? (
                <PluginFilesSection
                  files={files}
                  file={search.file}
                  mode={search.mode ?? 'read'}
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
