import { readPluginMarkdown } from '@agentport/core/plugin-display';
import type { PluginFileInput, PluginWithAgentCount } from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import * as R from '@ui-sdk/react/resizable';
import * as Tr from '@ui-sdk/react/tree';
import * as I from 'lucide-react';
import { Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';

import { BackLink } from '../../components/back-link.js';
import { CodeBlock, CodeBlockCopyAllowed } from '../../components/code-block.js';
import { Markdown } from '../../components/markdown.js';
import { Collapsible, CollapsibleContent } from '../../components/motion-collapsible.js';
import * as P from '../../components/page.js';
import { ReaderToolbar } from '../../components/reader-toolbar.js';
import { type RecordRow, RecordRows } from '../../components/record-rows.js';
import * as ST from '../../components/states.js';
import { Badge } from '../../components/ui/badge.js';
import * as BC from '../../components/ui/breadcrumb.js';
import { Button } from '../../components/ui/button.js';
import * as DM from '../../components/ui/dropdown-menu.js';
import * as T from '../../components/ui/tabs.js';
import { can } from '../../lib/access.js';
import { ApiError, errorMessage } from '../../lib/api.js';
import { cn } from '../../lib/cn.js';
import { formatDate } from '../../lib/format.js';
import { meQuery, usePlugin } from '../../lib/queries.js';
import { MEDIA_LG, useMediaQuery } from '../../lib/use-media-query.js';

type Mode = 'read' | 'source';
type Tab = 'intro' | 'content';
type Dir = { name: string; path: string; dirs: Map<string, Dir>; files: PluginFileInput[] };

const COL = 'mx-auto w-full max-w-[960px]';
const PANEL_ID = 'plugin-detail-files-panel';
const TREE_ROW =
  'flex w-full min-w-0 items-center gap-1.5 rounded-icon border border-transparent px-2 py-1.5 text-left text-sm font-normal whitespace-nowrap select-none outline-none transition-colors duration-150 ease-out-soft group-focus-visible/tree-row:ring-2 group-focus-visible/tree-row:ring-ring';
const TREE_GRP =
  'ms-4 border-s border-line overflow-hidden transition-[height,opacity] duration-150 ease-out-soft h-(--tree-group-height) data-starting-style:h-0 data-starting-style:opacity-0 data-ending-style:h-0 data-ending-style:opacity-0';

const isMd = (p: string) => /\.md$/i.test(p);
const baseName = (p: string) => p.split('/').at(-1) ?? p;
const fileTitle = (p: string) => /^skills\/([^/]+)\/SKILL\.md$/i.exec(p)?.[1] ?? baseName(p).replace(/\.md$/i, '');
const rootReadme = (fs: PluginFileInput[]) => fs.find((f) => /^readme\.md$/i.test(f.path));
const defaultFile = (fs: PluginFileInput[]) => {
  const s = [...fs].sort((a, b) => a.path.localeCompare(b.path));
  return rootReadme(fs) ?? s.find((f) => /^skills\/.+\/SKILL\.md$/.test(f.path)) ?? s[0];
};
const parseJson = (s?: string) => {
  try {
    const v: unknown = s ? JSON.parse(s) : undefined;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
};
const keysOf = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v) : []);
const readmeForPage = (f: PluginFileInput, name: string) => {
  const p = readPluginMarkdown(f.content, fileTitle(f.path));
  if (p.issue !== undefined) return f;
  const m = /^(?:[ \t]*\r?\n)*[ \t]{0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*(?:\r?\n|$)/.exec(p.body);
  return m?.[1]?.trim() === name ? { ...f, content: p.body.slice(m[0].length) } : f;
};
const idleState = (title: string, icon: ReactNode = <I.FileCode />, description?: string) => (
  <ST.EmptyState variant="idle" scale="inline" icon={icon} title={title} {...(description ? { description } : {})} />
);

function buildTree(fs: PluginFileInput[]): Tr.TreeItemData[] {
  const root: Dir = { name: '', path: '', dirs: new Map(), files: [] };
  for (const f of fs) {
    let cur = root;
    for (const seg of f.path.split('/').slice(0, -1)) {
      let next = cur.dirs.get(seg);
      if (!next) {
        next = { name: seg, path: cur.path ? `${cur.path}/${seg}` : seg, dirs: new Map(), files: [] };
        cur.dirs.set(seg, next);
      }
      cur = next;
    }
    cur.files.push(f);
  }
  const walk = (d: Dir): Tr.TreeItemData[] => {
    const list = [...d.files].sort((a, b) => baseName(a.path).localeCompare(baseName(b.path)));
    const entry = list.find((f) => baseName(f.path) === 'SKILL.md');
    const dirs = [...d.dirs.values()].sort((a, b) => a.name.localeCompare(b.name));
    return [
      ...(entry ? [{ value: entry.path, label: baseName(entry.path) }] : []),
      ...dirs.map((c) => ({ value: c.path, label: c.name, children: walk(c) })),
      ...list.filter((f) => f !== entry).map((f) => ({ value: f.path, label: baseName(f.path) })),
    ];
  };
  return walk(root);
}

function PluginDoc(p: {
  file: PluginFileInput;
  mode?: Mode;
  files?: PluginFileInput[];
  onSelectFile?: (path: string) => void;
}) {
  const links = useMemo(
    () =>
      p.files && p.onSelectFile
        ? { from: p.file.path, files: new Set(p.files.map((i) => i.path)), onSelect: p.onSelectFile }
        : undefined,
    [p.file.path, p.files, p.onSelectFile],
  );
  if (!isMd(p.file.path) || p.mode === 'source') {
    return p.file.content.length ? (
      <CodeBlock key={p.file.path} code={p.file.content} lineNumbers maxHeight="65vh" />
    ) : (
      idleState('文件内容为空')
    );
  }
  const md = readPluginMarkdown(p.file.content, fileTitle(p.file.path));
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {md.issue !== undefined && <P.PageNote title="frontmatter 无法读取，以下为完整原文" description={md.issue} />}
      {md.issue !== undefined ? (
        <CodeBlock key={`${p.file.path}-raw`} code={p.file.content} lineNumbers maxHeight="65vh" />
      ) : !md.body.trim() ? (
        idleState('Markdown 正文为空')
      ) : (
        <Markdown text={md.body} staticContent {...(links ? { fileLinks: links } : {})} />
      )}
    </div>
  );
}

function TreeRows(p: { items: Tr.TreeItemData[]; onSelect: (path: string) => void }) {
  return p.items.map((item) => {
    const dir = item.children !== undefined;
    return (
      <Tr.TreeItem
        key={item.value}
        value={item.value}
        className="group/tree-row min-w-0 outline-none"
        onKeyDown={(e) => {
          if (e.key !== ' ' || e.defaultPrevented) return;
          e.preventDefault();
          if (dir) e.currentTarget.click();
          else p.onSelect(item.value);
        }}
      >
        <Tr.TreeItemLabel
          title={item.value}
          className={
            dir
              ? cn(TREE_ROW, 'text-fg hover:bg-hover')
              : (s) =>
                  cn(
                    TREE_ROW,
                    s.current
                      ? 'bg-selected font-medium text-selected-foreground hover:bg-selected'
                      : 'text-muted-foreground hover:bg-hover',
                  )
          }
        >
          {(s) => (
            <>
              {dir ? (
                <Tr.TreeItemIndicator className="flex size-4 shrink-0 items-center justify-center">
                  <I.ChevronRight
                    className={cn('transition-transform duration-150 ease-out-soft', s.expanded && 'rotate-90')}
                  />
                </Tr.TreeItemIndicator>
              ) : (
                <span aria-hidden="true" className="size-4 shrink-0" />
              )}
              {dir ? s.expanded ? <I.FolderOpen /> : <I.Folder /> : <I.FileText />}
              <span className="min-w-0 truncate">{item.label}</span>
            </>
          )}
        </Tr.TreeItemLabel>
        {item.children && (
          <Tr.TreeGroup className={TREE_GRP}>
            <TreeRows items={item.children} onSelect={p.onSelect} />
          </Tr.TreeGroup>
        )}
      </Tr.TreeItem>
    );
  });
}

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
  file: string | undefined;
  mode: Mode | undefined;
  onNavigate: (n: { tab: Tab; file?: string | undefined; mode?: Mode | undefined }) => void;
  refetchError: unknown;
  onRetry: () => void;
}) {
  const { plugin, file, mode, onNavigate } = p;
  const me = useQuery(meQuery);
  const { capabilities: cap, files } = plugin;
  const hasFiles = files.length > 0;
  const activeTab = hasFiles ? p.tab : 'intro';
  const filesTab = useRef<HTMLButtonElement>(null);
  const [visited, setVisited] = useState({ intro: activeTab === 'intro', content: activeTab === 'content' });
  if (!visited[activeTab]) setVisited((v) => ({ ...v, [activeTab]: true }));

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
    const mcpList = keysOf(mcpObj?.mcpServers ?? mcpObj);
    const inlineMcp = keysOf(manifest?.mcpServers);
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
    onNavigate({ tab: 'content', file: path });
  };
  const aside: [string, RecordRow[]][] = [
    [
      '包含',
      [
        ...groups.map((g) => ({ label: g.title, value: g.rows.length })),
        { label: '文件', value: files.length },
        { label: '关联专家', value: plugin.agentCount },
      ],
    ],
    [
      '来源',
      [
        plugin.sourceId ? { label: '市场来源', value: plugin.sourceId } : { label: '导入方式', value: '本地 ZIP 导入' },
        { label: '运行时名', value: plugin.runtimeName, mono: true },
      ],
    ],
    [
      '版本',
      [
        { label: '版本号', value: plugin.version || '未标注' },
        { label: '更新于', value: formatDate(plugin.updatedAt) },
        { label: '导入于', value: formatDate(plugin.createdAt) },
      ],
    ],
    ['标识', [{ label: 'slug', value: plugin.slug, mono: true }]],
  ];

  return (
    <P.Page>
      <T.Tabs<Tab>
        value={activeTab}
        onValueChange={(n) =>
          onNavigate({ tab: n, file: n === 'intro' ? file : (file ?? defaultFile(files)?.path), mode })
        }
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
              can(me.data, 'plugins.export') ? (
                <DM.DropdownMenu>
                  <DM.DropdownMenuTrigger
                    render={
                      <Button variant="ghost" size="icon" aria-label="更多操作">
                        <I.EllipsisVertical />
                      </Button>
                    }
                  />
                  <DM.DropdownMenuContent align="end" sideOffset={4} className="w-44">
                    <DM.DropdownMenuItem render={<a href={`/api/plugins/${plugin.id}/export`} />}>
                      <I.Download /> 导出 ZIP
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
            {visited.intro && (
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
                  {[
                    ...aside.map(([title, rows]): [string, ReactNode] => [
                      title,
                      <RecordRows key={title} rows={rows} />,
                    ]),
                    ...(cap.hasHooks || execCount > 0 || mcpCount > 0
                      ? [
                          [
                            '运行影响',
                            <div key="impact" className="flex flex-wrap gap-2">
                              {cap.hasHooks && <Badge>包含钩子</Badge>}
                              {execCount > 0 && <Badge>可执行文件 {execCount} 个</Badge>}
                              {mcpCount > 0 && <Badge>MCP {mcpCount} 个</Badge>}
                            </div>,
                          ] as [string, ReactNode],
                        ]
                      : []),
                  ].map(([title, body]) => (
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
              {visited.content && (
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

function PluginContent(p: {
  files: PluginFileInput[];
  file: string | undefined;
  mode: Mode;
  onSelectFile: (path: string) => void;
  onSelectMode: (mode: Mode) => void;
}) {
  const wide = useMediaQuery(MEDIA_LG);
  const [filesOpen, setFilesOpen] = useState(false);
  const [filesOpenWide, setFilesOpenWide] = useState(true);
  const open = wide ? filesOpenWide : filesOpen;
  const filesBtn = useRef<HTMLButtonElement>(null);
  const filesPane = useRef<HTMLDivElement>(null);
  const focusOnOpen = useRef(false);
  const docScroll = useRef<HTMLDivElement>(null);
  const requested = p.file ? p.files.find((i) => i.path === p.file) : undefined;
  const stale = p.file !== undefined && !requested;
  const selected = requested ?? defaultFile(p.files);
  const selectedPath = selected?.path;
  const { items, filePaths } = useMemo(
    () => ({ items: buildTree(p.files), filePaths: new Set(p.files.map((f) => f.path)) }),
    [p.files],
  );

  useEffect(() => {
    if (selectedPath && docScroll.current) docScroll.current.scrollTop = 0;
  }, [selectedPath]);
  useEffect(() => {
    if (!open || !focusOnOpen.current) return;
    focusOnOpen.current = false;
    const frame = requestAnimationFrame(() =>
      filesPane.current?.querySelector<HTMLElement>('[aria-current="page"],[role="treeitem"],[role="tree"]')?.focus(),
    );
    return () => cancelAnimationFrame(frame);
  }, [open]);

  if (!selected)
    return <ST.EmptyState variant="idle" scale="panel" icon={<I.FileCode />} title="此插件没有可预览文件" />;
  const pick = (v: string) => {
    if (!wide) {
      setFilesOpen(false);
      filesBtn.current?.focus();
    }
    p.onSelectFile(v);
  };
  const toggleLabel = open ? '收起文件列表' : '展开文件列表';
  const docPane = (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <div className="max-w-[75ch] shrink-0 ps-4 pb-4">
        <ReaderToolbar
          identity={
            <BC.Breadcrumb aria-label="文件路径">
              <BC.BreadcrumbList size="sm">
                {selected.path.split('/').map((seg, i, arr) => (
                  <Fragment key={arr.slice(0, i + 1).join('/')}>
                    {i > 0 && <BC.BreadcrumbSeparator />}
                    <BC.BreadcrumbItem className="min-w-0 break-all">
                      {i === arr.length - 1 ? (
                        <BC.BreadcrumbPage className="break-all">{seg}</BC.BreadcrumbPage>
                      ) : (
                        <span className="break-all text-muted-foreground">{seg}</span>
                      )}
                    </BC.BreadcrumbItem>
                  </Fragment>
                ))}
              </BC.BreadcrumbList>
            </BC.Breadcrumb>
          }
          {...(selected.executable ? { meta: <Badge variant="outline">可执行</Badge> } : {})}
          {...(isMd(selected.path) ? { mode: p.mode, onModeChange: p.onSelectMode } : {})}
          copy={{ value: selected.content, label: `复制 ${selected.path}` }}
          actions={
            <Button
              ref={filesBtn}
              variant="muted"
              size="icon"
              aria-label={toggleLabel}
              title={toggleLabel}
              aria-expanded={open}
              aria-controls={PANEL_ID}
              onClick={(e) => {
                if (open) e.currentTarget.focus();
                else focusOnOpen.current = e.detail === 0;
                if (wide) setFilesOpenWide(!open);
                else setFilesOpen(!open);
              }}
            >
              <I.PanelLeftDashed />
            </Button>
          }
        />
      </div>
      <div ref={docScroll} data-slot="plugin-content-scroll" className="min-h-0 flex-1 overflow-y-auto ps-4 pb-4">
        <div className="flex min-w-0 max-w-[75ch] flex-col gap-4">
          {stale && <P.PageNote title="找不到这个文件" description={`插件里没有 ${p.file}，已显示默认文件。`} />}
          <CodeBlockCopyAllowed.Provider value={false}>
            <PluginDoc file={selected} mode={p.mode} files={p.files} onSelectFile={p.onSelectFile} />
          </CodeBlockCopyAllowed.Provider>
        </div>
      </div>
    </div>
  );
  const tree = (
    <Tr.Tree
      aria-label="插件文件"
      id="plugin-detail-files-plugin-files"
      className="min-w-0"
      items={items}
      mode="none"
      current={selected.path}
      defaultExpanded={['skills', 'agents']}
      announcement={({ type }) => (type === 'expanded' ? '已展开' : type === 'collapsed' ? '已收起' : null)}
      onAction={(v) => filePaths.has(v) && pick(v)}
    >
      <TreeRows items={items} onSelect={pick} />
    </Tr.Tree>
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      {wide ? (
        <>
          {!open && <div id={PANEL_ID} hidden />}
          <R.Resizable orientation="horizontal" autoSaveId="plugin-detail-content" className="min-h-0 flex-1">
            {open && (
              <R.ResizablePanel id="files" defaultSize="240px" minSize="180px" maxSize="360px" className="min-h-0">
                <div ref={filesPane} id={PANEL_ID} className="h-full min-h-0 overflow-y-auto pb-4 pe-4">
                  {tree}
                </div>
              </R.ResizablePanel>
            )}
            {open && <R.ResizableHandle className="w-px border-r" aria-label="调整文件树宽度" />}
            <R.ResizablePanel id="document" minSize="320px" className="min-h-0">
              {docPane}
            </R.ResizablePanel>
          </R.Resizable>
        </>
      ) : (
        <>
          <div ref={filesPane} id={PANEL_ID} className="shrink-0">
            <Collapsible open={filesOpen} onOpenChange={setFilesOpen}>
              <CollapsibleContent animated>
                <div className="max-h-[40vh] overflow-y-auto border-b py-2">{tree}</div>
              </CollapsibleContent>
            </Collapsible>
          </div>
          {docPane}
        </>
      )}
    </div>
  );
}
