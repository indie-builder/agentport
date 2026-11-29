import { readPluginMarkdown } from '@agentport/core/plugin-display';
import type { PluginFileInput, PluginWithAgentCount } from '@agentport/shared';
import { Bot, ChevronRight, PackageOpen, Plug, Terminal, Workflow, Wrench } from 'lucide-react';
import { useMemo } from 'react';
import { PageSection } from '../../components/page.js';
import { RecordRows } from '../../components/record-rows.js';
import { EmptyState } from '../../components/states.js';
import { Badge } from '../../components/ui/badge.js';
import { cn } from '../../lib/cn.js';
import { formatDate } from '../../lib/format.js';
import { PluginDocument, pluginFileTitle } from './plugin-document.js';
import { rootReadme } from './plugin-files-section.js';

function parseJsonObject(content: string | undefined) {
  if (content === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(content);
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function mcpServerNames(servers: unknown) {
  return servers !== null && typeof servers === 'object' && !Array.isArray(servers)
    ? Object.keys(servers)
    : [];
}

function firstHeading(body: string): string | undefined {
  return /^[ \t]{0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/m.exec(body)?.[1]?.trim();
}

function readmeForPage(file: PluginFileInput, name: string): PluginFileInput {
  const parsed = readPluginMarkdown(file.content, pluginFileTitle(file.path));
  if (parsed.issue !== undefined) return file;
  const opening = /^(?:[ \t]*\r?\n)*[ \t]{0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*(?:\r?\n|$)/.exec(
    parsed.body,
  );
  if (opening?.[1]?.trim() !== name) return file;
  return { ...file, content: parsed.body.slice(opening[0].length) };
}

export function PluginOverview({
  plugin,
  onOpenFile,
}: {
  plugin: PluginWithAgentCount;
  onOpenFile: (path: string) => void;
}) {
  const { capabilities, files } = plugin;
  const description = plugin.description.trim();

  const capabilityGroups = useMemo(() => {
    const skills = capabilities.skills.map((name) => {
      const item = files.find((f) => f.path === `skills/${name}/SKILL.md`);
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
        return {
          name,
          path: item.path,
          description: parsed.description || firstHeading(parsed.body),
        };
      });
    const agents = capabilities.agents.map((name) => {
      const item = files.find((f) => f.path === `agents/${name}.md`);
      return {
        name,
        path: item?.path,
        description: item && readPluginMarkdown(item.content, name).description,
      };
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
    if (capabilities.hasHooks && hooks.length === 0) {
      hooks.push({ name: '钩子', path: undefined, description: '钩子配置' });
    }
    const mcpFile = files.find((f) => f.path === '.mcp.json');
    const mcp = parseJsonObject(mcpFile?.content);
    const mcpServers = mcpServerNames(mcp?.mcpServers ?? mcp);
    const inlineMcpServers = mcpServerNames(manifest?.mcpServers);
    return [
      { title: '技能', icon: Wrench, rows: skills },
      { title: '命令', icon: Terminal, rows: commands },
      { title: '代理', icon: Bot, rows: agents },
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
    {
      title: '标识',
      rows: [{ label: 'slug', value: plugin.slug, mono: true }],
    },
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
