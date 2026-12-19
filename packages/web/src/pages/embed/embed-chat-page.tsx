import type { EmbedChannelTheme } from '@agentport/shared';
import { useParams } from '@tanstack/react-router';
import { ArrowUp, BookOpen, CircleAlert, CircleStop, ExternalLink, RotateCcw } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { LazyMarkdown } from '../../components/lazy-markdown.js';
import { Button } from '../../components/ui/button.js';
import { cn } from '../../lib/cn.js';
import { isImeComposing } from '../../lib/ime.js';

interface EmbedConfig {
  name: string;
  welcomeMessage: string | null;
  theme: EmbedChannelTheme;
  agentName: string;
  agentDescription?: string | null;
}

interface EmbedCitation {
  title: string;
  quote?: string | null;
  heading?: string | null;
  pageFrom?: number | null;
  pageTo?: number | null;
  sourceUrl?: string | null;
}

interface EmbedMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  citations?: EmbedCitation[];
  error?: string;
}

interface StoredEmbedSession {
  visitorId: string;
  conversationId: string | null;
  messages: EmbedMessage[];
}

function makeVisitorId() {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `v_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function loadSession(token: string): StoredEmbedSession {
  try {
    const raw = sessionStorage.getItem(`pace:embed:${token}`);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<StoredEmbedSession>;
      if (typeof parsed.visitorId === 'string' && Array.isArray(parsed.messages)) {
        return {
          visitorId: parsed.visitorId,
          conversationId: typeof parsed.conversationId === 'string' ? parsed.conversationId : null,
          messages: parsed.messages.slice(-60),
        };
      }
    }
  } catch {}
  return { visitorId: makeVisitorId(), conversationId: null, messages: [] };
}

function saveSession(token: string, session: StoredEmbedSession) {
  try {
    sessionStorage.setItem(
      `pace:embed:${token}`,
      JSON.stringify({ ...session, messages: session.messages.slice(-60) }),
    );
  } catch {}
}

function formatHttpError(status: number, retryAfter: string | null, fallback?: string): string {
  if (status === 403) return fallback || '当前站点未获授权访问此嵌入对话。';
  if (status === 404) return fallback || '嵌入渠道不存在或已停用。';
  if (status === 429) {
    const sec = retryAfter ? Number(retryAfter) : Number.NaN;
    return Number.isFinite(sec) && sec > 0
      ? `提问过于频繁，请 ${Math.ceil(sec)} 秒后再试。`
      : '提问过于频繁，请稍后再试。';
  }
  return fallback || `服务暂不可用（HTTP ${status}），请稍后重试。`;
}

function safeExternalUrl(url: string | null | undefined): string | null {
  if (!url || !URL.canParse(url)) return null;
  const parsed = new URL(url);
  return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : null;
}

function subscribeColorScheme(cb: () => void) {
  if (typeof window === 'undefined') return () => {};
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  mq.addEventListener('change', cb);
  return () => mq.removeEventListener('change', cb);
}

function getSystemDark() {
  return typeof window !== 'undefined' ? window.matchMedia('(prefers-color-scheme: dark)').matches : false;
}

function useResolvedDark(theme: EmbedChannelTheme): boolean {
  const sysDark = useSyncExternalStore(subscribeColorScheme, getSystemDark, () => false);
  return theme === 'dark' || (theme === 'system' && sysDark);
}

function normalizeCitations(raw: unknown): EmbedCitation[] {
  if (!Array.isArray(raw)) return [];
  const out: EmbedCitation[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const rec = item as Record<string, unknown>;
    const title = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : null;
    if (!title) continue;
    out.push({
      title,
      quote: typeof rec.quote === 'string' ? rec.quote : null,
      heading: typeof rec.heading === 'string' ? rec.heading : null,
      pageFrom: typeof rec.pageFrom === 'number' ? rec.pageFrom : null,
      pageTo: typeof rec.pageTo === 'number' ? rec.pageTo : null,
      sourceUrl: typeof rec.sourceUrl === 'string' ? rec.sourceUrl : null,
    });
  }
  return out;
}

export function EmbedChatPage() {
  const { token } = useParams({ from: '/embed/$token' });
  return <EmbedChatBody key={token} token={token} />;
}

function EmbedChatBody({ token }: { token: string }) {
  const [config, setConfig] = useState<EmbedConfig | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [configLoading, setConfigLoading] = useState(true);
  const [session, setSession] = useState<StoredEmbedSession>(() => loadSession(token));
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [expandedCite, setExpandedCite] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const dark = useResolvedDark(config?.theme ?? 'light');

  useEffect(() => {
    saveSession(token, session);
  }, [token, session]);

  useEffect(() => {
    const ac = new AbortController();
    fetch(`/api/embed/${encodeURIComponent(token)}/config`, {
      credentials: 'omit',
      cache: 'no-store',
      signal: ac.signal,
    })
      .then(async (res) => {
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { detail?: string; message?: string } | null;
          throw new Error(formatHttpError(res.status, res.headers.get('retry-after'), body?.detail ?? body?.message));
        }
        return (await res.json()) as EmbedConfig;
      })
      .then((data) => {
        if (ac.signal.aborted) return;
        setConfig(data);
        document.title = `${data.agentName || data.name || '智能助手'}`;
      })
      .catch((err: unknown) => {
        if (ac.signal.aborted) return;
        setConfigError(err instanceof Error ? err.message : '无法加载嵌入对话配置，请稍后重试。');
      })
      .finally(() => {
        if (!ac.signal.aborted) setConfigLoading(false);
      });
    return () => ac.abort();
  }, [token]);

  useEffect(
    () => () => {
      abortRef.current?.abort();
    },
    [],
  );

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [session.messages]);

  const resetChat = () => {
    abortRef.current?.abort();
    setStreaming(false);
    setSession((prev) => ({ visitorId: prev.visitorId, conversationId: null, messages: [] }));
  };

  const sendMessage = useCallback(async () => {
    const text = input.trim();
    if (!text || streaming || !config) return;
    setInput('');
    const userMsg: EmbedMessage = { id: `u_${Date.now()}`, role: 'user', text };
    const asstId = `a_${Date.now()}`;
    const asstMsg: EmbedMessage = { id: asstId, role: 'assistant', text: '' };

    setSession((prev) => ({ ...prev, messages: [...prev.messages, userMsg, asstMsg] }));
    setStreaming(true);
    const ac = new AbortController();
    abortRef.current = ac;

    const patchAssistant = (fn: (m: EmbedMessage) => EmbedMessage) => {
      setSession((prev) => ({
        ...prev,
        messages: prev.messages.map((m) => (m.id === asstId ? fn(m) : m)),
      }));
    };

    try {
      const res = await fetch(`/api/embed/${encodeURIComponent(token)}/chat`, {
        method: 'POST',
        credentials: 'omit',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify({
          message: text,
          visitorId: session.visitorId,
          ...(session.conversationId ? { conversationId: session.conversationId } : {}),
        }),
        signal: ac.signal,
      });

      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { detail?: string; message?: string } | null;
        throw new Error(formatHttpError(res.status, res.headers.get('retry-after'), body?.detail ?? body?.message));
      }

      const reader = res.body?.getReader();
      if (!reader) throw new Error('浏览器不支持流式响应。');
      const decoder = new TextDecoder();
      let buffer = '';

      const handleEvent = (eventName: string, rawData: string) => {
        if (!rawData || rawData === '[DONE]') return;
        let payload: Record<string, unknown> | null = null;
        try {
          const parsed: unknown = JSON.parse(rawData);
          if (typeof parsed === 'object' && parsed !== null) payload = parsed as Record<string, unknown>;
        } catch {
          if (eventName === 'delta' || eventName === 'message') {
            patchAssistant((m) => ({ ...m, text: m.text + rawData }));
          }
          return;
        }
        if (!payload) return;
        const kind = eventName || (typeof payload.type === 'string' ? payload.type : 'message');
        if (typeof payload.conversationId === 'string' && payload.conversationId) {
          const nextCid = payload.conversationId;
          setSession((prev) => (prev.conversationId === nextCid ? prev : { ...prev, conversationId: nextCid }));
        }
        if (kind === 'delta' || kind === 'text_delta') {
          const chunk =
            typeof payload.text === 'string' ? payload.text : typeof payload.delta === 'string' ? payload.delta : '';
          if (chunk) patchAssistant((m) => ({ ...m, text: m.text + chunk }));
        } else if (kind === 'citations') {
          const list = normalizeCitations(payload.citations ?? payload.hits ?? payload.items);
          if (list.length > 0) patchAssistant((m) => ({ ...m, citations: list }));
        } else if (kind === 'done') {
          const finalText = typeof payload.text === 'string' ? payload.text : null;
          const list = normalizeCitations(payload.citations);
          patchAssistant((m) => ({
            ...m,
            text: m.text || finalText || m.text,
            ...(list.length > 0 ? { citations: list } : {}),
          }));
        } else if (kind === 'error') {
          const msg =
            typeof payload.message === 'string'
              ? payload.message
              : typeof payload.error === 'string'
                ? payload.error
                : '回复生成失败，请稍后重试。';
          patchAssistant((m) => ({ ...m, error: msg }));
        }
      };

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sep = buffer.indexOf('\n\n');
        while (sep !== -1) {
          const block = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          let evName = '';
          const dataLines: string[] = [];
          for (const rawLine of block.split(/\r?\n/)) {
            if (rawLine.startsWith('event:')) evName = rawLine.slice(6).trim();
            else if (rawLine.startsWith('data:')) dataLines.push(rawLine.slice(5).trimStart());
          }
          if (dataLines.length > 0) handleEvent(evName, dataLines.join('\n'));
          sep = buffer.indexOf('\n\n');
        }
      }
    } catch (err: unknown) {
      if (ac.signal.aborted) return;
      patchAssistant((m) => ({
        ...m,
        error: err instanceof Error ? err.message : '网络连接中断，请稍后重试。',
      }));
    } finally {
      if (abortRef.current === ac) abortRef.current = null;
      setStreaming(false);
    }
  }, [config, input, session.conversationId, session.visitorId, streaming, token]);

  const rootCls = dark ? 'bg-code-block text-code-block-fg border-ring' : 'bg-surface text-fg border-line';
  const subtleCls = dark ? 'text-code-syntax-muted' : 'text-muted-foreground';
  const borderCls = dark ? 'border-ring' : 'border-line';
  const bubbleUserCls = dark ? 'bg-fg text-code-block-fg' : 'bg-selected text-fg';
  const surfaceBoxCls = dark ? 'bg-fg border-ring' : 'bg-surface border-line';

  if (configLoading) {
    return (
      <div className={cn('flex h-dvh items-center justify-center p-6 text-sm', rootCls)}>
        <span className={subtleCls}>正在加载对话…</span>
      </div>
    );
  }

  if (configError || !config) {
    return (
      <div className={cn('flex h-dvh flex-col items-center justify-center gap-3 p-6 text-center', rootCls)}>
        <CircleAlert className="size-6 text-danger" aria-hidden="true" />
        <h1 className="text-base font-medium">无法打开嵌入对话</h1>
        <p className={cn('max-w-sm text-sm', subtleCls)}>{configError || '请确认嵌入链接有效。'}</p>
      </div>
    );
  }

  return (
    <div className={cn('flex h-dvh min-h-0 flex-col overflow-hidden', rootCls)}>
      <header className={cn('flex h-13 shrink-0 items-center justify-between gap-3 border-b px-4', borderCls)}>
        <div className="min-w-0">
          <h1 className="truncate text-sm font-medium">{config.agentName || config.name}</h1>
          {config.agentDescription && <p className={cn('truncate text-xs', subtleCls)}>{config.agentDescription}</p>}
        </div>
        {session.messages.length > 0 && (
          <Button type="button" variant={dark ? 'outline' : 'ghost'} size="sm" onClick={resetChat}>
            <RotateCcw data-icon="inline-start" aria-hidden="true" /> 新对话
          </Button>
        )}
      </header>

      <main className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        <div className="mx-auto flex max-w-3xl flex-col gap-4">
          {config.welcomeMessage && (
            <div className={cn('rounded-bubble border px-3.5 py-2.5 text-sm leading-relaxed', surfaceBoxCls)}>
              {config.welcomeMessage}
            </div>
          )}

          {session.messages.map((msg, idx) => {
            const isLast = idx === session.messages.length - 1;
            if (msg.role === 'user') {
              return (
                <div key={msg.id} className="flex justify-end">
                  <div
                    className={cn(
                      'max-w-[85%] whitespace-pre-wrap rounded-bubble px-3.5 py-2.5 text-sm [overflow-wrap:anywhere]',
                      bubbleUserCls,
                    )}
                  >
                    {msg.text}
                  </div>
                </div>
              );
            }
            return (
              <div key={msg.id} className="flex min-w-0 flex-col gap-2">
                {msg.text ? (
                  <div className="min-w-0 text-sm [overflow-wrap:anywhere]">
                    <LazyMarkdown text={msg.text} streaming={streaming && isLast} />
                  </div>
                ) : streaming && isLast ? (
                  <span className={cn('text-xs', subtleCls)}>正在思考…</span>
                ) : null}

                {msg.error && (
                  <p role="alert" className="flex items-center gap-1.5 text-xs text-danger">
                    <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />
                    <span>{msg.error}</span>
                  </p>
                )}

                {msg.citations && msg.citations.length > 0 && (
                  <div className="flex flex-col gap-1.5 pt-1">
                    <div className={cn('flex items-center gap-1 text-2xs', subtleCls)}>
                      <BookOpen className="size-3" aria-hidden="true" />
                      <span>参考来源</span>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {msg.citations.map((cite, cIdx) => {
                        const cid = `${msg.id}-${cIdx}`;
                        const expanded = expandedCite === cid;
                        return (
                          <button
                            key={cid}
                            type="button"
                            onClick={() => setExpandedCite(expanded ? null : cid)}
                            className={cn(
                              'inline-flex max-w-60 items-center gap-1 rounded-pill border px-2.5 py-0.5 text-xs transition-colors',
                              surfaceBoxCls,
                              expanded && 'ring-1 ring-ring',
                            )}
                          >
                            <span className={cn('shrink-0 font-mono text-2xs', subtleCls)}>[{cIdx + 1}]</span>
                            <span className="truncate">{cite.title}</span>
                          </button>
                        );
                      })}
                    </div>
                    {msg.citations.map((cite, cIdx) => {
                      const cid = `${msg.id}-${cIdx}`;
                      if (expandedCite !== cid) return null;
                      const url = safeExternalUrl(cite.sourceUrl);
                      return (
                        <div key={`${cid}-detail`} className={cn('rounded-item border p-3 text-xs', surfaceBoxCls)}>
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium">
                              [{cIdx + 1}] {cite.title}
                              {cite.heading ? ` · ${cite.heading}` : ''}
                            </span>
                            {url && (
                              <a
                                href={url}
                                target="_blank"
                                rel="noreferrer noopener"
                                className="inline-flex shrink-0 items-center gap-1 underline"
                              >
                                来源 <ExternalLink className="size-3" aria-hidden="true" />
                              </a>
                            )}
                          </div>
                          {cite.quote && <p className={cn('mt-1.5 whitespace-pre-wrap', subtleCls)}>{cite.quote}</p>}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
          <div ref={endRef} />
        </div>
      </main>

      <form
        className={cn('shrink-0 border-t px-4 py-3', borderCls)}
        onSubmit={(e) => {
          e.preventDefault();
          void sendMessage();
        }}
      >
        <div className={cn('mx-auto flex max-w-3xl items-end gap-2 rounded-composer border px-3 py-2', surfaceBoxCls)}>
          <textarea
            aria-label="输入消息"
            rows={1}
            value={input}
            disabled={streaming}
            placeholder="输入问题，按 Enter 发送…"
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void sendMessage();
              }
            }}
            className="max-h-32 min-h-8 flex-1 resize-none bg-transparent text-sm outline-none placeholder:text-subtle"
          />
          {streaming ? (
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              aria-label="停止生成"
              onClick={() => abortRef.current?.abort()}
            >
              <CircleStop className="size-4" aria-hidden="true" />
            </Button>
          ) : (
            <Button type="submit" size="icon-sm" disabled={!input.trim()} aria-label="发送消息">
              <ArrowUp className="size-4" aria-hidden="true" />
            </Button>
          )}
        </div>
      </form>
    </div>
  );
}
