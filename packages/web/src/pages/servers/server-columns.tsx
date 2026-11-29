import type { Server } from '@agentport/shared';
import { CircleAlert, CircleCheck, LoaderCircle } from 'lucide-react';
import type { DataColumn } from '../../components/data-table.js';
import { RecordRows } from '../../components/record-rows.js';
import { Button } from '../../components/ui/button.js';
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '../../components/ui/card.js';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover.js';
import { cn } from '../../lib/cn.js';
import { formatDateTime, formatRelative, shortId } from '../../lib/format.js';
import { col } from '../../lib/table-columns.js';
import { ServerActions } from './server-actions.js';
import { kindMeta, type LastTest } from './shared.js';

export function detailOf(server: Server): string {
  switch (server.kind) {
    case 'stdio':
      return [server.command, ...server.args].join(' ');
    case 'http':
      return server.url;
    case 'generated':
      return server.baseUrl;
    case 'knowledge':
      return server.config.knowledgeBaseId;
    case 'data_domain':
      return server.config.dataDomainId;
  }
}

function toolCountOf(server: Server, lastTest: LastTest | null): number | null {
  const result = lastTest?.result ?? null;
  return result ? (result.ok ? result.tools.length : null) : (server.lastToolCount ?? null);
}

export interface ServerViewHandlers {
  catalogNames: Map<string, string>;
  tested: Map<string, LastTest>;
  testingId: string | null;
  testPending: boolean;
  agentsPending: boolean;
  agentsError: boolean;
  agentCounts: Map<string, number>;
  agentNames: Map<string, string[]>;
  canTest: boolean;
  canTools: boolean;
  canTokens: boolean;
  canDelete: boolean;
  onEdit: (server: Server, trigger: HTMLElement) => void;
  onTest: (server: Server, trigger: HTMLElement) => void;
  onCatalog: (server: Server, trigger: HTMLElement) => void;
  onTools: (server: Server, trigger: HTMLElement) => void;
  onConnection: (server: Server, trigger: HTMLElement) => void;
  onDelete: (server: Server, trigger: HTMLElement) => void;
}

function ServerStatus({
  server,
  lastTest,
  testing,
  alignEnd = false,
}: {
  server: Server;
  lastTest: LastTest | null;
  testing: boolean;
  alignEnd?: boolean;
}) {
  if (server.kind === 'data_domain') {
    return <span className="text-sm text-muted-foreground">平台托管</span>;
  }
  if (testing) {
    return (
      <span
        className={cn(
          'inline-flex items-center gap-1.5 text-sm text-muted-foreground',
          alignEnd && 'justify-end',
        )}
      >
        <LoaderCircle className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
        测试中…
      </span>
    );
  }
  const result = lastTest?.result ?? null;
  const testedAt = lastTest?.at ?? server.lastTestedAt ?? null;
  if (!testedAt) return <span className="text-sm text-muted-foreground">未测试</span>;
  const ok = result ? result.ok : server.lastTestOk === true;
  const environment = result
    ? (result.runtimeEnvironment ?? null)
    : (server.lastTestRuntimeEnvironment ?? null);
  return (
    <div className={cn('flex min-w-0 flex-col gap-0.5', alignEnd && 'items-end')}>
      <span
        className={cn(
          'inline-flex items-center gap-1.5 text-sm',
          ok ? 'text-success' : 'text-danger',
        )}
      >
        {ok ? (
          <CircleCheck className="size-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />
        )}
        {ok ? '试连成功' : '未能连接'}
      </span>
      <span
        className="font-mono text-xs tabular-nums text-muted-foreground"
        title={formatDateTime(testedAt)}
      >
        {formatRelative(testedAt)}
      </span>
      {environment ? (
        <span
          className="max-w-full truncate font-mono text-xs text-muted-foreground"
          title={`${environment.environmentName} · ${environment.versionId} · ${environment.imageId}`}
        >
          环境 {environment.environmentName} · {shortId(environment.versionId)}
        </span>
      ) : null}
    </div>
  );
}

function ServerAgentsCell({ server, h }: { server: Server; h: ServerViewHandlers }) {
  if (h.agentsError) return '未知';
  if (h.agentsPending) return '加载中…';
  const count = h.agentCounts.get(server.id) ?? 0;
  if (count === 0) return 0;
  const names = h.agentNames.get(server.id) ?? [];
  return (
    <Popover>
      <PopoverTrigger
        onClick={(event) => event.stopPropagation()}
        render={
          <Button variant="ghost" size="none" aria-label={`查看使用该连接器的 ${count} 个专家`}>
            <span className="px-1.5 font-normal tabular-nums">{count}</span>
          </Button>
        }
      />
      <PopoverContent align="end" className="w-64" onClick={(event) => event.stopPropagation()}>
        <p className="text-xs text-muted-foreground">使用该连接器的专家</p>
        <ul className="flex flex-col gap-1">
          {names.map((name) => (
            <li key={name} className="break-words text-sm text-fg">
              {name}
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  );
}

function renderActions(server: Server, h: ServerViewHandlers) {
  if (server.kind === 'data_domain') return null;
  return (
    <ServerActions
      displayName={h.catalogNames.get(server.name) ?? server.name}
      generated={server.kind === 'generated'}
      testing={h.testingId === server.id}
      testPending={h.testPending}
      canTest={h.canTest}
      canTools={h.canTools}
      canTokens={h.canTokens}
      canDelete={h.canDelete}
      onTest={(trigger) => h.onTest(server, trigger)}
      onCatalog={(trigger) => h.onCatalog(server, trigger)}
      onTools={(trigger) => h.onTools(server, trigger)}
      onConnection={(trigger) => h.onConnection(server, trigger)}
      onDelete={(trigger) => h.onDelete(server, trigger)}
    />
  );
}

function ServerTitle({
  server,
  displayName,
  onEdit,
}: {
  server: Server;
  displayName: string;
  onEdit: (server: Server, trigger: HTMLElement) => void;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      {server.kind === 'data_domain' ? (
        <span className="truncate font-medium text-fg" title={displayName}>
          {displayName}
        </span>
      ) : (
        <Button
          variant="ghost"
          size="none"
          aria-label={`查看连接器 ${displayName}`}
          className="w-full min-w-0 justify-start text-left whitespace-normal"
          onClick={(event) => onEdit(server, event.currentTarget)}
        >
          <span className="block min-w-0 truncate text-base" title={displayName}>
            {displayName}
          </span>
        </Button>
      )}
      {displayName === server.name ? null : (
        <code className="truncate font-mono text-xs text-muted-foreground" title={server.name}>
          {server.name}
        </code>
      )}
    </div>
  );
}

export function createServerColumns(h: ServerViewHandlers): DataColumn<Server>[] {
  return [
    {
      id: 'name',
      header: '名称',
      locked: true,
      width: 'minmax(160px,1.4fr)',
      cell: (server) => (
        <ServerTitle
          server={server}
          displayName={h.catalogNames.get(server.name) ?? server.name}
          onEdit={h.onEdit}
        />
      ),
    },
    col.text('kind', '来源', (server) => kindMeta[server.kind].label, {
      muted: true,
      sortable: false,
      width: '140px',
    }),
    col.mono('address', '地址', detailOf, { sortable: false, width: 'minmax(180px,1.8fr)' }),
    {
      id: 'status',
      header: '连通状态',
      width: '150px',
      cell: (server) => (
        <ServerStatus
          server={server}
          lastTest={h.tested.get(server.id) ?? null}
          testing={h.testingId === server.id}
        />
      ),
    },
    {
      id: 'tools',
      header: '工具',
      numeric: true,
      width: '72px',
      cell: (server) => toolCountOf(server, h.tested.get(server.id) ?? null) ?? '—',
    },
    {
      id: 'agents',
      header: '专家',
      numeric: true,
      width: '72px',
      cell: (server) => <ServerAgentsCell server={server} h={h} />,
    },
    col.actions((server) => renderActions(server, h), { width: '32px', locked: false }),
  ];
}

export function ServerCardList({ servers, h }: { servers: Server[]; h: ServerViewHandlers }) {
  return (
    <ul
      aria-label="连接器列表"
      className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,256px),1fr))] gap-4 pt-2"
    >
      {servers.map((server) => {
        const displayName = h.catalogNames.get(server.name) ?? server.name;
        const detail = detailOf(server);
        const actions = renderActions(server, h);
        return (
          <li key={server.id} className="min-w-0">
            <Card size="sm" className="h-full">
              <CardHeader>
                <CardTitle className="min-w-0">
                  <ServerTitle server={server} displayName={displayName} onEdit={h.onEdit} />
                </CardTitle>
                {actions ? <CardAction>{actions}</CardAction> : null}
              </CardHeader>
              <CardContent className="flex min-w-0 flex-1 flex-col gap-3">
                <RecordRows
                  rows={[
                    { label: '来源', value: kindMeta[server.kind].label },
                    {
                      label: '地址',
                      value: <span className="block truncate">{detail || '—'}</span>,
                      mono: true,
                      title: detail,
                    },
                    {
                      label: '连通状态',
                      value: (
                        <ServerStatus
                          server={server}
                          lastTest={h.tested.get(server.id) ?? null}
                          testing={h.testingId === server.id}
                          alignEnd
                        />
                      ),
                    },
                    {
                      label: '工具',
                      value: toolCountOf(server, h.tested.get(server.id) ?? null) ?? '—',
                    },
                    { label: '专家', value: <ServerAgentsCell server={server} h={h} /> },
                  ]}
                />
              </CardContent>
            </Card>
          </li>
        );
      })}
    </ul>
  );
}
