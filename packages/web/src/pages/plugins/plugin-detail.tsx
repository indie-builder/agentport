import { readPluginMarkdown } from '@agentport/core/plugin-display';
import type { PluginWithAgentCount } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import * as I from 'lucide-react';
import { type ReactNode, useMemo, useRef, useState } from 'react';

import { BackLink } from '../../components/back-link.js';
import * as P from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import * as ST from '../../components/states.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import * as DM from '../../components/ui/dropdown-menu.js';
import * as T from '../../components/ui/tabs.js';
import { can } from '../../lib/access.js';
import { ApiError, errorMessage } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { formatDate } from '../../lib/format.js';
import { meQuery, usePlugin } from '../../lib/queries.js';
import {
  defaultFile,
  fileTitle,
  idleState,
  type Mode,
  PluginContent,
  PluginDoc,
  readmeForPage,
  rootReadme,
} from './plugin-content.js';

type Tab = 'intro' | 'content';

const COL = 'mx-auto w-full max-w-[960px]';

const parseJson = (s?: string) => {
  try {
    const v: unknown = s ? JSON.parse(s) : undefined;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
};
const keysOf = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v) : []);

export function PluginDetailPage() {
  const { pluginId } = useParams({ from: '/_shell/plugins/$pluginId' });
  const search = useSearch({ from: '/_shell/plugins/$pluginId' });
  const plugin = usePlugin(pluginId);
  const navigate = useNavigate();

  if (!plugin.data) {
    const notFound = plugin.error instanceof ApiError && plugin.error.status === 404;
    return (
      <P.Page>
        <P.PageTopbar className={COL}>
          <BackLink to="/plugins" label="返回插件列表" showLabel />
          <P.PageHeader title={notFound ? '插件不存在' : '插件详情'} />
        </P.PageTopbar>
        <P.PageBody className={COL}>
          {plugin.isPending ? (
            <ST.LoadingState rows={6} />
          ) : notFound ? (
            <ST.EmptyState
              variant="permission"
              scale="page"
              icon={<I.Puzzle />}
              title="这个插件已不存在"
              description="它可能已被卸载或删除。"
              action={
                <Button variant="outline" size="sm" onClick={() => void navigate({ to: '/plugins' })}>
                  返回插件列表
                </Button>
              }
            />
          ) : (
            <ST.ErrorState error={plugin.error} onRetry={() => void plugin.refetch()} />
          )}
        </P.PageBody>
      </P.Page>
    );
  }

  return (
    <PluginDetailContent
      plugin={plugin.data}
      tab={search.tab ?? 'intro'}
      file={search.file}
      mode={search.mode}
      refetchError={plugin.isRefetchError ? plugin.error : null}
      onRetry={() => void plugin.refetch()}
      onNavigate={({ tab, file, mode }) =>
        void navigate({
          to: '/plugins/$pluginId',
          params: { pluginId },
          search: { tab, ...(file ? { file } : {}), ...(mode ? { mode } : {}) },
          resetScroll: false,
        })
      }
    />
  );
}

function PluginDetailContent(p: {
  plugin: PluginWithAgentCount;
  tab: Tab;
  file?: string | undefined;
  mode?: Mode | undefined;
  onNavigate: (n: { tab: Tab; file?: string | undefined; mode?: Mode | undefined }) => void;
  refetchError: unknown;
  onRetry: () => void;
}) {
  const { plugin, file, mode, onNavigate } = p;
  const me = useQuery(meQuery).data;
  const { capabilities: cap, files } = plugin;
  const hasFiles = files.length > 0;
  const activeTab = hasFiles ? p.tab : 'intro';
  const filesTab = useRef<HTMLButtonElement>(null);
  const [visited, setVisited] = useState({ intro: activeTab === 'intro', content: activeTab === 'content' });
  const markVisited = (tab: Tab) => setVisited((v) => (v[tab] ? v : { ...v, [tab]: true }));
  const introMounted = visited.intro || activeTab === 'intro';
  const contentMounted = visited.content || activeTab === 'content';

  const groups = useMemo(() => {
    const find = (path: string) => files.find((f) => f.path === path);
    const mf = find('.claude-plugin/plugin.json');
    const manifest = parseJson(mf?.content);
    const hf = find('hooks/hooks.json');
    const hooks = [
      ...(hf ? [{ name: 'hooks.json', path: hf.path, description: '钩子配置' }] : []),
      ...(manifest?.hooks !== undefined ? [{ name: 'plugin.json', path: mf?.path, description: '内联钩子' }] : []),
    ];
    if (cap.hasHooks && !hooks.length) hooks.push({ name: '钩子', path: undefined, description: '钩子配置' });
    const mcpFile = find('.mcp.json');
    const mcpObj = parseJson(mcpFile?.content);
    const [mcpList, inlineMcp] = [keysOf(mcpObj?.mcpServers ?? mcpObj), keysOf(manifest?.mcpServers)];
    const mdRow = (name: string, path: string) => {
      const f = find(path);
      return { name, path: f?.path, description: f && readPluginMarkdown(f.content, name).description };
    };
    return [
      { title: '技能', icon: I.Wrench, rows: cap.skills.map((n) => mdRow(n, `skills/${n}/SKILL.md`)) },
      {
        title: '命令',
        icon: I.Terminal,
        rows: files
          .filter((f) => /^commands\/[^/]+\.md$/i.test(f.path))
          .map((f) => {
            const n = fileTitle(f.path);
            const md = readPluginMarkdown(f.content, n);
            return {
              name: n,
              path: f.path,
              description: md.description || /^[ \t]{0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/m.exec(md.body)?.[1]?.trim(),
            };
          }),
      },
      { title: '代理', icon: I.Bot, rows: cap.agents.map((n) => mdRow(n, `agents/${n}.md`)) },
      { title: '钩子', icon: I.Workflow, rows: hooks },
      {
        title: 'MCP',
        icon: I.Plug,
        rows: cap.mcpServers.map((n) => ({
          name: n,
          path: mcpList.includes(n) ? mcpFile?.path : inlineMcp.includes(n) ? mf?.path : undefined,
          description: 'MCP 服务',
        })),
      },
    ].filter((g) => g.rows.length > 0);
  }, [cap, files]);

  const execCount = files.filter((f) => f.executable).length;
  const mcpCount = cap.mcpServers.length;
  const readme = rootReadme(files);
  const desc = plugin.description.trim();
  const subtitle = desc ? `${plugin.slug} · ${desc}` : plugin.slug;
  const openFromIntro = (path: string) => {
    filesTab.current?.focus();
    markVisited('content');
    onNavigate({ tab: 'content', file: path });
  };
  const r = (label: string, value: ReactNode, mono?: boolean) => ({ label, value, ...(mono ? { mono } : {}) });
  const impact = [
    cap.hasHooks && '包含钩子',
    execCount > 0 && `可执行文件 ${execCount} 个`,
    mcpCount > 0 && `MCP ${mcpCount} 个`,
  ].filter(Boolean) as string[];
  const asideNodes: [string, ReactNode][] = [
    ...(
      [
        [
          '包含',
          [...groups.map((g) => r(g.title, g.rows.length)), r('文件', files.length), r('关联专家', plugin.agentCount)],
        ],
        [
          '来源',
          [
            plugin.sourceId ? r('市场来源', plugin.sourceId) : r('导入方式', '本地 ZIP 导入'),
            r('运行时名', plugin.runtimeName, true),
          ],
        ],
        [
          '版本',
          [
            r('版本号', plugin.version || '未标注'),
            r('更新于', formatDate(plugin.updatedAt)),
            r('导入于', formatDate(plugin.createdAt)),
          ],
        ],
        ['标识', [r('slug', plugin.slug, true)]],
      ] as const
    ).map(([t, rows]): [string, ReactNode] => [t, <RecordRows key={t} rows={[...rows]} />]),
    ...(impact.length
      ? ([
          [
            '运行影响',
            <div key="i" className="flex flex-wrap gap-2">
              {impact.map((t) => (
                <Badge key={t}>{t}</Badge>
              ))}
            </div>,
          ],
        ] as [string, ReactNode][])
      : []),
  ];

  return (
    <P.Page>
      <T.Tabs<Tab>
        value={activeTab}
        onValueChange={(n) => {
          markVisited(n);
          onNavigate({ tab: n, file: n === 'intro' ? file : (file ?? defaultFile(files)?.path), mode });
        }}
        className="min-h-0 min-w-0 flex-1 gap-4"
      >
        <P.PageTopbar className={COL}>
          <BackLink to="/plugins" label="返回插件列表" showLabel />
          <P.PageHeader
            leading={
              <div className="grid size-11 place-items-center rounded-lg border bg-surface text-fg">
                <I.Package />
              </div>
            }
            title={plugin.name}
            eyebrow={plugin.version ? <Badge variant="outline">{plugin.version}</Badge> : null}
            subtitle={<span title={subtitle}>{subtitle}</span>}
            actions={
              can(me, 'plugins.export') ? (
                <DM.DropdownMenu>
                  <DM.DropdownMenuTrigger
                    render={
                      <Button variant="ghost" size="icon" aria-label="更多操作">
                        <I.EllipsisVertical />
                      </Button>
                    }
                  />
                  <DM.DropdownMenuContent align="end" sideOffset={4} className="w-44">
                    <DM.DropdownMenuItem render={<a href={`/api/plugins/${plugin.id}/export`} aria-label="导出 ZIP" />}>
                      <I.Download aria-hidden="true" /> 导出 ZIP
                    </DM.DropdownMenuItem>
                  </DM.DropdownMenuContent>
                </DM.DropdownMenu>
              ) : undefined
            }
          />
          <div className="border-b">
            <T.TabsList variant="line" aria-label="插件视图">
              <T.TabsTrigger value="intro">概览</T.TabsTrigger>
              {hasFiles && (
                <T.TabsTrigger ref={filesTab} value="content">
                  文件 <span className="text-xs tabular-nums text-muted-foreground">{files.length}</span>
                </T.TabsTrigger>
              )}
            </T.TabsList>
          </div>
          {p.refetchError ? (
            <P.PageNote
              tone="danger"
              title="刷新失败，已保留加载的内容"
              description={errorMessage(p.refetchError)}
              action={
                <Button variant="outline" size="sm" onClick={p.onRetry}>
                  重试
                </Button>
              }
            />
          ) : null}
        </P.PageTopbar>
        <P.PageBody className={`${COL} gap-0 overflow-hidden`}>
          <T.TabsContent value="intro" keepMounted className="@container min-h-0 flex-1 overflow-y-auto">
            {introMounted && (
              <div className="grid grid-cols-1 items-start gap-10 pb-4 @4xl:grid-cols-[minmax(0,1fr)_280px]">
                <div className="flex min-w-0 flex-col gap-6">
                  {desc && <p className="max-w-[68ch] whitespace-pre-wrap break-words text-sm">{desc}</p>}
                  {groups.length > 0
                    ? groups.map(({ title, icon: Icon, rows }) => (
                        <P.PageSection key={title} title={title} divided={false} className="gap-2">
                          <ul className="overflow-hidden rounded-lg border divide-y">
                            {rows.map(({ name, description: sum, path }) => {
                              const Row = path === undefined ? 'div' : 'button';
                              return (
                                <li key={path ? `${name}:${path}` : name}>
                                  <Row
                                    {...(path ? { type: 'button' as const, onClick: () => openFromIntro(path) } : {})}
                                    className={cn(
                                      'grid min-h-11 w-full min-w-0 grid-cols-[auto_minmax(0,150px)_minmax(0,1fr)_auto] items-center gap-2 px-3 py-2 text-left',
                                      path &&
                                        'transition-colors duration-150 ease-out-soft hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
                                    )}
                                  >
                                    <Icon className="size-4" />
                                    <span className="truncate font-medium" title={name}>
                                      {name}
                                    </span>
                                    <span className="truncate text-muted-foreground" title={sum}>
                                      {sum}
                                    </span>
                                    <I.ChevronRight
                                      className={path ? 'size-4 text-muted-foreground' : 'invisible size-4'}
                                    />
                                  </Row>
                                </li>
                              );
                            })}
                          </ul>
                        </P.PageSection>
                      ))
                    : idleState(
                        '未在此插件中检测到能力清单',
                        <I.PackageOpen />,
                        '未包含技能、命令、代理、钩子或 MCP 配置。',
                      )}
                  {readme && (
                    <P.PageSection title="说明" divided={false}>
                      <PluginDoc
                        file={readmeForPage(readme, plugin.name)}
                        mode="read"
                        files={files}
                        onSelectFile={openFromIntro}
                      />
                    </P.PageSection>
                  )}
                </div>
                <aside aria-label="插件信息" className="flex min-w-0 max-w-[320px] flex-col gap-6">
                  {asideNodes.map(([title, body]) => (
                    <P.PageSection
                      key={title}
                      title={title}
                      titleClassName="text-xs font-normal text-muted-foreground"
                      divided={false}
                      className="gap-2"
                    >
                      {body}
                    </P.PageSection>
                  ))}
                </aside>
              </div>
            )}
          </T.TabsContent>
          {hasFiles && (
            <T.TabsContent value="content" keepMounted className="min-h-0 flex-1 overflow-hidden">
              {contentMounted && (
                <PluginContent
                  files={files}
                  file={file}
                  mode={mode ?? 'read'}
                  onSelectFile={(path) => onNavigate({ tab: 'content', file: path })}
                  onSelectMode={(m) => {
                    const path = files.find((i) => i.path === file)?.path ?? defaultFile(files)?.path;
                    if (path) onNavigate({ tab: 'content', file: path, mode: m });
                  }}
                />
              )}
            </T.TabsContent>
          )}
        </P.PageBody>
      </T.Tabs>
    </P.Page>
  );
}
