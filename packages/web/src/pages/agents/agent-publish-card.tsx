import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Bot, Code2, ExternalLink, Globe, KeyRound, Terminal } from 'lucide-react';
import { useState } from 'react';

import { CodeBlock } from '../../components/code-block.js';
import { EMBED_CHANNELS_KEY, embedPath, THEME_LABEL } from '../../components/integrations/embed-dialogs.js';
import {
  IM_CHANNELS_KEY,
  IM_PLATFORM_LABEL,
  IM_SESSION_MODE_LABEL,
} from '../../components/integrations/im-channel-dialogs.js';
import { PageSection } from '../../components/page.js';
import { StatusBadge } from '../../components/status-badge.js';
import { buttonVariants } from '../../components/ui/button.js';
import * as C from '../../components/ui/card.js';
import * as Tabs from '../../components/ui/tabs.js';
import { rpc } from '../../lib/orpc.js';

type SnippetTab = 'cli' | 'sdk' | 'curl';

function originUrl() {
  return typeof window === 'undefined' ? 'https://your-agentport-host' : window.location.origin;
}

export function AgentPublishCard(p: { agentId: string; agentSlug: string; canReadIntegrations: boolean }) {
  const [snippet, setSnippet] = useState<SnippetTab>('cli');
  const embeds = useQuery({
    queryKey: [...EMBED_CHANNELS_KEY, 'agent', p.agentId],
    enabled: p.canReadIntegrations,
    queryFn: ({ signal }) =>
      rpc.integrations.embedChannels.list({ query: { agentId: p.agentId, limit: 20 } }, { signal }),
  });

  const imChannels = useQuery({
    queryKey: [...IM_CHANNELS_KEY, 'agent', p.agentId],
    enabled: p.canReadIntegrations,
    queryFn: ({ signal }) => rpc.integrations.imChannels.list({ query: { agentId: p.agentId, limit: 20 } }, { signal }),
  });

  const channels = embeds.data?.items ?? [];
  const activeChannels = channels.filter((c) => c.enabled);
  const imList = imChannels.data?.items ?? [];
  const activeImList = imList.filter((c) => c.enabled);
  const origin = originUrl();

  const codeByTab: Record<SnippetTab, string> = {
    cli: `agentport run ${p.agentSlug} "请帮我总结本周重点进展"`,
    sdk: `import { AgentportClient } from '@agentport/sdk';

const client = new AgentportClient({ baseUrl: ${JSON.stringify(origin)}, token: process.env.AGENTPORT_TOKEN! });
const run = await client.runs.create({ agentId: ${JSON.stringify(p.agentId)}, message: '请帮我总结本周重点进展' });`,
    curl: `curl -X POST "${origin}/api/v1/runs" \\
  -H "Authorization: Bearer $AGENTPORT_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '${JSON.stringify({ agentId: p.agentId, message: '请帮我总结本周重点进展' })}'`,
  };

  return (
    <PageSection
      title="对外发布与集成"
      actions={
        p.canReadIntegrations ? (
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to="/integrations"
              search={{ tab: 'embeds', agent: p.agentId }}
              className={buttonVariants({ variant: 'outline', size: 'sm' })}
            >
              <Globe data-icon="inline-start" aria-hidden="true" /> 网站嵌入
            </Link>
            <Link
              to="/integrations"
              search={{ tab: 'im', agent: p.agentId }}
              className={buttonVariants({ variant: 'outline', size: 'sm' })}
            >
              <Bot data-icon="inline-start" aria-hidden="true" /> IM 机器人
            </Link>
            <Link
              to="/integrations"
              search={{ tab: 'tokens' }}
              className={buttonVariants({ variant: 'outline', size: 'sm' })}
            >
              <KeyRound data-icon="inline-start" aria-hidden="true" /> API 令牌
            </Link>
            <Link
              to="/integrations"
              search={{ tab: 'playground', agent: p.agentId }}
              className={buttonVariants({ variant: 'outline', size: 'sm' })}
            >
              <Terminal data-icon="inline-start" aria-hidden="true" /> SSE 调试台
            </Link>
          </div>
        ) : undefined
      }
    >
      <div className="grid min-w-0 gap-4 lg:grid-cols-2">
        <C.Card hover="static" size="sm" className="min-w-0">
          <C.CardHeader className="flex flex-row items-center justify-between gap-2">
            <C.CardTitle className="flex items-center gap-1.5">
              <Globe className="size-4 text-muted-foreground" aria-hidden="true" />
              网站嵌入渠道
            </C.CardTitle>
            {p.canReadIntegrations && (
              <StatusBadge tone={activeChannels.length > 0 ? 'success' : 'default'}>
                {activeChannels.length} 个已启用
              </StatusBadge>
            )}
          </C.CardHeader>
          <C.CardContent className="flex flex-col gap-2.5">
            {!p.canReadIntegrations ? (
              <p className="text-xs text-muted-foreground">当前账户无集成查看权限，请联系管理员配置外部发布。</p>
            ) : embeds.isPending ? (
              <p className="text-xs text-muted-foreground">加载嵌入渠道中…</p>
            ) : channels.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                尚未为此专家创建网站嵌入挂件，可前往集成页生成免登录 iframe 或悬浮气泡脚本。
              </p>
            ) : (
              <ul className="flex flex-col divide-y divide-line">
                {channels.slice(0, 4).map((ch) => (
                  <li key={ch.id} className="flex items-center justify-between gap-2 py-2 first:pt-0 last:pb-0">
                    <div className="min-w-0">
                      <p className="truncate text-xs font-medium text-fg">{ch.name}</p>
                      <p className="text-2xs text-muted-foreground">
                        {THEME_LABEL[ch.theme]} · {ch.rateLimitPerMinute}/分 ·{' '}
                        {ch.allowedOrigins.length > 0 ? `${ch.allowedOrigins.length} 个域名` : '不限域名'}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <StatusBadge tone={ch.enabled ? 'success' : 'default'}>
                        {ch.enabled ? '启用' : '停用'}
                      </StatusBadge>
                      {ch.enabled && (
                        <a
                          href={embedPath(ch.publicToken)}
                          target="_blank"
                          rel="noreferrer noopener"
                          className={buttonVariants({ variant: 'ghost', size: 'icon-xs' })}
                          aria-label={`预览 ${ch.name}`}
                          title="新窗口预览"
                        >
                          <ExternalLink className="size-3.5" aria-hidden="true" />
                        </a>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </C.CardContent>
        </C.Card>

        <C.Card hover="static" size="sm" className="min-w-0">
          <C.CardHeader className="flex flex-row items-center justify-between gap-2">
            <C.CardTitle className="flex items-center gap-1.5">
              <Bot className="size-4 text-muted-foreground" aria-hidden="true" />
              外部 IM 机器人
            </C.CardTitle>
            {p.canReadIntegrations && (
              <StatusBadge tone={activeImList.length > 0 ? 'success' : 'default'}>
                {activeImList.length} 个已启用
              </StatusBadge>
            )}
          </C.CardHeader>
          <C.CardContent className="flex flex-col gap-2.5">
            {!p.canReadIntegrations ? (
              <p className="text-xs text-muted-foreground">当前账户无集成查看权限，请联系管理员配置 IM 机器人。</p>
            ) : imChannels.isPending ? (
              <p className="text-xs text-muted-foreground">加载 IM 机器人渠道中…</p>
            ) : imList.length === 0 ? (
              <div className="flex flex-col items-start gap-2">
                <p className="text-xs text-muted-foreground">
                  尚未绑定外部 IM 机器人，支持接入飞书、企业微信、钉钉与 Slack。
                </p>
                <Link
                  to="/integrations"
                  search={{ tab: 'im', agent: p.agentId }}
                  className={buttonVariants({ variant: 'outline', size: 'xs' })}
                >
                  前往配置 IM 机器人
                </Link>
              </div>
            ) : (
              <ul className="flex flex-col divide-y divide-line">
                {imList.slice(0, 4).map((ch) => (
                  <li key={ch.id} className="flex items-center justify-between gap-2 py-2 first:pt-0 last:pb-0">
                    <div className="min-w-0">
                      <p className="truncate text-xs font-medium text-fg">{ch.name}</p>
                      <p className="text-2xs text-muted-foreground">
                        {IM_PLATFORM_LABEL[ch.platform]} · {IM_SESSION_MODE_LABEL[ch.sessionMode]}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <StatusBadge tone={ch.enabled ? 'success' : 'default'}>
                        {ch.enabled ? '启用' : '停用'}
                      </StatusBadge>
                      <Link
                        to="/integrations"
                        search={{ tab: 'im', agent: p.agentId }}
                        className={buttonVariants({ variant: 'ghost', size: 'icon-xs' })}
                        aria-label={`管理 ${ch.name}`}
                        title="前往集成页管理"
                      >
                        <ExternalLink className="size-3.5" aria-hidden="true" />
                      </Link>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </C.CardContent>
        </C.Card>

        <C.Card hover="static" size="sm" className="min-w-0 lg:col-span-2">
          <C.CardHeader className="flex flex-row items-center justify-between gap-2">
            <C.CardTitle className="flex items-center gap-1.5">
              <Code2 className="size-4 text-muted-foreground" aria-hidden="true" />
              快速调用示例
            </C.CardTitle>
            <Tabs.Tabs value={snippet} onValueChange={(v) => setSnippet(v as SnippetTab)}>
              <Tabs.TabsList aria-label="快速调用格式">
                <Tabs.TabsTrigger value="cli">CLI</Tabs.TabsTrigger>
                <Tabs.TabsTrigger value="sdk">SDK</Tabs.TabsTrigger>
                <Tabs.TabsTrigger value="curl">cURL</Tabs.TabsTrigger>
              </Tabs.TabsList>
            </Tabs.Tabs>
          </C.CardHeader>
          <C.CardContent>
            <CodeBlock code={codeByTab[snippet]} maxHeight="10rem" copyLabel="复制调用示例" />
          </C.CardContent>
        </C.Card>
      </div>
    </PageSection>
  );
}
