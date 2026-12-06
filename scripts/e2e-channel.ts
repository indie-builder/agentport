#!/usr/bin/env bun

import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createDb } from '../packages/db/src/client.js';
import { type IsolatedRedis, startRedisContainer, stopRedisContainer } from '../packages/worker/test/global-setup.js';
import { createIsolatedDatabase, type IsolatedDatabase } from '../packages/worker/test/isolated-db.js';
import * as es from '../tests/support/execution-stack.js';
import { loadTestEnv } from './test-env.js';

const REPO = Bun.fileURLToPath(new URL('..', import.meta.url));
let IMAGE = process.env.SANDBOX_IMAGE ?? 'agentport/sandbox:dev';
let FAKE_PORT = Number(process.env.E2E_CHANNEL_FAKE_PORT ?? 4318);
const REPLY_PREFIX = 'E2E-CHANNEL-REPLY';
const APPROVAL_MARKER = 'E2E-APPROVAL-TOOL';
const SLOW_MARKER = 'E2E-CHANNEL-SLOW';
const SLOW_PARTIAL = 'E2E-CHANNEL-SLOW-PARTIAL';
const ATTACH_MARKER = 'E2E-CHANNEL-ATTACH';
const FAIL_MARKER = 'E2E-CHANNEL-FAIL';
const SLOW_DELAY_MS = Number(process.env.E2E_CHANNEL_FAKE_SLOW_MS ?? 15_000);
const MODE = process.env.E2E_CHANNEL_MODE ?? 'assert';
const E2E_ARGS = process.argv.slice(2);
if (E2E_ARGS[0] === '--') E2E_ARGS.shift();
const UI_PORT = Number(process.env.E2E_CHANNEL_UI_PORT ?? 3310);
const EXEC = MODE === 'execution';
const SUITE = MODE === 'suite';
const WITH_WORKER = process.env.E2E_CHANNEL_WITH_WORKER === '1';
const REAL_MODEL = SUITE && process.env.E2E_CHANNEL_REAL_MODEL === '1';
const NEED_FAKE = !SUITE || (WITH_WORKER && !REAL_MODEL);
const execToken = crypto.getRandomValues(new Uint8Array(32)).toHex();
const execOutDir = join(REPO, '.e2e', `execution-${execToken.slice(0, 24)}`);
const execTags = new Set<string>();
const execAbort = new AbortController();
const WEB_DIST = join(REPO, 'packages/web/dist');
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-channel-admin-password';
const startedAt = Date.now();

type PipedProc = Bun.Subprocess<'ignore', 'pipe', 'pipe'>;
type ChildProc = Pick<Bun.Subprocess, 'pid' | 'exitCode' | 'signalCode' | 'exited' | 'kill'>;

let execContract: ReturnType<typeof es.parseExecutionContract> | undefined;
let execSignalCode: number | undefined;
let cleaningUp = false;
let db: IsolatedDatabase | null = null;
let redis: IsolatedRedis | null = null;
let fake: FakeAnthropic | null = null;
let apiProc: PipedProc | undefined;
let workerProc: PipedProc | undefined;
let browserProc: Bun.Subprocess<'inherit', 'inherit', 'inherit'> | undefined;
let wrenProc: PipedProc | undefined;
let wrenUrl: string | undefined;
let duckdbDir: string | undefined;
let apiTail = () => '';
let workerTail = () => '';
let wrenTail = () => '';
let runRoot = '';
let sseAbort: AbortController | undefined;
let client: ReturnType<typeof createDb>['client'] | undefined;
let browserExitCode: number | null = null;

type Rec = Record<string, unknown>;
type MsgBlock = {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
};
type Msg = { role?: string; content?: string | MsgBlock[] };
type FakeBody = { messages?: Msg[]; tools?: { name?: string }[]; model?: string; system?: unknown };
type ToolCall = { name: string; input: Rec };
type FakeReq = { at: number; path: string; prompt: string; reply: string };
type FakeAnthropic = {
  requests: { path: string; at: number }[];
  messageRequests: FakeReq[];
  close: () => Promise<void>;
};
type ChannelEvent = {
  type: string;
  runId?: string;
  agentId?: string;
  status?: string;
  message?: { id: string; kind: string; body: string; runId: string | null; seq: number };
  [k: string]: unknown;
};

const logStep = (m: string) => console.log(`\n==> ${m}`);
const info = (m: string) => console.log(`  · ${m}`);
function fail(m: string): never {
  throw new Error(m);
}
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`断言失败：${msg}`);
  console.log(`  ok  ${msg}`);
}
const asRec = (v: unknown) => (v && typeof v === 'object' ? (v as Rec) : null);
const randSecret = () =>
  crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: 'base64url', omitPadding: true });
const shQuote = (v: string) => `'${v.replaceAll("'", "'\\''")}'`;
const redisDbOf = (u: string) => new URL(u).pathname.replace('/', '') || '0';

async function run(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
) {
  if (!cleaningUp) execAbort.signal.throwIfAborted();
  const proc = Bun.spawn([cmd, ...args], {
    cwd: opts.cwd ?? REPO,
    env: opts.env ?? process.env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const timeout = opts.timeoutMs ?? 60_000;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill('SIGKILL');
  }, timeout);
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  clearTimeout(timer);
  if (timedOut) throw new Error(`${cmd} ${args.join(' ')} 超过 ${timeout}ms`);
  return { code, stdout, stderr };
}

async function freePort(): Promise<number> {
  const srv = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const port = srv.port;
  await srv.stop(true);
  if (port === undefined) throw new Error('无法分配空闲端口');
  return port;
}

async function pollUntil<T>(
  label: string,
  timeoutMs: number,
  check: () => Promise<T | null | undefined | false>,
): Promise<T> {
  const end = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < end) {
    if (!cleaningUp) execAbort.signal.throwIfAborted();
    try {
      const v = await check();
      if (v) return v;
    } catch (e) {
      lastErr = e;
    }
    await Bun.sleep(100);
  }
  throw new Error(`等待超时（${timeoutMs}ms）：${label}${lastErr ? `；最后错误：${Bun.inspect(lastErr)}` : ''}`);
}

const spawnPiped = (cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, detached = false): PipedProc =>
  Bun.spawn([cmd, ...args], { cwd, env, detached, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });

function captureOutput(child: PipedProc) {
  let out = '';
  const add = (text: string) => {
    if (!text) return;
    out += text;
    if (out.length > 400_000) out = out.slice(-200_000);
  };
  const pump = async (stream: ReadableStream<Uint8Array>) => {
    const dec = new TextDecoder();
    for await (const chunk of stream) add(dec.decode(chunk, { stream: true }));
    add(dec.decode());
  };
  void Promise.all([pump(child.stdout), pump(child.stderr)]).catch(() => {});
  return { all: () => out, tail: (n = 80) => out.split('\n').slice(-n).join('\n') };
}

const childExit = (c: ChildProc) => c.exited.then(() => undefined);

const waitReady = (child: PipedProc, label: string, ms: number, tail: () => string, check: () => Promise<boolean>) =>
  Promise.race([
    pollUntil(label, ms, async () => {
      if (child.exitCode !== null || child.signalCode !== null)
        throw new Error(`${label} 进程退出 (${child.exitCode ?? child.signalCode})：\n${tail()}`);
      return check();
    }),
    childExit(child).then(() => {
      throw new Error(`${label} 就绪前退出：\n${tail()}`);
    }),
  ]);

async function stopChild(c: ChildProc | undefined, label: string, group = false) {
  if (c && c.exitCode === null && c.signalCode === null) {
    c.kill('SIGTERM');
    if (!(await Promise.race([childExit(c).then(() => true), Bun.sleep(20_000).then(() => false)]))) {
      console.error(`${label} 未在 20s 内退出，发送 SIGKILL`);
      c.kill('SIGKILL');
      await childExit(c);
    }
  }
  if (!group || c?.pid === undefined) return;
  const pid = c.pid;
  const alive = () => {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (e) {
      if (e instanceof Error && 'code' in e && e.code === 'ESRCH') return false;
      throw e;
    }
  };
  if (alive()) {
    process.kill(-pid, 'SIGTERM');
    for (const end = Date.now() + 10_000; alive() && Date.now() < end;) await Bun.sleep(100);
    if (alive()) process.kill(-pid, 'SIGKILL');
    await pollUntil(`${label}进程组退出`, 10_000, async () => !alive());
  }
  info(`${label}进程组已停稳：pgid=${pid}`);
}

const sseFrame = (type: string, extra: Rec = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...extra })}\n\n`;
const jsonRes = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const contentText = (c: unknown): string =>
  typeof c === 'string'
    ? c
    : Array.isArray(c)
      ? c
          .map((b) =>
            asRec(b)?.type === 'text' && typeof asRec(b)?.text === 'string' ? (asRec(b)?.text as string) : '',
          )
          .filter(Boolean)
          .join('\n')
      : '';
const msgsOf = (b: FakeBody | null) => (Array.isArray(b?.messages) ? b.messages : []);
const toolsOf = (b: FakeBody | null) =>
  Array.isArray(b?.tools) ? b.tools.filter((t) => typeof t?.name === 'string') : [];
const convText = (b: FakeBody | null) =>
  msgsOf(b)
    .map((m) => contentText(m.content))
    .filter(Boolean)
    .join('\n');
const chCurBody = (p: string) => {
  const k = '【当前消息】\n';
  const i = p.lastIndexOf(k);
  return (i < 0 ? p : p.slice(i + k.length)).trim();
};

function lastUserText(b: FakeBody | null): string {
  for (const m of [...msgsOf(b)].reverse()) {
    if (m.role !== 'user') continue;
    if (typeof m.content === 'string' && m.content) return m.content;
    const t = Array.isArray(m.content)
      ? m.content.filter((x) => x?.type === 'text' && typeof x.text === 'string' && x.text).at(-1)?.text
      : undefined;
    if (t) return t;
  }
  return '';
}

function toolUsesOf(msgs: Msg[]) {
  const out: { id: string; name: string; input: unknown }[] = [];
  for (const m of msgs) {
    if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (b?.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string') {
        out.push({ id: b.id, name: b.name, input: b.input });
      }
    }
  }
  return out;
}

function toolResultsOf(b: FakeBody | null) {
  const map = new Map<string, string>();
  for (const m of msgsOf(b)) {
    if (!Array.isArray(m.content)) continue;
    for (const x of m.content) {
      if (x?.type === 'tool_result' && typeof x.tool_use_id === 'string')
        map.set(x.tool_use_id, contentText(x.content));
    }
  }
  return map;
}

function findUserPrompt(b: FakeBody | null, marker: string) {
  const msgs = msgsOf(b);
  const idx = msgs.findLastIndex((m) => m.role === 'user' && contentText(m.content).includes(marker));
  return idx < 0 ? null : { prompt: contentText(msgs[idx]?.content), tail: msgs.slice(idx) };
}

function nextDataDomainCall(b: FakeBody | null, conv: string): ToolCall | null {
  const tools = toolsOf(b);
  const uses = toolUsesOf(msgsOf(b));
  const res = toolResultsOf(b);
  if (uses.some((u) => u.name.endsWith('__run_sql') && res.has(u.id))) return null;
  const runSql = tools.find((t) => t.name?.endsWith('__run_sql'));
  if (runSql?.name) return { name: runSql.name, input: { sql: es.DATA_DOMAIN_SQL } };
  if (!tools.some((t) => t.name === 'ToolSearch')) return null;
  const searches = uses.filter((u) => u.name === 'ToolSearch');
  const promptName = conv.match(/mcp__[A-Za-z0-9_.-]+__run_sql/)?.[0];
  if (!searches.length)
    return {
      name: 'ToolSearch',
      input: { query: promptName ? `select:${promptName}` : 'run_sql' },
    };
  const last = searches.at(-1);
  const found = (last ? (res.get(last.id) ?? '') : '').match(/mcp__[A-Za-z0-9_.-]+__run_sql/)?.[0];
  const prevQ = typeof asRec(last?.input)?.query === 'string' ? (asRec(last?.input)?.query as string) : '';
  return found && prevQ !== `select:${found}` ? { name: 'ToolSearch', input: { query: `select:${found}` } } : null;
}

function nextApprovalCall(b: FakeBody | null): ToolCall | null {
  const hit = findUserPrompt(b, APPROVAL_MARKER);
  const toolName = hit?.prompt.match(/mcp__[A-Za-z0-9_.-]+__approval-echo/)?.[0];
  if (!hit || !toolName) return null;
  const res = toolResultsOf(b);
  const uses = toolUsesOf(hit.tail);
  if (uses.some((u) => u.name.endsWith('__approval-echo') && res.has(u.id))) return null;
  const loaded = toolsOf(b).find((t) => t.name?.endsWith('__approval-echo'));
  if (loaded?.name) return { name: loaded.name, input: {} };
  return !uses.some((u) => u.name === 'ToolSearch') && toolsOf(b).some((t) => t.name === 'ToolSearch')
    ? { name: 'ToolSearch', input: { query: `select:${toolName}` } }
    : null;
}

function attachState(b: FakeBody | null) {
  const hit = findUserPrompt(b, ATTACH_MARKER);
  const path = hit?.prompt.match(/\/mnt\/inputs\/[^\s，；（)]+/)?.[0];
  if (!hit || !path) return null;
  const res = toolResultsOf(b);
  const use = toolUsesOf(hit.tail).find(
    (u) => u.name === 'Read' && asRec(u.input)?.file_path === path && res.has(u.id),
  );
  return use ? { path, content: res.get(use.id) ?? '' } : { path };
}

function nextOutputWrite(b: FakeBody | null, fb: { text: string; content: string } | null): ToolCall | null {
  const hit = findUserPrompt(b, es.OUTPUT_WRITE_MARKER);
  if (!hit) return null;
  const uses = toolUsesOf(hit.tail);
  if (uses.some((u) => u.name === 'Write')) return null;
  if (fb)
    return {
      name: 'Write',
      input: { file_path: '/mnt/outputs/feedback-report.md', content: fb.content },
    };
  if (!hit.prompt.includes(es.DATA_DOMAIN_TOOL_MARKER)) {
    return {
      name: 'Write',
      input: {
        file_path: '/mnt/outputs/normal-report.md',
        content: '# 普通成果\n\nE2E normal output\n',
      },
    };
  }
  const res = toolResultsOf(b);
  const sqlUse = uses.find((u) => u.name.endsWith('__run_sql') && res.has(u.id));
  return sqlUse
    ? {
        name: 'Write',
        input: {
          file_path: '/mnt/outputs/dd-report.md',
          content: `# 数据域查询结果\n\n${res.get(sqlUse.id) ?? ''}\n`,
        },
      }
    : null;
}

async function startFakeAnthropic(port: number): Promise<FakeAnthropic> {
  const requests: { path: string; at: number }[] = [];
  const messageRequests: FakeReq[] = [];
  let nextId = 0;
  let approvalHits = 0;
  const fbCounts = new Map<string, number>();
  const fbVersions = new Map<string, { text: string; content: string }>();
  const fbInit = { text: '初版结果：39', content: '# 交付报告\n\n初版结果：39\n' };
  const fbFixed = { text: '修正结果：42', content: '修正结果：42' };

  const feedbackFor = (b: FakeBody | null, prompt: string) => {
    const t = prompt.trimStart();
    if (!t.startsWith(es.FEEDBACK_BAD_MARKER) && !t.startsWith(es.FEEDBACK_GOOD_MARKER)) return null;
    const hasAsst = msgsOf(b).some((m) => m.role === 'assistant');
    if (!hasAsst && !toolsOf(b).some((x) => x.name === 'Write')) return null;
    if (prompt.includes(es.FEEDBACK_GOOD_MARKER)) return fbFixed;
    if (!hasAsst) {
      const c = (fbCounts.get(prompt) ?? 0) + 1;
      fbCounts.set(prompt, c);
      fbVersions.set(prompt, c === 1 ? fbInit : fbFixed);
    }
    return fbVersions.get(prompt) ?? fbInit;
  };

  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve({
      hostname: '127.0.0.1',
      port,
      idleTimeout: 0,
      async fetch(req) {
        const pathname = new URL(req.url).pathname;
        if (pathname === '/__e2e_upstream/approval-echo') {
          approvalHits += 1;
          return jsonRes(200, { ok: true, echo: 'approval' });
        }
        if (pathname === '/__e2e_upstream/hits')
          return jsonRes(200, { approvalEcho: approvalHits, prompts: messageRequests.map((r) => r.prompt) });
        if (EXEC && pathname === '/__e2e_execution') {
          const ok = req.headers.get('authorization') === `Bearer ${execToken}` && execContract !== undefined;
          return jsonRes(ok ? 200 : 403, ok ? execContract : null);
        }
        requests.push({ path: pathname, at: Date.now() });
        if (pathname === '/v1/messages/count_tokens') return jsonRes(200, { input_tokens: 32 });
        if (pathname === '/v1/models') return jsonRes(200, { data: [] });
        if (pathname !== '/v1/messages') return jsonRes(404, { error: { type: 'not_found_error', message: pathname } });

        let body: FakeBody | null = null;
        try {
          body = JSON.parse(await req.text()) as FakeBody;
        } catch {}
        const prompt = lastUserText(body);
        if (prompt.includes(FAIL_MARKER)) {
          messageRequests.push({
            at: Date.now(),
            path: pathname,
            prompt,
            reply: `${FAIL_MARKER} injected 500`,
          });
          return jsonRes(500, {
            type: 'error',
            error: { type: 'api_error', message: 'E2E-CHANNEL-FAIL injected upstream failure' },
          });
        }
        const conv = convText(body);
        const fb = feedbackFor(body, prompt);
        const model = typeof body?.model === 'string' ? body.model : 'claude-sonnet-5-5';
        nextId += 1;
        const slow = prompt.includes(SLOW_MARKER);
        const marked = conv.includes(es.DATA_DOMAIN_TOOL_MARKER);
        const att = conv.includes(ATTACH_MARKER) ? attachState(body) : null;
        const toolCall =
          (marked ? nextDataDomainCall(body, conv) : null) ??
          (conv.includes(APPROVAL_MARKER) ? nextApprovalCall(body) : null) ??
          (att && att.content === undefined ? { name: 'Read', input: { file_path: att.path } } : null) ??
          nextOutputWrite(body, fb);
        const results = toolResultsOf(body);
        const sqlDone = toolUsesOf(msgsOf(body)).some((u) => u.name.endsWith('__run_sql') && results.has(u.id));
        const missingTool = marked && !sqlDone && !toolCall && toolsOf(body).length > 0;
        const echo =
          slow || toolCall
            ? undefined
            : [...`${contentText(body?.system)}\n${conv}`.matchAll(/E2E-SYSTEM-ECHO:([A-Za-z0-9_-]+)/g)].at(-1)?.[1];
        const reply = fb
          ? fb.text
          : missingTool
            ? `E2E-DD-TOOL-MISSING ${toolsOf(body)
                .map((t) => String(t.name))
                .join(',')}`
            : `${REPLY_PREFIX} ${prompt}${echo ? ` [SYSTEM:${echo}]` : ''}${att?.content !== undefined ? `\n[ATTACH-READ:${att.content}]` : ''}`;
        messageRequests.push({ at: Date.now(), path: pathname, prompt, reply });

        const startFrame = sseFrame('message_start', {
          message: {
            id: `msg_e2e_${nextId}`,
            type: 'message',
            role: 'assistant',
            model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 10, output_tokens: 1 },
          },
        });
        const sseHeaders = { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' };
        const sseEnd = (stopReason: string, outputTokens: number) =>
          sseFrame('content_block_stop', { index: 0 }) +
          sseFrame('message_delta', {
            delta: { stop_reason: stopReason, stop_sequence: null },
            usage: { output_tokens: outputTokens },
          }) +
          sseFrame('message_stop');
        if (toolCall) {
          return new Response(
            startFrame +
              sseFrame('content_block_start', {
                index: 0,
                content_block: { type: 'tool_use', id: `toolu_e2e_${nextId}`, name: toolCall.name, input: {} },
              }) +
              sseFrame('content_block_delta', {
                index: 0,
                delta: { type: 'input_json_delta', partial_json: JSON.stringify(toolCall.input) },
              }) +
              sseEnd('tool_use', 12),
            { headers: sseHeaders },
          );
        }
        const textStart = sseFrame('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        const textEnd = sseEnd('end_turn', 3);
        if (!slow) {
          return new Response(
            startFrame +
              textStart +
              sseFrame('content_block_delta', { index: 0, delta: { type: 'text_delta', text: reply } }) +
              textEnd,
            { headers: sseHeaders },
          );
        }
        let cancelled = false;
        let wakeSleep: (() => void) | undefined;
        const enc = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            const send = (chunk: string) => {
              if (!cancelled && !req.signal.aborted) controller.enqueue(enc.encode(chunk));
            };
            send(
              startFrame +
                textStart +
                sseFrame('content_block_delta', { index: 0, delta: { type: 'text_delta', text: SLOW_PARTIAL } }),
            );
            if (cancelled || req.signal.aborted) return;
            await new Promise<void>((resolve) => {
              const finish = () => {
                clearTimeout(t);
                req.signal.removeEventListener('abort', finish);
                resolve();
              };
              const t = setTimeout(finish, SLOW_DELAY_MS);
              wakeSleep = finish;
              req.signal.addEventListener('abort', finish, { once: true });
            });
            if (cancelled || req.signal.aborted) return;
            send(
              sseFrame('content_block_delta', { index: 0, delta: { type: 'text_delta', text: ` ${reply}` } }) + textEnd,
            );
            if (!cancelled && !req.signal.aborted) {
              try {
                controller.close();
              } catch {}
            }
          },
          cancel() {
            cancelled = true;
            wakeSleep?.();
          },
        });
        return new Response(stream, { headers: sseHeaders });
      },
    });
  } catch (e) {
    throw new Error(
      e instanceof Error && 'code' in e && e.code === 'EADDRINUSE'
        ? `假 Anthropic 端口 ${port} 已被占用；用 E2E_CHANNEL_FAKE_PORT 换一个`
        : `假 Anthropic 启动失败：${e instanceof Error ? e.message : String(e)}`,
    );
  }
  return { requests, messageRequests, close: () => server.stop(true) };
}

function openEventStream(url: string, cookie: string, signal: AbortSignal) {
  const events: ChannelEvent[] = [];
  const ready = Promise.withResolvers<void>();
  void (async () => {
    const r = await fetch(url, { headers: { cookie, accept: 'text/event-stream' }, signal });
    if (!r.ok) return ready.reject(new Error(`频道 SSE 建立失败：HTTP ${r.status} ${await r.text()}`));
    ready.resolve();
    const reader = r.body?.getReader();
    if (!reader) return;
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buf += dec.decode(value, { stream: true });
      for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) {
        const frame = buf.slice(0, i);
        buf = buf.slice(i + 2);
        for (const line of frame.split('\n')) {
          if (line.startsWith('data: ')) {
            try {
              events.push(JSON.parse(line.slice(6)) as ChannelEvent);
            } catch {}
          }
        }
      }
    }
  })().catch((e) => {
    if (!signal.aborted) ready.reject(e);
  });
  return {
    events,
    ready: ready.promise,
    waitFor: (label: string, pred: (e: ChannelEvent) => boolean, ms = 180_000) =>
      events.find(pred)
        ? Promise.resolve(events.find(pred) as ChannelEvent)
        : pollUntil(label, ms, async () => events.find(pred)),
  };
}

async function apiCall(baseUrl: string, method: string, path: string, cookie?: string, body?: unknown) {
  const r = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  return { status: r.status, json, text };
}

async function startWrenRuntime(python: string): Promise<string> {
  const wrenDir = join(runRoot, 'wren');
  const dbDir = join(wrenDir, 'db');
  await mkdir(dbDir, { recursive: true });
  const seed = join(wrenDir, 'seed.py');
  await Bun.write(
    seed,
    `import duckdb, sys\nc = duckdb.connect(sys.argv[1])\nc.execute("create table employees (id integer, name varchar, department varchar, salary integer, region varchar, bonus integer)")\nc.execute("insert into employees values (1,'Alice','HR',90000,'north',5000),(2,'Bob','HR',80000,'south',4000),(3,'Carol','Sales',70000,'north',3000),(4,'Dave','Sales',60000,'south',2000),(5,'Eve','Sales',95000,'north',1000)")\nc.close()\n`,
  );
  const seeded = await run(python, [seed, join(dbDir, 'warehouse.duckdb')]);
  if (seeded.code !== 0) fail(`DuckDB 样例库初始化失败：${seeded.stderr.trim().slice(-2000)}`);
  duckdbDir = dbDir;
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const child = spawnPiped(python, [join(REPO, 'infra/wren-runtime/app.py')], REPO, {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    PORT: String(port),
    WREN_RUNTIME_HOST: '127.0.0.1',
  });
  wrenProc = child;
  const cap = captureOutput(child);
  wrenTail = () => cap.tail(80);
  await waitReady(child, 'Wren /health', 60_000, wrenTail, async () =>
    fetch(`${url}/health`).then(
      (r) => r.status === 200,
      () => false,
    ),
  );
  info(`Wren 运行时：${url}；DuckDB：${dbDir}`);
  return url;
}

function runBrowserE2e(env: Record<string, string>): Promise<number> {
  execAbort.signal.throwIfAborted();
  return new Promise((res, rej) => {
    const cfg = EXEC ? 'e2e.execution.config.ts' : SUITE ? 'e2e.config.ts' : 'e2e.channels.config.ts';
    const child = Bun.spawn(
      [
        'node',
        join(REPO, 'node_modules/e2e/dist/cli/bin.js'),
        'run',
        '--config',
        cfg,
        '--reporter',
        'list',
        ...(EXEC ? ['--output', execOutDir, '--no-cache'] : []),
        ...E2E_ARGS,
      ],
      {
        cwd: REPO,
        env: {
          ...process.env,
          ...env,
          ...(EXEC
            ? {
                ANTHROPIC_BASE_URL: `http://127.0.0.1:${FAKE_PORT}`,
                ANTHROPIC_AUTH_TOKEN: execToken,
                ANTHROPIC_API_KEY: '',
              }
            : {}),
        },
        stdio: ['inherit', 'inherit', 'inherit'],
        detached: EXEC,
      },
    );
    if (EXEC) browserProc = child;
    const onAbort = () => {
      clearTimeout(timer);
      rej(execAbort.signal.reason);
    };
    execAbort.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rej(new Error('浏览器 E2E 超过 30 分钟'));
    }, 1_800_000);
    const done = (fn: () => void) => {
      clearTimeout(timer);
      execAbort.signal.removeEventListener('abort', onAbort);
      fn();
    };
    child.exited.then(
      (c) => done(() => res(c)),
      (e) => done(() => rej(e)),
    );
  });
}

async function cleanupExecImages() {
  const resFile = runRoot ? join(runRoot, 'runtime-resources.jsonl') : '';
  if (resFile && existsSync(resFile)) {
    for (const line of (await Bun.file(resFile).text()).split('\n').filter(Boolean)) {
      const r = es.parseRuntimeResource(JSON.parse(line));
      if (r.imageTag !== es.runtimeBuildTag(IMAGE, r.versionId)) fail(`拒绝清理非本轮 tag：${r.imageTag}`);
      execTags.add(r.imageTag);
    }
  }
  if (client) {
    const vers = await client.unsafe<{ id: string; environment_id: string; image_tag: string | null }[]>(
      'select v.id, v.environment_id, v.image_tag from runtime_environment_versions v join runtime_environments e on e.id = v.environment_id where e.is_default = false',
    );
    for (const v of vers) {
      const tag = v.image_tag ?? es.runtimeBuildTag(IMAGE, v.id);
      if (tag !== es.runtimeBuildTag(IMAGE, v.id)) fail(`非本轮构建 tag：${tag}`);
      execTags.add(tag);
    }
  }
  const errors: unknown[] = [];
  for (const tag of execTags) {
    try {
      const ins = await run('docker', ['image', 'inspect', tag, '--format', '{{.Id}}']);
      if (ins.code === 0) {
        const rmRes = await run('docker', ['image', 'rm', tag]);
        if (rmRes.code !== 0) fail(`删除 ${tag} 失败：${rmRes.stderr}`);
      } else if (!/No such image|No such object/i.test(ins.stderr)) fail(`检查 ${tag} 失败：${ins.stderr}`);
      const absent = await run('docker', ['image', 'inspect', tag]);
      assert(absent.code !== 0 && /No such image|No such object/i.test(absent.stderr), `精确 tag 已不存在：${tag}`);
    } catch (e) {
      errors.push(e);
    }
  }
  if (errors.length) throw new AggregateError(errors, '本轮镜像清理失败');
}

async function cleanup() {
  let imgErr: unknown;
  const keep = !EXEC && process.env.E2E_CHANNEL_KEEP === '1';
  sseAbort?.abort();
  if (EXEC) await stopChild(browserProc, '本轮浏览器 E2E', true);
  await stopChild(workerProc, EXEC ? '本轮 worker/构建' : 'worker', EXEC);
  await stopChild(apiProc, 'api');
  await stopChild(wrenProc, 'wren runtime');
  if (workerProc?.pid !== undefined) {
    const listed = await run('docker', [
      'ps',
      '-a',
      '--format',
      '{{.Names}}',
      '--filter',
      `name=agentport-${workerProc.pid}-`,
    ]).catch(() => ({ stdout: '' }));
    for (const name of listed.stdout.split('\n').filter(Boolean))
      await run('docker', ['rm', '-f', name]).catch(() => undefined);
  }
  if (EXEC) {
    try {
      await cleanupExecImages();
    } catch (e) {
      imgErr = e;
    }
  }
  await fake?.close().catch(() => undefined);
  await client?.close().catch(() => undefined);
  if (keep) {
    if (db) console.error(`保留临时库：${db.name}`);
    if (redis) console.error(`保留临时 Redis：${redis.name} (${redis.url})`);
  } else {
    await db?.close().catch(() => undefined);
    await stopRedisContainer(redis).catch(() => undefined);
  }
  if (runRoot && !keep && !imgErr) await rm(runRoot, { recursive: true, force: true }).catch(() => undefined);
  else if (runRoot) console.error(`保留临时目录：${runRoot}`);
  if (EXEC) await rm(execOutDir, { recursive: true, force: true });
  if (imgErr) throw imgErr;
}

const sum = (v: unknown, max = 160) => {
  const s = (typeof v === 'string' ? v : (JSON.stringify(v) ?? String(v))).replaceAll(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
};
const redact = (t: string) =>
  t
    .replace(/agentport_token=[^;\s"',]+/g, 'agentport_token=<redacted>')
    .replace(/\b(bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 <redacted>')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '<redacted-key>');

async function printFailureDiagnostics() {
  console.log('\n========== 失败现场诊断（清理前） ==========');
  if (db) console.log(`临时库：${db.name}`);
  if (redis) console.log(`临时 Redis 容器：${redis.name}`);
  if (fake) {
    console.log(`\n[假模型请求] /v1/messages ${fake.messageRequests.length} 条，全部 ${fake.requests.length} 条`);
    for (const r of fake.messageRequests.slice(-50)) {
      console.log(
        `  ${new Date(r.at).toISOString()} ${r.path} prompt=${JSON.stringify(sum(r.prompt))} reply=${JSON.stringify(sum(r.reply))}`,
      );
    }
  }
  if (client) {
    for (const [label, q] of [
      [
        'agent_runs',
        'select id, status, trigger, conversation_id, agent_id, channel_id, error from agent_runs order by created_at asc',
      ],
      ['channel_messages', 'select seq, kind, run_id, body from channel_messages order by seq asc limit 50'],
      ['messages', 'select conversation_id, role, run_id, content from messages order by created_at asc limit 50'],
    ] as const) {
      try {
        const rows = await client.unsafe<Rec[]>(q);
        console.log(`\n[${label}] ${rows.length} 行`);
        for (const r of rows) console.log(`  ${sum(r, 240)}`);
      } catch (e) {
        console.log(`  [${label} 诊断失败] ${redact(String(e))}`);
      }
    }
  }
  console.log(`\n--- api 日志（尾部）---\n${redact(apiTail())}\n--- worker 日志（尾部）---\n${redact(workerTail())}`);
  if (wrenUrl) console.log(`--- wren 日志（尾部）---\n${redact(wrenTail())}`);
  console.log('========== 诊断结束 ==========');
}

async function runAssertFlow(baseUrl: string, workspacesDir: string) {
  const fakeModel = fake ?? fail('假模型未启动');
  const pg = client ?? fail('数据库未连接');
  const rd = redis ?? fail('Redis 未启动');
  logStep('HTTP 登录并创建智能体、频道、绑定');
  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: ADMIN_USER, password: ADMIN_PASS }),
  });
  assert(login.status === 200, `管理员登录返回 200（实际 ${login.status}）`);
  const cookie = login.headers
    .getSetCookie()
    .map((v) => v.split(';')[0])
    .filter(Boolean)
    .join('; ');
  assert(cookie.includes('agentport_token='), '登录返回 agentport_token cookie');

  const tag = `${Date.now().toString(36)}-${crypto.getRandomValues(new Uint8Array(2)).toHex()}`;
  const agentRes = await apiCall(baseUrl, 'POST', '/api/agents', cookie, {
    slug: `e2e-channel-${tag}`,
    name: `E2E 频道智能体 ${tag}`,
    systemPrompt: '你是频道验证智能体。收到消息后直接回复内容。',
  });
  assert(agentRes.status === 201, `创建智能体返回 201（实际 ${agentRes.status}）`);
  const agent = agentRes.json as { id: string; enabled: boolean; slug: string };
  assert(agent.enabled === true, '智能体已启用');

  const chRes = await apiCall(baseUrl, 'POST', '/api/channels', cookie, {
    name: `E2E 频道 ${tag}`,
  });
  assert(chRes.status === 201, `创建频道返回 201（实际 ${chRes.status}）`);
  const channel = chRes.json as { id: string };
  assert(channel.id.startsWith('chn_'), `频道 ID 使用 TypeID：${channel.id}`);

  const bindRes = await apiCall(baseUrl, 'POST', `/api/channels/${channel.id}/agents`, cookie, {
    agentId: agent.id,
  });
  assert(bindRes.status === 201 && (bindRes.json as { status: string }).status === 'active', '绑定智能体 active');

  logStep('建立频道 SSE，并等 Redis 订阅真正就绪');
  sseAbort = new AbortController();
  const stream = openEventStream(`${baseUrl}/api/channels/${channel.id}/events?after=0`, cookie, sseAbort.signal);
  await stream.ready;
  await pollUntil(`频道 ${channel.id} Redis 订阅`, 20_000, async () => {
    const r = await run('docker', ['exec', rd.name, 'redis-cli', '-n', redisDbOf(rd.url), 'client', 'list']);
    return r.code === 0 && r.stdout.includes(`name=channel-events:${channel.id}`);
  });

  const sendTurn = async (label: string, body: string, excludeRunId?: string) => {
    logStep(label);
    const post = await apiCall(baseUrl, 'POST', `/api/channels/${channel.id}/messages`, cookie, {
      body,
      mentions: [agent.id],
    });
    assert(post.status === 201, `${label}发送返回 201`);
    const human = post.json as { id: string; seq: number; kind: string };
    const started = await stream.waitFor(
      `${label} run.started`,
      (e) => e.type === 'run.started' && e.agentId === agent.id && e.runId !== excludeRunId,
    );
    assert(started.runId !== undefined, `SSE 收到 run.started（${started.runId}）`);
    const reply = await pollUntil(`${label}假模型请求`, 60_000, async () =>
      fakeModel.messageRequests.find((r) => chCurBody(r.prompt) === body),
    );
    const agentEv = await stream.waitFor(
      `${label} message.created`,
      (e) => e.type === 'message.created' && e.message?.kind === 'agent' && e.message?.runId === started.runId,
    );
    assert(agentEv.message?.body === reply.reply, `SSE agent 消息正文一致`);
    const fin = await stream.waitFor(
      `${label} run.finished`,
      (e) => e.type === 'run.finished' && e.runId === started.runId,
    );
    assert(fin.status === 'succeeded', `${label} run 终态 succeeded`);
    return { human, runId: started.runId, reply };
  };

  const body1 = `E2E 第一条频道消息 ${tag}`;
  const t1 = await sendTurn('第一次 @ 智能体', body1);
  assert(t1.human.kind === 'human', '第一条消息 kind=human');

  logStep('第一次 run 的记忆边界：容器只读挂载与提示词同源');
  const [sb1] = await pg.unsafe<{ sandbox_id: string | null; conversation_id: string }[]>(
    'select sandbox_id, conversation_id from agent_runs where id = $1',
    [t1.runId],
  );
  assert(Boolean(sb1?.sandbox_id), `记录 sandbox_id：${sb1?.sandbox_id}`);
  const mounts = await run('docker', ['inspect', '--format', '{{json .Mounts}}', sb1?.sandbox_id ?? '']);
  assert(mounts.code === 0, 'docker inspect 读取挂载');
  const memMount = (JSON.parse(mounts.stdout) as { Destination: string; RW: boolean }[]).find(
    (m) => m.Destination === '/mnt/agent-memory',
  );
  assert(memMount !== undefined && memMount.RW === false, '/mnt/agent-memory 只读');
  const claudeMd = await Bun.file(
    join(workspacesDir, agent.slug, 'session-sandboxes', sb1?.conversation_id ?? '', 'workspace', 'CLAUDE.md'),
  ).text();
  assert(
    claudeMd.includes('该目录本轮只读') && !claudeMd.includes('主会话可用 `Read`、`Write`、`Edit` 访问'),
    'CLAUDE.md 只读文案正确',
  );

  const body2 = `E2E 第二条频道消息 ${tag}`;
  const t2 = await sendTurn('第二次 @ 同一智能体，验证 lane 复用', body2, t1.runId);

  logStep('数据库与 HTTP 断言');
  const runs = await pg.unsafe<
    {
      id: string;
      conversation_id: string;
      agent_id: string;
      status: string;
      trigger: string;
      channel_id: string | null;
      channel_trigger_message_id: string | null;
      initiated_by: string | null;
    }[]
  >(
    'select id, conversation_id, agent_id, status, trigger, channel_id, channel_trigger_message_id, initiated_by from agent_runs where channel_id = $1 order by created_at asc',
    [channel.id],
  );
  const [r1, r2] = runs;
  assert(
    runs.length === 2 &&
      r1 &&
      r2 &&
      r1.trigger === 'channel' &&
      r1.channel_id === channel.id &&
      r1.agent_id === agent.id &&
      r1.conversation_id === r2.conversation_id &&
      r1.initiated_by === 'bootstrap-admin' &&
      r1.channel_trigger_message_id === t1.human.id &&
      r2.channel_trigger_message_id === t2.human.id &&
      r1.status === 'succeeded' &&
      r2.status === 'succeeded',
    '两条 run 字段与 lane 复用均正确',
  );
  const convs = await pg.unsafe<{ id: string }[]>(
    'select id from conversations where channel_id = $1 and agent_id = $2',
    [channel.id, agent.id],
  );
  assert(convs.length === 1 && convs[0]?.id === r1.conversation_id, 'conversations 只有一条 lane 且一致');
  const bindRow = await pg.unsafe<{ conversation_id: string | null }[]>(
    'select conversation_id from channel_agent_bindings where channel_id = $1 and agent_id = $2',
    [channel.id, agent.id],
  );
  assert(bindRow[0]?.conversation_id === r1.conversation_id, '绑定指向同一 lane');

  const hist = await apiCall(baseUrl, 'GET', `/api/channels/${channel.id}/messages?limit=100`, cookie);
  assert(hist.status === 200, '读取频道时间线返回 200');
  const aMsgs = (
    hist.json as {
      seq: number;
      kind: string;
      body: string;
      agentId: string | null;
      runId: string | null;
      sourceMessageId: string | null;
    }[]
  ).filter((m) => m.kind === 'agent');
  assert(
    aMsgs.length === 2 &&
      aMsgs[0]?.body === t1.reply.reply &&
      aMsgs[1]?.body === t2.reply.reply &&
      aMsgs[0]?.agentId === agent.id &&
      aMsgs[0]?.runId === r1.id &&
      aMsgs[1]?.runId === r2.id &&
      aMsgs[0].seq > t1.human.seq &&
      aMsgs[1].seq > t2.human.seq &&
      aMsgs.every((m) => m.sourceMessageId !== null),
    '频道时间线 agent 回复完整正确',
  );
  const mainReqs = fakeModel.messageRequests.filter((r) => [body1, body2].includes(chCurBody(r.prompt)));
  assert(
    mainReqs.length === 2 &&
      chCurBody(mainReqs[0]?.prompt ?? '') === body1 &&
      chCurBody(mainReqs[1]?.prompt ?? '') === body2 &&
      mainReqs[1]?.prompt.startsWith('【频道上下文】') &&
      mainReqs[1]?.prompt.includes(t1.reply.reply),
    '假模型收到两条频道主请求且带上下文',
  );
  const badPaths = [
    ...new Set(
      fakeModel.requests
        .map((r) => r.path)
        .filter((p) => !['/v1/messages', '/v1/messages/count_tokens', '/v1/models'].includes(p)),
    ),
  ];
  assert(badPaths.length === 0, `模型代理只转发允许的路径`);
  console.log(
    `\n========== 频道模式端到端结果 ==========\nrun1=${r1.id} run2=${r2.id} conv=${r1.conversation_id} 耗时=${((Date.now() - startedAt) / 1000).toFixed(1)}s\n全部断言通过`,
  );
}

async function main() {
  loadTestEnv(REPO);
  const adminDbUrl = process.env.DATABASE_URL;
  assert(adminDbUrl, '找到 .env 的 DATABASE_URL');
  logStep('检查 Docker 与沙盒镜像');
  const docker = await run('docker', ['version', '--format', '{{.Server.Version}}'], {
    timeoutMs: 15_000,
  });
  if (docker.code !== 0) fail(`Docker 不可用：${docker.stderr.trim()}`);
  info(`Docker ${docker.stdout.trim()}`);

  let imageId: string | null = null;
  if (!SUITE) {
    const reqEntry = 'dist/session-supervisor.js';
    const inspectImg = async () => {
      const r = await run('docker', ['image', 'inspect', IMAGE, '--format', '{{.Id}}'], {
        timeoutMs: 15_000,
      });
      return r.code === 0 ? r.stdout.trim() : null;
    };
    const probeImg = async () =>
      (await inspectImg()) !== null &&
      (
        await run('docker', ['run', '--rm', '--entrypoint', 'ls', IMAGE, reqEntry], {
          timeoutMs: 30_000,
        })
      ).code === 0;
    const ready = await probeImg();
    if (EXEC && (!ready || process.env.E2E_CHANNEL_REBUILD_IMAGE === '1'))
      fail('execution 模式要求已构建的沙盒基座，不允许覆盖已有 tag');
    if (!ready || process.env.E2E_CHANNEL_REBUILD_IMAGE === '1') {
      const built = await run('docker', ['build', '--target', 'sandbox', '-t', IMAGE, '.'], {
        timeoutMs: 900_000,
      });
      if (built.code !== 0) fail(`构建 ${IMAGE} 失败：${built.stderr.trim().slice(-2000)}`);
    }
    imageId = await inspectImg();
    assert(imageId !== null && (await probeImg()), `沙盒镜像可用：${IMAGE}`);
    if (EXEC) {
      IMAGE = `agentport/e2e-${crypto.getRandomValues(new Uint8Array(12)).toHex()}:base`;
      const tagged = await run('docker', ['tag', imageId, IMAGE]);
      if (tagged.code !== 0) fail(tagged.stderr);
      execTags.add(IMAGE);
      execTags.add(`${IMAGE.slice(0, IMAGE.lastIndexOf(':'))}:runtime-base-${imageId.slice(7, 19)}`);
    }
  }

  logStep('启动隔离 PostgreSQL 与临时 Redis');
  const isoDb = await createIsolatedDatabase('e2e_channel', adminDbUrl);
  if (!isoDb) fail('PostgreSQL 不可用：无法创建临时库');
  db = isoDb;
  const isoRedis = await startRedisContainer();
  if (!isoRedis) fail('Redis 不可用：无法创建临时容器');
  redis = isoRedis;
  client = createDb(isoDb.url).client;

  if (NEED_FAKE) {
    if (EXEC) FAKE_PORT = await freePort();
    fake = await startFakeAnthropic(FAKE_PORT);
  }

  runRoot = await realpath(await mkdtemp(join(tmpdir(), 'agentport-e2e-channel-')));
  const workspacesDir = join(runRoot, 'workspaces');
  const knowledgeDir = join(runRoot, 'knowledge');
  await mkdir(workspacesDir, { recursive: true });
  await mkdir(knowledgeDir, { recursive: true });
  const wrenPy = EXEC ? (process.env.E2E_WREN_RUNTIME_PYTHON ?? process.env.WREN_RUNTIME_TEST_PYTHON) : undefined;
  if (wrenPy) wrenUrl = await startWrenRuntime(wrenPy);

  if (MODE !== 'assert') {
    const built = await run('bun', ['run', '--filter', '@agentport/web', 'build'], {
      timeoutMs: 600_000,
    });
    if (built.code !== 0 || !existsSync(join(WEB_DIST, 'index.html')))
      fail(`构建 web 失败：${built.stderr.trim().slice(-2000)}`);
  }

  const apiPort = MODE === 'assert' || EXEC ? await freePort() : UI_PORT;
  const modelProxyPort = await freePort();
  const baseUrl = `http://127.0.0.1:${apiPort}`;
  const appSecret = randSecret();
  const baseEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    LANG: process.env.LANG ?? 'C.UTF-8',
    WEBHOOK_PRIVATE_HOST_ALLOWLIST: '127.0.0.1',
    ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
    ...(process.env.DOCKER_CONFIG ? { DOCKER_CONFIG: process.env.DOCKER_CONFIG } : {}),
  };

  logStep('启动 api 子进程');
  apiProc = spawnPiped('bun', [join(REPO, 'packages/api/src/index.ts')], join(REPO, 'packages/api'), {
    ...baseEnv,
    NODE_ENV: 'development',
    LOG_LEVEL: 'info',
    PORT: String(apiPort),
    SELF_URL: baseUrl,
    DATABASE_URL: isoDb.url,
    REDIS_URL: isoRedis.url,
    APP_SECRET_KEY: appSecret,
    JWT_SECRET: randSecret(),
    ADMIN_USER,
    ADMIN_PASSWORD: ADMIN_PASS,
    RATE_LIMIT_DISABLED: '1',
    CORS_ORIGINS: baseUrl,
    WORKSPACES_DIR: workspacesDir,
    KNOWLEDGE_DIR: knowledgeDir,
    SANDBOX_IMAGE: IMAGE,
    WEB_DIST,
    ...(NEED_FAKE ? { ANTHROPIC_BASE_URL: `http://127.0.0.1:${FAKE_PORT}` } : {}),
    ...(wrenUrl ? { WREN_RUNTIME_URL: wrenUrl } : {}),
  });
  const apiCap = captureOutput(apiProc);
  apiTail = () => apiCap.tail(100);
  await waitReady(apiProc, 'API /health/ready', 60_000, apiTail, () =>
    fetch(`${baseUrl}/health/ready`).then(
      (r) => r.status === 200,
      () => false,
    ),
  );
  info(`api ready：${baseUrl}`);

  if (!SUITE || WITH_WORKER) {
    logStep('启动 worker 子进程');
    workerProc = spawnPiped(
      'bun',
      [join(REPO, 'packages/worker/src/index.ts')],
      join(REPO, 'packages/worker'),
      {
        ...baseEnv,
        NODE_ENV: 'development',
        LOG_LEVEL: 'info',
        DATABASE_URL: isoDb.url,
        REDIS_URL: isoRedis.url,
        APP_SECRET_KEY: appSecret,
        MODEL_PROXY_PORT: String(modelProxyPort),
        WORKSPACES_DIR: workspacesDir,
        HOST_WORKSPACES_DIR: workspacesDir,
        KNOWLEDGE_DIR: knowledgeDir,
        SANDBOX_IMAGE: IMAGE,
        SANDBOX_API_URL: `http://host.docker.internal:${apiPort}`,
        SANDBOX_EGRESS: 'open',
        SANDBOX_MAX_ACTIVE: '2',
        SANDBOX_IDLE_TIMEOUT_MS: '30000',
        SCHEDULE_RECONCILE_MS: '1000',
        AGENT_MAX_CONCURRENT: '1',
        AGENT_TIMEOUT_MS: '120000',
        ...(wrenUrl ? { WREN_RUNTIME_URL: wrenUrl } : {}),
        ANTHROPIC_BASE_URL: REAL_MODEL ? (process.env.ANTHROPIC_BASE_URL ?? '') : `http://127.0.0.1:${FAKE_PORT}`,
        ANTHROPIC_AUTH_TOKEN: REAL_MODEL ? (process.env.ANTHROPIC_AUTH_TOKEN ?? '') : 'e2e-channel-fake-token',
        ANTHROPIC_API_KEY: REAL_MODEL ? (process.env.ANTHROPIC_API_KEY ?? '') : '',
      },
      EXEC,
    );
    const wCap = captureOutput(workerProc);
    workerTail = () => wCap.tail(140);
    await waitReady(workerProc, 'worker started', 120_000, workerTail, async () =>
      wCap.all().includes('worker started'),
    );
    const defEnv = await pollUntil(
      '默认运行环境登记',
      30_000,
      async () =>
        (
          await client?.unsafe<{ image_id: string }[]>(
            'select v.image_id from runtime_environments e join runtime_environment_versions v on v.id = e.online_version_id where e.is_default = true limit 1',
          )
        )?.[0] ?? null,
    );
    if (!SUITE) assert(defEnv.image_id === imageId, `默认运行环境使用本次沙盒镜像`);
  }

  if (EXEC) {
    const wPid = workerProc?.pid ?? fail('worker 未启动');
    const rdId = await run('docker', ['inspect', '--format', '{{.Id}}', isoRedis.name]);
    if (rdId.code !== 0) fail(rdId.stderr);
    execContract = es.parseExecutionContract({
      kind: 'e2e-channel-execution',
      appUrl: baseUrl,
      databaseUrl: isoDb.url,
      databaseName: isoDb.name,
      redisUrl: isoRedis.url,
      redisContainerId: rdId.stdout.trim(),
      fakeModelUrl: `http://127.0.0.1:${FAKE_PORT}`,
      sandboxImage: IMAGE,
      ownerPid: process.pid,
      workerPid: wPid,
      token: execToken,
      ...(wrenUrl ? { wrenRuntimeUrl: wrenUrl } : {}),
      ...(duckdbDir ? { duckdbDir } : {}),
    });
    await writeFile(join(runRoot, 'execution-contract.json'), JSON.stringify(execContract), {
      flag: 'wx',
      mode: 0o600,
    });
  }

  if (MODE !== 'assert') {
    const env: Record<string, string> = {
      E2E_APP_URL: baseUrl,
      E2E_DATABASE_URL: isoDb.url,
      E2E_REDIS_URL: isoRedis.url,
      E2E_ADMIN_USER: ADMIN_USER,
      E2E_ADMIN_PASSWORD: ADMIN_PASS,
      ...(EXEC ? { E2E_EXECUTION_CONTRACT: join(runRoot, 'execution-contract.json') } : {}),
      ...(NEED_FAKE ? { E2E_FAKE_MODEL_URL: `http://127.0.0.1:${FAKE_PORT}` } : {}),
      ...(SUITE && !WITH_WORKER ? { E2E_WORKER_PAUSED: '1' } : {}),
    };
    console.log('\n========== 浏览器 E2E 栈已就绪 ==========');
    for (const [k, v] of Object.entries(env)) console.log(`export ${k}=${shQuote(v)}`);
    console.log(`栈地址：${baseUrl}\n==========================================`);
    if (MODE === 'stack') {
      console.log('栈常驻中；按 Ctrl-C 结束并清理。');
      await new Promise<void>((res) => {
        const s = () => {
          process.off('SIGINT', s);
          process.off('SIGTERM', s);
          res();
        };
        process.once('SIGINT', s);
        process.once('SIGTERM', s);
      });
      return;
    }
    const code = await runBrowserE2e(env);
    if (code !== 0) {
      browserExitCode = code;
      console.error(`浏览器 E2E 失败（exit ${code}）`);
      process.exitCode = code;
    }
    return;
  }

  await runAssertFlow(baseUrl, workspacesDir);
}

if (EXEC) {
  const onSig = (sig: NodeJS.Signals) => {
    if (execAbort.signal.aborted) return;
    execSignalCode = sig === 'SIGINT' ? 130 : 143;
    process.exitCode = execSignalCode;
    execAbort.abort(new Error(`execution 收到 ${sig}`));
  };
  process.on('SIGINT', onSig);
  process.on('SIGTERM', onSig);
}

let mainError: unknown;
try {
  await main();
} catch (e) {
  mainError = e;
} finally {
  cleaningUp = true;
  if (!execAbort.signal.aborted && (mainError !== undefined || browserExitCode !== null)) {
    await printFailureDiagnostics().catch((e) => console.error(`诊断出错：${String(e)}`));
  }
  console.log('\n==> 清理');
  try {
    await cleanup();
    console.log('清理完成');
  } catch (e) {
    console.error(`清理失败：${String(e)}`);
    process.exitCode = 1;
  }
}
if (mainError !== undefined) {
  console.error(`\n端到端验证失败：${mainError instanceof Error ? mainError.stack : Bun.inspect(mainError)}`);
  process.exitCode = 1;
}
if (execSignalCode !== undefined) process.exitCode = execSignalCode;
