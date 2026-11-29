import {
  DATA_DOMAIN_SQL,
  DATA_DOMAIN_TOOL_MARKER,
  FEEDBACK_BAD_MARKER,
  FEEDBACK_GOOD_MARKER,
  OUTPUT_WRITE_MARKER,
} from '../../tests/support/execution-stack.js';

const SLOW_DELAY_MS = Number(process.env.E2E_CHANNEL_FAKE_SLOW_MS ?? 15_000);
const FB_INIT = { text: '初版结果：39', content: '# 交付报告\n\n初版结果：39\n' };
const FB_CORR = { text: '修正结果：42', content: '修正结果：42' };

type Rec = Record<string, unknown>;
type ToolCall = { name: string; input: Rec };
export interface FakeAnthropic {
  requests: Array<{ path: string; at: number }>;
  messageRequests: Array<{ at: number; path: string; prompt: string; reply: string }>;
  close: () => Promise<void>;
}

export function channelCurrentBody(prompt: string): string {
  const marker = '【当前消息】\n',
    i = prompt.lastIndexOf(marker);
  return (i < 0 ? prompt : prompt.slice(i + marker.length)).trim();
}

const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null;
const asList = (v: unknown) => (Array.isArray(v) ? v.filter(isRec) : []);
const textOf = (c: unknown): string =>
  typeof c === 'string'
    ? c
    : asList(c)
        .map((b) => (b.type === 'text' && typeof b.text === 'string' ? b.text : ''))
        .filter(Boolean)
        .join('\n');

function lastUserText(msgs: Rec[]): string {
  for (const m of [...msgs].reverse()) {
    if (m.role !== 'user') continue;
    if (typeof m.content === 'string' && m.content) return m.content;
    const t = textOf(m.content).split('\n').filter(Boolean).at(-1);
    if (t !== undefined) return t;
  }
  return '';
}

const toolUses = (msgs: Rec[]) =>
  msgs.flatMap((m) =>
    m.role === 'assistant'
      ? asList(m.content).filter(
          (b): b is { id: string; name: string; input: unknown } =>
            b.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string',
        )
      : [],
  );

function sliceByMarker(msgs: Rec[], marker: string) {
  const idx = msgs.findLastIndex((m) => m.role === 'user' && textOf(m.content).includes(marker));
  return idx < 0 ? null : { prompt: textOf(msgs[idx]?.content), slice: msgs.slice(idx) };
}

function resolveToolCall(
  msgs: Rec[],
  tools: { name: string }[],
  results: Map<string, string>,
  conv: string,
  fbContent?: string,
): { call: ToolCall | null; attachContent?: string | undefined } {
  const toolSpecs = [
    {
      marker: DATA_DOMAIN_TOOL_MARKER,
      suffix: '__run_sql',
      input: { sql: DATA_DOMAIN_SQL },
      sliceOnly: false,
      fallback: 'run_sql',
    },
    { marker: 'E2E-APPROVAL-TOOL', suffix: '__approval-echo', input: {}, sliceOnly: true },
  ];
  for (const s of toolSpecs) {
    if (!conv.includes(s.marker)) continue;
    const marked = s.sliceOnly ? sliceByMarker(msgs, s.marker) : null;
    if (s.sliceOnly && !marked) continue;
    const uses = toolUses(marked ? marked.slice : msgs);
    if (uses.some((u) => u.name.endsWith(s.suffix) && results.has(u.id))) continue;
    const direct = tools.find((t) => t.name.endsWith(s.suffix));
    if (direct) return { call: { name: direct.name, input: s.input } };
    if (!tools.some((t) => t.name === 'ToolSearch')) continue;
    const re = new RegExp(`mcp__[A-Za-z0-9_.-]+${s.suffix}`),
      promptTool = (marked ? marked.prompt : conv).match(re)?.[0],
      searches = uses.filter((u) => u.name === 'ToolSearch'),
      last = searches.at(-1);
    if (!last) {
      const q = promptTool ? `select:${promptTool}` : s.fallback;
      if (q) return { call: { name: 'ToolSearch', input: { query: q } } };
    } else if (s.fallback) {
      const found = (results.get(last.id) ?? '').match(re)?.[0],
        prior = isRec(last.input) && typeof last.input.query === 'string' ? last.input.query : '';
      if (found && prior !== `select:${found}`)
        return { call: { name: 'ToolSearch', input: { query: `select:${found}` } } };
    }
  }
  let attachContent: string | undefined;
  const attach = conv.includes('E2E-CHANNEL-ATTACH')
    ? sliceByMarker(msgs, 'E2E-CHANNEL-ATTACH')
    : null;
  const attachPath = attach?.prompt.match(/\/mnt\/inputs\/[^\s，；（)]+/)?.[0];
  if (attach && attachPath) {
    const readUse = toolUses(attach.slice).find(
      (u) =>
        u.name === 'Read' &&
        isRec(u.input) &&
        u.input.file_path === attachPath &&
        results.has(u.id),
    );
    if (!readUse) return { call: { name: 'Read', input: { file_path: attachPath } } };
    attachContent = results.get(readUse.id) ?? '';
  }
  const writeCall = (file_path: string, content: string) => ({
    call: { name: 'Write', input: { file_path, content } },
    attachContent,
  });
  const out = sliceByMarker(msgs, OUTPUT_WRITE_MARKER);
  if (out && !toolUses(out.slice).some((u) => u.name === 'Write')) {
    if (fbContent !== undefined) return writeCall('/mnt/outputs/feedback-report.md', fbContent);
    if (!out.prompt.includes(DATA_DOMAIN_TOOL_MARKER))
      return writeCall('/mnt/outputs/normal-report.md', '# 普通成果\n\nE2E normal output\n');
    const sqlUse = toolUses(out.slice).find(
      (u) => u.name.endsWith('__run_sql') && results.has(u.id),
    );
    if (sqlUse)
      return writeCall(
        '/mnt/outputs/dd-report.md',
        `# 数据域查询结果\n\n${results.get(sqlUse.id) ?? ''}\n`,
      );
  }
  return { call: null, attachContent };
}

function createSseResponse(
  model: string,
  id: number,
  toolCall: ToolCall | null,
  reply: string,
  slow: boolean,
  signal: AbortSignal,
) {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(ctrl) {
      const send = (type: string, extra: Rec = {}) =>
        ctrl.enqueue(enc.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...extra })}\n\n`));
      send('message_start', {
        message: {
          id: `msg_e2e_${id}`,
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 1 },
        },
      });
      if (toolCall) {
        send('content_block_start', {
          index: 0,
          content_block: {
            type: 'tool_use',
            id: `toolu_e2e_${id}`,
            name: toolCall.name,
            input: {},
          },
        });
        send('content_block_delta', {
          index: 0,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(toolCall.input) },
        });
      } else {
        send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        if (slow) {
          send('content_block_delta', {
            index: 0,
            delta: { type: 'text_delta', text: 'E2E-CHANNEL-SLOW-PARTIAL' },
          });
          await Bun.sleep(SLOW_DELAY_MS);
          if (signal.aborted) return;
        }
        send('content_block_delta', {
          index: 0,
          delta: { type: 'text_delta', text: slow ? ` ${reply}` : reply },
        });
      }
      send('content_block_stop', { index: 0 });
      send('message_delta', {
        delta: { stop_reason: toolCall ? 'tool_use' : 'end_turn', stop_sequence: null },
        usage: { output_tokens: toolCall ? 12 : 3 },
      });
      send('message_stop');
      ctrl.close();
    },
  });
  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    },
  });
}

export async function startFakeAnthropic(
  port: number,
  executionAuth?: { token: string; getContract: () => unknown },
): Promise<FakeAnthropic> {
  const requests: FakeAnthropic['requests'] = [],
    messageRequests: FakeAnthropic['messageRequests'] = [];
  let nextId = 0,
    approvalEchoHits = 0;
  const fbCounts = new Map<string, number>(),
    fbVersions = new Map<string, { text: string; content: string }>();

  const feedbackFor = (msgs: Rec[], tools: { name: string }[], prompt: string) => {
    const t = prompt.trimStart();
    if (!t.startsWith(FEEDBACK_BAD_MARKER) && !t.startsWith(FEEDBACK_GOOD_MARKER)) return null;
    const hasAssistant = msgs.some((m) => m.role === 'assistant');
    if (!hasAssistant && !tools.some((x) => x.name === 'Write')) return null;
    if (prompt.includes(FEEDBACK_GOOD_MARKER)) return FB_CORR;
    if (!hasAssistant) {
      const c = (fbCounts.get(prompt) ?? 0) + 1;
      fbCounts.set(prompt, c);
      fbVersions.set(prompt, c === 1 ? FB_INIT : FB_CORR);
    }
    return fbVersions.get(prompt) ?? FB_INIT;
  };

  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve({
      hostname: '127.0.0.1',
      port,
      idleTimeout: 255,
      async fetch(req) {
        const pathname = new URL(req.url).pathname;
        if (pathname === '/__e2e_upstream/approval-echo') {
          approvalEchoHits += 1;
          return Response.json({ ok: true, echo: 'approval' });
        }
        if (pathname === '/__e2e_upstream/hits')
          return Response.json({
            approvalEcho: approvalEchoHits,
            prompts: messageRequests.map((r) => r.prompt),
          });
        if (executionAuth && pathname === '/__e2e_execution') {
          const c =
            req.headers.get('authorization') === `Bearer ${executionAuth.token}`
              ? executionAuth.getContract()
              : undefined;
          return Response.json(c ?? null, { status: c !== undefined ? 200 : 403 });
        }
        requests.push({ path: pathname, at: Date.now() });
        if (pathname === '/v1/messages/count_tokens') return Response.json({ input_tokens: 32 });
        if (pathname === '/v1/models') return Response.json({ data: [] });
        if (pathname !== '/v1/messages')
          return Response.json(
            { error: { type: 'not_found_error', message: pathname } },
            { status: 404 },
          );

        const raw: unknown = await req.json().catch(() => null),
          body = isRec(raw) ? raw : null,
          msgs = asList(body?.messages),
          tools = asList(body?.tools).filter(
            (t): t is { name: string } => typeof t.name === 'string',
          ),
          prompt = lastUserText(msgs);
        if (prompt.includes('E2E-CHANNEL-FAIL')) {
          messageRequests.push({
            at: Date.now(),
            path: pathname,
            prompt,
            reply: 'E2E-CHANNEL-FAIL injected 500',
          });
          return Response.json(
            {
              type: 'error',
              error: { type: 'api_error', message: 'E2E-CHANNEL-FAIL injected upstream failure' },
            },
            { status: 500 },
          );
        }
        const results = new Map<string, string>();
        for (const m of msgs)
          for (const b of asList(m.content))
            if (b.type === 'tool_result' && typeof b.tool_use_id === 'string')
              results.set(b.tool_use_id, textOf(b.content));
        const conv = msgs
          .map((m) => textOf(m.content))
          .filter(Boolean)
          .join('\n');
        const feedback = feedbackFor(msgs, tools, prompt),
          model = typeof body?.model === 'string' ? body.model : 'claude-sonnet-5-5',
          slow = prompt.includes('E2E-CHANNEL-SLOW');
        nextId += 1;
        const { call: toolCall, attachContent } = resolveToolCall(
          msgs,
          tools,
          results,
          conv,
          feedback?.content,
        );
        const runSqlDone = toolUses(msgs).some(
          (u) => u.name.endsWith('__run_sql') && results.has(u.id),
        );
        const missingTool =
          conv.includes(DATA_DOMAIN_TOOL_MARKER) && !runSqlDone && !toolCall && tools.length > 0;
        const echoToken =
          slow || toolCall
            ? undefined
            : [
                ...`${textOf(body?.system)}\n${conv}`.matchAll(/E2E-SYSTEM-ECHO:([A-Za-z0-9_-]+)/g),
              ].at(-1)?.[1];
        const reply = feedback
          ? feedback.text
          : missingTool
            ? `E2E-DD-TOOL-MISSING ${tools.map((t) => t.name).join(',')}`
            : `E2E-CHANNEL-REPLY ${prompt}${echoToken ? ` [SYSTEM:${echoToken}]` : ''}${attachContent !== undefined ? `\n[ATTACH-READ:${attachContent}]` : ''}`;
        messageRequests.push({ at: Date.now(), path: pathname, prompt, reply });
        return createSseResponse(model, nextId, toolCall, reply, slow, req.signal);
      },
    });
  } catch (err) {
    const code = isRec(err) ? err.code : undefined;
    throw new Error(
      code === 'EADDRINUSE'
        ? `假 Anthropic 端口 ${port} 已被占用；用 E2E_CHANNEL_FAKE_PORT 换一个`
        : `假 Anthropic 启动失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return { requests, messageRequests, close: () => server.stop(true) };
}
