import * as I from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';

import { CodeBlock, prettyJson } from '../../components/code-block.js';
import { FilterSelect } from '../../components/filter-select.js';
import * as P from '../../components/page.js';
import { StatusBadge } from '../../components/status-badge.js';
import { Button } from '../../components/ui/button.js';
import * as C from '../../components/ui/card.js';
import * as F from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import * as PW from '../../components/ui/password-input.js';
import * as Tabs from '../../components/ui/tabs.js';
import { Textarea } from '../../components/ui/textarea.js';
import * as q from '../../lib/queries.js';

interface SseLogItem {
  id: number;
  time: string;
  event: string;
  data: unknown;
}

type PlaygroundMode = 'agent' | 'knowledge';
type SnippetKind = 'curl' | 'sdk' | 'cli' | 'mcp';

function originUrl() {
  return typeof window === 'undefined' ? 'https://your-agentport-host' : window.location.origin;
}

function buildSnippets(params: {
  mode: PlaygroundMode;
  origin: string;
  agentId: string;
  agentSlug: string;
  baseId: string;
  prompt: string;
  query: string;
  topK: number;
}): Record<SnippetKind, { code: string; json?: boolean }> {
  const { mode, origin, agentId, agentSlug, baseId, prompt, query, topK } = params;
  const safePrompt = prompt.trim() || '帮我总结这份文档的核心结论';
  const safeQuery = query.trim() || '报销审批流程';
  const aid = agentId || '<AGENT_ID>';
  const slug = agentSlug || 'my-agent';

  if (mode === 'agent') {
    return {
      curl: {
        code: `# 1. 发起运行
curl -X POST "${origin}/api/v1/runs" \\
  -H "Authorization: Bearer $AGENTPORT_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '${JSON.stringify({ agentId: aid, message: safePrompt })}'

# 2. 订阅 SSE 流式输出（替换上一步返回的 runId）
curl -N "${origin}/api/v1/runs/<RUN_ID>/events" \\
  -H "Authorization: Bearer $AGENTPORT_TOKEN"`,
      },
      sdk: {
        code: `import { AgentportClient } from '@agentport/sdk';

const client = new AgentportClient({
  baseUrl: ${JSON.stringify(origin)},
  token: process.env.AGENTPORT_TOKEN!,
});

const run = await client.runs.create({
  agentId: ${JSON.stringify(aid)},
  message: ${JSON.stringify(safePrompt)},
});

for await (const event of client.runs.stream(run.runId)) {
  if (event.type === 'text_delta') process.stdout.write(event.text);
}`,
      },
      cli: {
        code: `agentport login --url ${origin} --token "$AGENTPORT_TOKEN"
agentport run ${slug} ${JSON.stringify(safePrompt)}`,
      },
      mcp: {
        json: true,
        code: JSON.stringify(
          {
            mcpServers: {
              agentport: {
                type: 'http',
                url: `${origin}/mcp`,
                headers: {
                  Authorization: 'Bearer <YOUR_API_TOKEN>',
                },
              },
            },
          },
          null,
          2,
        ),
      },
    };
  }

  const endpoint =
    baseId === '__all__' ? `${origin}/api/v1/knowledge/search` : `${origin}/api/v1/knowledge-bases/${baseId}/search`;
  const payload = { query: safeQuery, topK };

  return {
    curl: {
      code: `curl -X POST "${endpoint}" \\
  -H "Authorization: Bearer $AGENTPORT_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '${JSON.stringify(payload)}'`,
    },
    sdk: {
      code:
        baseId === '__all__'
          ? `import { AgentportClient } from '@agentport/sdk';

const client = new AgentportClient({
  baseUrl: ${JSON.stringify(origin)},
  token: process.env.AGENTPORT_TOKEN!,
});

const result = await client.knowledge.searchAll({
  query: ${JSON.stringify(safeQuery)},
  topK: ${topK},
});
console.log(result.hits);`
          : `import { AgentportClient } from '@agentport/sdk';

const client = new AgentportClient({
  baseUrl: ${JSON.stringify(origin)},
  token: process.env.AGENTPORT_TOKEN!,
});

const result = await client.knowledge.search(${JSON.stringify(baseId)}, {
  query: ${JSON.stringify(safeQuery)},
  topK: ${topK},
});
console.log(result.hits);`,
    },
    cli: {
      code:
        baseId === '__all__'
          ? `agentport kb search ${JSON.stringify(safeQuery)} --top-k ${topK}`
          : `agentport kb search ${JSON.stringify(safeQuery)} --base ${baseId} --top-k ${topK}`,
    },
    mcp: {
      json: true,
      code: JSON.stringify(
        {
          mcpServers: {
            agentport: {
              type: 'http',
              url: `${origin}/mcp`,
              headers: {
                Authorization: 'Bearer <YOUR_API_TOKEN_WITH_KNOWLEDGE_READ>',
              },
            },
          },
        },
        null,
        2,
      ),
    },
  };
}

export function PlaygroundTab(p: {
  tabsList: ReactNode;
  headerActions: ReactNode;
  initialAgentId?: string | undefined;
}) {
  const agents = q.useAgents();
  const kbs = q.useKnowledgeBases();
  const tokens = q.useApiTokens();

  const publishedAgents = useMemo(() => (agents.data ?? []).filter((a) => !a.isDefault && a.enabled), [agents.data]);
  const activeKbs = useMemo(() => (kbs.data ?? []).filter((kb) => kb.status === 'active'), [kbs.data]);
  const activeTokens = useMemo(() => (tokens.data ?? []).filter((t) => !t.revokedAt), [tokens.data]);

  const [mode, setMode] = useState<PlaygroundMode>('agent');
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [selectedBaseId, setSelectedBaseId] = useState('__all__');
  const [bearerToken, setBearerToken] = useState('');
  const [prompt, setPrompt] = useState('');
  const [kbQuery, setKbQuery] = useState('');
  const [topK, setTopK] = useState(5);
  const [snippetTab, setSnippetTab] = useState<SnippetKind>('curl');

  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusInfo, setStatusInfo] = useState<string | null>(null);
  const [assembledText, setAssembledText] = useState('');
  const [events, setEvents] = useState<SseLogItem[]>([]);
  const [kbResponse, setKbResponse] = useState<unknown>(null);

  const abortRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);

  const effectiveAgentId = selectedAgentId ?? p.initialAgentId ?? publishedAgents[0]?.id ?? '';
  const selectedAgent = publishedAgents.find((a) => a.id === effectiveAgentId);

  useEffect(
    () => () => {
      abortRef.current?.abort();
    },
    [],
  );

  const agentOpts = publishedAgents.map((a) => ({ value: a.id, label: a.name }));
  const kbOpts = [
    { value: '__all__', label: '全部有权知识库（跨库检索）' },
    ...activeKbs.map((kb) => ({ value: kb.id, label: kb.name })),
  ];

  const snippets = useMemo(
    () =>
      buildSnippets({
        mode,
        origin: originUrl(),
        agentId: effectiveAgentId,
        agentSlug: selectedAgent?.slug ?? '',
        baseId: selectedBaseId,
        prompt,
        query: kbQuery,
        topK,
      }),
    [effectiveAgentId, kbQuery, mode, prompt, selectedAgent?.slug, selectedBaseId, topK],
  );

  const pushEvent = (event: string, data: unknown) => {
    const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    setEvents((prev) => [...prev.slice(-199), { id: ++seqRef.current, time, event, data }]);
  };

  const runTest = async () => {
    const rawToken = bearerToken.trim();
    if (!rawToken) {
      setError('请粘贴有效的 API 令牌（Bearer Token）后再发起测试。');
      return;
    }
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setRunning(true);
    setError(null);
    setStatusInfo(null);
    setAssembledText('');
    setEvents([]);
    setKbResponse(null);
    const t0 = performance.now();

    try {
      if (mode === 'knowledge') {
        const qText = kbQuery.trim();
        if (!qText) {
          setError('请输入检索查询词。');
          return;
        }
        const url =
          selectedBaseId === '__all__'
            ? '/api/v1/knowledge/search'
            : `/api/v1/knowledge-bases/${encodeURIComponent(selectedBaseId)}/search`;
        const res = await fetch(url, {
          method: 'POST',
          credentials: 'omit',
          headers: {
            authorization: `Bearer ${rawToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ query: qText, topK }),
          signal: ac.signal,
        });
        const elapsed = Math.round(performance.now() - t0);
        const body = (await res.json().catch(() => null)) as unknown;
        setStatusInfo(`HTTP ${res.status} · ${elapsed} ms`);
        if (!res.ok) {
          setError(`请求失败（HTTP ${res.status}）`);
          setKbResponse(body);
          return;
        }
        setKbResponse(body);
        return;
      }

      if (!effectiveAgentId) {
        setError('请选择要测试的已发布专家。');
        return;
      }
      const msg = prompt.trim();
      if (!msg) {
        setError('请输入测试消息。');
        return;
      }

      const createRes = await fetch('/api/v1/runs', {
        method: 'POST',
        credentials: 'omit',
        headers: {
          authorization: `Bearer ${rawToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ agentId: effectiveAgentId, message: msg }),
        signal: ac.signal,
      });
      const created = (await createRes.json().catch(() => null)) as {
        runId?: string;
        conversationId?: string;
        detail?: string;
        message?: string;
      } | null;

      if (!createRes.ok || !created?.runId) {
        setStatusInfo(`HTTP ${createRes.status}`);
        setError(created?.detail || created?.message || `发起运行失败（HTTP ${createRes.status}）`);
        pushEvent('http_error', created);
        return;
      }

      pushEvent('run_accepted', created);
      setStatusInfo(`运行中 · ${created.runId}`);

      const sseRes = await fetch(`/api/v1/runs/${encodeURIComponent(created.runId)}/events`, {
        method: 'GET',
        credentials: 'omit',
        headers: {
          authorization: `Bearer ${rawToken}`,
          accept: 'text/event-stream',
        },
        signal: ac.signal,
      });
      if (!sseRes.ok || !sseRes.body) {
        setError(`SSE 订阅失败（HTTP ${sseRes.status}）`);
        return;
      }

      const reader = sseRes.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let sep = buf.indexOf('\n\n');
        while (sep !== -1) {
          const block = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          let evName = 'message';
          const lines: string[] = [];
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith('event:')) evName = line.slice(6).trim();
            else if (line.startsWith('data:')) lines.push(line.slice(5).trimStart());
          }
          const raw = lines.join('\n');
          if (raw) {
            let parsed: unknown = raw;
            try {
              parsed = JSON.parse(raw);
            } catch {}
            const obj = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
            const kind = typeof obj?.type === 'string' ? obj.type : evName;
            pushEvent(kind, parsed);
            if ((kind === 'text_delta' || kind === 'delta') && typeof obj?.text === 'string') {
              const delta = obj.text;
              setAssembledText((prev) => prev + delta);
            }
          }
          sep = buf.indexOf('\n\n');
        }
      }
      setStatusInfo(`已完成 · ${Math.round(performance.now() - t0)} ms`);
    } catch (err: unknown) {
      if (ac.signal.aborted) {
        setStatusInfo('已停止');
      } else {
        setError(err instanceof Error ? err.message : '请求失败，请检查网络或令牌权限。');
      }
    } finally {
      if (abortRef.current === ac) abortRef.current = null;
      setRunning(false);
    }
  };

  const activeSnippet = snippets[snippetTab];

  return (
    <P.Page>
      <P.PageTopbar>
        <P.PageHeader title="集成" actions={p.headerActions} />
        <P.PageToolbar>{p.tabsList}</P.PageToolbar>
      </P.PageTopbar>
      <P.PageBody>
        <div className="grid min-w-0 gap-6 xl:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
          <C.Card hover="static" className="min-w-0">
            <C.CardHeader className="flex flex-row items-center justify-between gap-2">
              <C.CardTitle>在线调试台</C.CardTitle>
              <Tabs.Tabs value={mode} onValueChange={(v) => setMode(v === 'knowledge' ? 'knowledge' : 'agent')}>
                <Tabs.TabsList aria-label="调试接口类型">
                  <Tabs.TabsTrigger value="agent">专家 SSE 流式运行</Tabs.TabsTrigger>
                  <Tabs.TabsTrigger value="knowledge">知识库检索</Tabs.TabsTrigger>
                </Tabs.TabsList>
              </Tabs.Tabs>
            </C.CardHeader>
            <C.CardContent className="flex flex-col gap-4">
              <F.FieldGroup className="gap-3.5">
                <F.Field>
                  <F.FieldLabel htmlFor="pg-token">API 令牌（Bearer Token）</F.FieldLabel>
                  <PW.PasswordInput
                    name="playground-token"
                    value={bearerToken}
                    onValueChange={setBearerToken}
                    autoComplete="off"
                    disabled={running}
                  >
                    <PW.PasswordInputControl id="pg-token" placeholder="粘贴创建令牌时保存的完整密钥（ap_…）" />
                    <PW.PasswordInputToggle />
                  </PW.PasswordInput>
                  {activeTokens.length > 0 && (
                    <F.FieldDescription>
                      已有有效令牌前缀：
                      {activeTokens
                        .slice(0, 4)
                        .map((t) => `${t.name} (${t.tokenPrefix}…)`)
                        .join('、')}
                    </F.FieldDescription>
                  )}
                </F.Field>

                {mode === 'agent' ? (
                  <>
                    <F.Field>
                      <F.FieldLabel>目标专家</F.FieldLabel>
                      <FilterSelect
                        value={effectiveAgentId}
                        onValueChange={setSelectedAgentId}
                        options={agentOpts.length > 0 ? agentOpts : [{ value: '', label: '暂无已启用专家' }]}
                        label="选择目标专家"
                        className="w-full"
                      />
                    </F.Field>
                    <F.Field>
                      <F.FieldLabel htmlFor="pg-prompt">测试消息</F.FieldLabel>
                      <Textarea
                        id="pg-prompt"
                        rows={3}
                        disabled={running}
                        value={prompt}
                        onChange={(e) => setPrompt(e.target.value)}
                        placeholder="输入发送给专家的消息…"
                      />
                    </F.Field>
                  </>
                ) : (
                  <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_104px]">
                    <F.Field>
                      <F.FieldLabel>检索范围</F.FieldLabel>
                      <FilterSelect
                        value={selectedBaseId}
                        onValueChange={setSelectedBaseId}
                        options={kbOpts}
                        label="选择知识库范围"
                        className="w-full"
                      />
                    </F.Field>
                    <F.Field>
                      <F.FieldLabel htmlFor="pg-topk">Top K</F.FieldLabel>
                      <Input
                        id="pg-topk"
                        type="number"
                        min={1}
                        max={50}
                        disabled={running}
                        value={topK}
                        onChange={(e) => setTopK(Math.max(1, Math.min(50, Number(e.target.value) || 5)))}
                      />
                    </F.Field>
                    <F.Field className="sm:col-span-2">
                      <F.FieldLabel htmlFor="pg-query">查询词</F.FieldLabel>
                      <Input
                        id="pg-query"
                        disabled={running}
                        value={kbQuery}
                        onChange={(e) => setKbQuery(e.target.value)}
                        placeholder="输入知识库检索关键词或自然语言问题…"
                      />
                    </F.Field>
                  </div>
                )}
              </F.FieldGroup>

              <div className="flex flex-wrap items-center gap-2">
                {running ? (
                  <Button type="button" variant="outline" onClick={() => abortRef.current?.abort()}>
                    <I.CircleStop data-icon="inline-start" aria-hidden="true" /> 停止请求
                  </Button>
                ) : (
                  <Button type="button" onClick={() => void runTest()}>
                    <I.Play data-icon="inline-start" aria-hidden="true" />
                    {mode === 'agent' ? '发送并订阅 SSE' : '执行检索'}
                  </Button>
                )}
                {statusInfo && <StatusBadge tone="mono">{statusInfo}</StatusBadge>}
              </div>

              {error && (
                <p role="alert" className="text-sm text-danger">
                  {error}
                </p>
              )}

              {assembledText && (
                <div className="flex flex-col gap-1.5">
                  <span className="text-xs font-medium text-fg">流式输出预览</span>
                  <div className="max-h-56 overflow-y-auto rounded-item border border-line bg-sunken p-3 text-sm whitespace-pre-wrap text-fg">
                    {assembledText}
                  </div>
                </div>
              )}

              {events.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-fg">SSE 事件日志（{events.length}）</span>
                    <Button type="button" variant="ghost" size="xs" onClick={() => setEvents([])}>
                      清空
                    </Button>
                  </div>
                  <ol className="flex max-h-72 flex-col gap-1.5 overflow-y-auto rounded-item border border-line bg-sunken p-2">
                    {events.map((ev) => (
                      <li key={ev.id} className="rounded-tag border border-line bg-surface p-2 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <StatusBadge tone="mono">{ev.event}</StatusBadge>
                          <span className="font-mono text-2xs text-muted-foreground">{ev.time}</span>
                        </div>
                        <pre className="mt-1.5 max-h-32 overflow-auto font-mono text-2xs text-muted-foreground">
                          {prettyJson(ev.data)}
                        </pre>
                      </li>
                    ))}
                  </ol>
                </div>
              )}

              {kbResponse !== null && (
                <div className="flex flex-col gap-1.5">
                  <span className="text-xs font-medium text-fg">响应结果</span>
                  <CodeBlock code={prettyJson(kbResponse)} json maxHeight="22rem" copyLabel="复制响应 JSON" />
                </div>
              )}
            </C.CardContent>
          </C.Card>

          <C.Card hover="static" className="min-w-0">
            <C.CardHeader className="flex flex-row items-center justify-between gap-2">
              <C.CardTitle>调用代码示例</C.CardTitle>
              <Tabs.Tabs value={snippetTab} onValueChange={(v) => setSnippetTab(v as SnippetKind)}>
                <Tabs.TabsList aria-label="代码示例格式">
                  <Tabs.TabsTrigger value="curl">cURL</Tabs.TabsTrigger>
                  <Tabs.TabsTrigger value="sdk">SDK</Tabs.TabsTrigger>
                  <Tabs.TabsTrigger value="cli">CLI</Tabs.TabsTrigger>
                  <Tabs.TabsTrigger value="mcp">MCP JSON</Tabs.TabsTrigger>
                </Tabs.TabsList>
              </Tabs.Tabs>
            </C.CardHeader>
            <C.CardContent className="flex flex-col gap-3">
              <CodeBlock
                code={activeSnippet.code}
                json={Boolean(activeSnippet.json)}
                maxHeight="26rem"
                copyLabel="复制示例代码"
              />
              <p className="text-xs text-muted-foreground">
                外部客户端可使用上述配置直连当前环境；MCP 端点自动按令牌的 <code className="font-mono">mcp.invoke</code>{' '}
                与 <code className="font-mono">knowledge.read</code> 权限暴露专家工具和知识库检索工具。
              </p>
            </C.CardContent>
          </C.Card>
        </div>
      </P.PageBody>
    </P.Page>
  );
}
