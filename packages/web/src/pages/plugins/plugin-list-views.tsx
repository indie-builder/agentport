import type { PluginWithAgentCount } from '@agentport/shared';
import { Link } from '@tanstack/react-router';
import type { MenuController } from '@ui-sdk/react/menu';
import { EllipsisVertical } from 'lucide-react';
import type { MutableRefObject } from 'react';
import { type DataColumn, DataTable } from '../../components/data-table.js';
import { RecordRows } from '../../components/record-rows.js';
import { Button } from '../../components/ui/button.js';
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '../../components/ui/card.js';
import { DropdownMenuTrigger } from '../../components/ui/dropdown-menu.js';
import type { ListView } from '../../components/view-toggle.js';
import { col } from '../../lib/table-columns.js';

const pluginSourceLabel = (plugin: PluginWithAgentCount): string =>
  plugin.sourceId ? plugin.sourceId.slice(plugin.sourceId.indexOf('@') + 1) : '本地 ZIP';

const pluginCapabilitySummary = (plugin: PluginWithAgentCount): string => {
  const parts: string[] = [];
  if (plugin.capabilities.skills.length > 0)
    parts.push(`${plugin.capabilities.skills.length} 技能`);
  if (plugin.capabilities.agents.length > 0)
    parts.push(`${plugin.capabilities.agents.length} 子智能体`);
  if (plugin.capabilities.mcpServers.length > 0)
    parts.push(`${plugin.capabilities.mcpServers.length} MCP`);
  if (plugin.capabilities.hasHooks) parts.push('hooks');
  return parts.length > 0 ? parts.join(' · ') : '—';
};

export function PluginListViews({
  plugins,
  view,
  rowMenu,
  actionTriggerRef,
}: {
  plugins: PluginWithAgentCount[];
  view: ListView;
  rowMenu: MenuController<PluginWithAgentCount>;
  actionTriggerRef: MutableRefObject<HTMLElement | null>;
}) {
  const renderMenuTrigger = (plugin: PluginWithAgentCount) => (
    <DropdownMenuTrigger
      controller={rowMenu}
      payload={plugin}
      render={
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={`操作 ${plugin.name}`}
          onFocus={(event) => {
            actionTriggerRef.current = event.currentTarget;
          }}
          onPointerDown={(event) => {
            actionTriggerRef.current = event.currentTarget;
          }}
          onClick={(event) => {
            actionTriggerRef.current = event.currentTarget;
          }}
        >
          <EllipsisVertical />
        </Button>
      }
    />
  );

  if (view === 'cards') {
    return (
      <ul
        aria-label="插件列表"
        className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,304px),1fr))] gap-4 pt-2"
      >
        {plugins.map((plugin) => (
          <li key={plugin.id} className="min-w-0">
            <Card size="sm" className="h-full">
              <CardHeader>
                <CardTitle className="min-w-0">
                  <Link
                    to="/plugins/$pluginId"
                    params={{ pluginId: plugin.id }}
                    title={plugin.name}
                    className="block min-w-0 truncate text-sm font-medium text-fg hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {plugin.name}
                  </Link>
                </CardTitle>
                <CardAction>{renderMenuTrigger(plugin)}</CardAction>
              </CardHeader>
              <CardContent className="flex flex-col gap-3">
                {plugin.description ? (
                  <p className="line-clamp-2 break-words text-sm text-muted-foreground">
                    {plugin.description}
                  </p>
                ) : null}
                <RecordRows
                  rows={[
                    { label: '来源', value: pluginSourceLabel(plugin) },
                    { label: '版本', value: plugin.version || '—', mono: true },
                    { label: '能力', value: pluginCapabilitySummary(plugin) },
                    { label: '专家', value: `${plugin.agentCount} 个专家` },
                  ]}
                />
              </CardContent>
            </Card>
          </li>
        ))}
      </ul>
    );
  }

  const columns: DataColumn<PluginWithAgentCount>[] = [
    {
      id: 'name',
      header: '插件',
      locked: true,
      width: 'minmax(220px,2fr)',
      sortValue: (plugin) => plugin.name,
      cell: (plugin) => (
        <div className="flex min-w-0 flex-col">
          <Link
            to="/plugins/$pluginId"
            params={{ pluginId: plugin.id }}
            title={plugin.name}
            className="block min-w-0 truncate rounded-sm text-sm font-medium text-fg hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {plugin.name}
          </Link>
          {plugin.description ? (
            <p className="truncate text-xs text-muted-foreground">{plugin.description}</p>
          ) : null}
        </div>
      ),
    },
    col.text('source', '来源', pluginSourceLabel, { muted: true, width: '140px' }),
    col.mono('version', '版本', (plugin) => plugin.version, { width: '96px' }),
    col.text('capabilities', '能力', pluginCapabilitySummary, {
      muted: true,
      sortable: false,
      width: '180px',
    }),
    col.text('agents', '专家', (plugin) => `${plugin.agentCount} 个专家`, {
      muted: true,
      align: 'end',
      sortValue: (plugin) => plugin.agentCount,
      width: '100px',
    }),
    col.actions(renderMenuTrigger, { width: '56px' }),
  ];

  return (
    <DataTable
      rows={plugins}
      columns={columns}
      rowKey={(plugin) => plugin.id}
      label="插件列表"
      storageKey="plugins-table"
      hideRowCount
    />
  );
}
