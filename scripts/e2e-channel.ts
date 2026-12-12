#!/usr/bin/env bun

import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createDb } from '../packages/db/src/client.js';
import * as es from '../tests/support/execution-stack.js';
import * as e2eInfra from './e2e-infra.js';
import * as stack from './stack.js';
import { loadTestEnv } from './test-env.js';

let IMAGE = process.env.SANDBOX_IMAGE ?? 'agentport/sandbox:dev';
let FAKE_PORT = Number(process.env.E2E_CHANNEL_FAKE_PORT ?? 4318);
const SLOW_MS = Number(process.env.E2E_CHANNEL_FAKE_SLOW_MS ?? 15_000);
const MODE = process.env.E2E_CHANNEL_MODE ?? 'assert';
const E2E_ARGS = process.argv.slice(2);
if (E2E_ARGS[0] === '--') E2E_ARGS.shift();
const UI_PORT = Number(process.env.E2E_CHANNEL_UI_PORT ?? 3310);
const [EXEC, SUITE] = [MODE === 'execution', MODE === 'suite'];
const WITH_WORKER = process.env.E2E_CHANNEL_WITH_WORKER === '1';
const REAL_MODEL = SUITE && process.env.E2E_CHANNEL_REAL_MODEL === '1';
const NEED_FAKE = !SUITE || (WITH_WORKER && !REAL_MODEL);
const execToken = crypto.getRandomValues(new Uint8Array(32)).toHex();
const execOutDir = join(stack.REPO, '.e2e', `execution-${execToken.slice(0, 24)}`);
const execTags = new Set<string>();
const execAbort = new AbortController();
const WEB_DIST = join(stack.REPO, 'packages/web/dist');
const [ADMIN_USER, ADMIN_PASS, startedAt] = ['admin', 'e2e-channel-admin-password', Date.now()];

type Rec = Record<string, unknown>;
type Msg = { role?: string; content?: unknown };
type FakeReq = { at: number; path: string; prompt: string; reply: string };
type FakeModel = { requests: { path: string; at: number }[]; messageRequests: FakeReq[]; close: () => Promise<void> };
type Ev = { type: string; runId?: string; agentId?: string; status?: string; message?: Rec };
type Use = { id: string; name: string; input: unknown };

let [cleaningUp, runRoot] = [false, ''];
let execContract: ReturnType<typeof es.parseExecutionContract> | undefined;
let [execSignalCode, browserExitCode] = [undefined as number | undefined, null as number | null];
let db: e2eInfra.IsolatedDatabase | null = null;
let redis: e2eInfra.IsolatedRedis | null = null;
let fake: FakeModel | null = null;
let apiSvc: (stack.ManagedProc & { url: string }) | undefined;
let workerSvc: stack.ManagedProc | undefined;
let wrenSvc: stack.ManagedProc | undefined;
let browserProc: Bun.Subprocess<'inherit', 'inherit', 'inherit'> | undefined;
let [wrenUrl, duckdbDir] = [undefined as string | undefined, undefined as string | undefined];
let sseAbort: AbortController | undefined;
let client: ReturnType<typeof createDb>['client'] | undefined;

const fail = (m: string): never => {
  throw new Error(m);
};
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`断言失败：${msg}`);
  console.log(`  ok  ${msg}`);
}
const rec = (v: unknown) => (v && typeof v === 'object' ? (v as Rec) : null);
const sig = () => (cleaningUp ? undefined : execAbort.signal);
const run = (cmd: string, args: string[], ms = 60_000) => stack.runCmd(cmd, args, { timeoutMs: ms, signal: sig() });
const dk = (args: string[], ms = 60_000) => run('docker', args, ms);
const poll = <T>(l: string, ms: number, fn: () => Promise<T | null | undefined | false>) =>
  stack.pollUntil(l, ms, fn, sig());
const sse = (type: string, d: Rec = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`;
const jRes = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const txt = (c: unknown): string => {
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c
    .flatMap((b) => (rec(b)?.type === 'text' && typeof rec(b)?.text === 'string' ? [rec(b)?.text as string] : []))
    .join('\n');
};
const chBody = (p: string) =>
  (p.lastIndexOf('【当前消息】\n') < 0 ? p : p.slice(p.lastIndexOf('【当前消息】\n') + 7)).trim();
const usesIn = (msgs: Msg[]) => {
  const out: Use[] = [];
  for (const m of msgs)
    if (m.role === 'assistant' && Array.isArray(m.content))
      for (const b of m.content) {
        const r = rec(b);
        if (r?.type === 'tool_use' && typeof r.id === 'string' && typeof r.name === 'string')
          out.push({ id: r.id, name: r.name, input: r.input });
      }
  return out;
};
const findPrompt = (msgs: Msg[], marker: string) => {
  const i = msgs.findLastIndex((m) => m.role === 'user' && txt(m.content).includes(marker));
  return i < 0 ? null : { prompt: txt(msgs[i]?.content), tail: msgs.slice(i) };
};

function resolveCall(
  msgs: Msg[],
  tools: { name?: string }[],
  conv: string,
  res: Map<string, string>,
  att: { path: string; content?: string } | null,
  fb: { text: string; content: string } | null,
) {
  const pick = (uses: Use[], sfx: string, input: Rec, pName?: string, retry?: boolean) => {
    if (uses.some((u) => u.name.endsWith(sfx) && res.has(u.id))) return null;
    const loaded = tools.find((t) => t.name?.endsWith(sfx));
    if (loaded?.name) return { name: loaded.name, input };
    if (!tools.some((t) => t.name === 'ToolSearch')) return null;
    const ss = uses.filter((u) => u.name === 'ToolSearch');
    if (!ss.length) return { name: 'ToolSearch', input: { query: pName ? `select:${pName}` : sfx.slice(2) } };
    const last = retry ? ss.at(-1) : undefined;
    const found = (last ? (res.get(last.id) ?? '') : '').match(/mcp__[A-Za-z0-9_.-]+__run_sql/)?.[0];
    return found && rec(last?.input)?.query !== `select:${found}`
      ? { name: 'ToolSearch', input: { query: `select:${found}` } }
      : null;
  };
  if (conv.includes(es.DATA_DOMAIN_TOOL_MARKER)) {
    const m = conv.match(/mcp__[A-Za-z0-9_.-]+__run_sql/)?.[0];
    const hit = pick(usesIn(msgs), '__run_sql', { sql: es.DATA_DOMAIN_SQL }, m, true);
    if (hit) return hit;
  }
  const appHit = conv.includes('E2E-APPROVAL-TOOL') ? findPrompt(msgs, 'E2E-APPROVAL-TOOL') : null;
  const appName = appHit?.prompt.match(/mcp__[A-Za-z0-9_.-]+__approval-echo/)?.[0];
  if (appHit && appName) {
    const hit = pick(usesIn(appHit.tail), '__approval-echo', {}, appName);
    if (hit) return hit;
  }
  if (att && att.content === undefined) return { name: 'Read', input: { file_path: att.path } };
  const outHit = findPrompt(msgs, es.OUTPUT_WRITE_MARKER);
  const uses = outHit ? usesIn(outHit.tail) : [];
  if (!outHit || uses.some((u) => u.name === 'Write')) return null;
  const wr = (file_path: string, content: string) => ({ name: 'Write', input: { file_path, content } });
  if (fb) return wr('/mnt/outputs/feedback-report.md', fb.content);
  if (!outHit.prompt.includes(es.DATA_DOMAIN_TOOL_MARKER))
    return wr('/mnt/outputs/normal-report.md', '# 普通成果\n\nE2E normal output\n');
  const sqlUse = uses.find((u) => u.name.endsWith('__run_sql') && res.has(u.id));
  return sqlUse ? wr('/mnt/outputs/dd-report.md', `# 数据域查询结果\n\n${res.get(sqlUse.id) ?? ''}\n`) : null;
}

function startFakeAnthropic(port: number): FakeModel {
  const requests: { path: string; at: number }[] = [];
  const messageRequests: FakeReq[] = [];
  let [nextId, approvalHits] = [0, 0];
  const fbCounts = new Map<string, number>();
  const fbVersions = new Map<string, { text: string; content: string }>();
  const fbInit = { text: '初版结果：39', content: '# 交付报告\n\n初版结果：39\n' };
  const fbFixed = { text: '修正结果：42', content: '修正结果：42' };
  const sseRes = (b: string | ReadableStream<Uint8Array>) =>
    new Response(b, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } });
  const blk0 = (content_block: Rec) => sse('content_block_start', { index: 0, content_block });
  const dlt0 = (delta: Rec) => sse('content_block_delta', { index: 0, delta });
  const end0 = (stop_reason: string, output_tokens: number) =>
    sse('content_block_stop', { index: 0 }) +
    sse('message_delta', { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens } }) +
    sse('message_stop');

  const fetchHandler = async (req: Request) => {
    const p = new URL(req.url).pathname;
    if (p === '/__e2e_upstream/approval-echo') return jRes(200, { ok: true, echo: 'approval', hit: ++approvalHits });
    if (p === '/__e2e_upstream/hits')
      return jRes(200, { approvalEcho: approvalHits, prompts: messageRequests.map((r) => r.prompt) });
    if (EXEC && p === '/__e2e_execution') {
      const ok = req.headers.get('authorization') === `Bearer ${execToken}` && execContract !== undefined;
      return jRes(ok ? 200 : 403, ok ? execContract : null);
    }
    requests.push({ path: p, at: Date.now() });
    if (p === '/v1/messages/count_tokens') return jRes(200, { input_tokens: 32 });
    if (p === '/v1/models') return jRes(200, { data: [] });
    if (p !== '/v1/messages') return jRes(404, { error: { type: 'not_found_error', message: p } });

    const body = (await req.json().catch(() => null)) as Rec | null;
    const msgs = Array.isArray(body?.messages) ? (body.messages as Msg[]) : [];
    const tools = Array.isArray(body?.tools)
      ? (body.tools as { name?: string }[]).filter((t) => typeof t?.name === 'string')
      : [];
    const results = new Map<string, string>();
    const convParts: string[] = [];
    let [prompt, hasAsst] = ['', false];
    for (const m of msgs) {
      if (m.role === 'assistant') hasAsst = true;
      const t = txt(m.content);
      if (t) {
        convParts.push(t);
        if (m.role === 'user') prompt = t;
      }
      if (Array.isArray(m.content))
        for (const x of m.content) {
          const r = rec(x);
          if (r?.type === 'tool_result' && typeof r.tool_use_id === 'string')
            results.set(r.tool_use_id, txt(r.content));
        }
    }
    if (prompt.includes('E2E-CHANNEL-FAIL')) {
      messageRequests.push({ at: Date.now(), path: p, prompt, reply: 'E2E-CHANNEL-FAIL injected 400' });
      return jRes(400, {
        type: 'error',
        error: { type: 'invalid_request_error', message: 'E2E-CHANNEL-FAIL injected upstream failure' },
      });
    }
    const conv = convParts.join('\n');
    const trimP = prompt.replace(/^(?:\s*<system-reminder>[\s\S]*?<\/system-reminder>\s*)+/, '').trimStart();
    let fb: { text: string; content: string } | null = null;
    const isFb = trimP.startsWith(es.FEEDBACK_BAD_MARKER) || trimP.startsWith(es.FEEDBACK_GOOD_MARKER);
    if (isFb && (hasAsst || tools.some((x) => x.name === 'Write'))) {
      if (trimP.includes(es.FEEDBACK_GOOD_MARKER)) fb = fbFixed;
      else {
        if (!hasAsst) {
          const c = (fbCounts.get(trimP) ?? 0) + 1;
          fbCounts.set(trimP, c);
          fbVersions.set(trimP, c === 1 ? fbInit : fbFixed);
        }
        fb = fbVersions.get(trimP) ?? fbInit;
      }
    }
    const attHit = conv.includes('E2E-CHANNEL-ATTACH') ? findPrompt(msgs, 'E2E-CHANNEL-ATTACH') : null;
    const attPath = attHit?.prompt.match(/\/mnt\/inputs\/[^\s，；（)]+/)?.[0];
    const isAtt = (u: Use) => u.name === 'Read' && rec(u.input)?.file_path === attPath && results.has(u.id);
    const attUse = attHit && attPath ? usesIn(attHit.tail).find(isAtt) : undefined;
    const att = attPath ? { path: attPath, ...(attUse && { content: results.get(attUse.id) ?? '' }) } : null;
    const toolCall = resolveCall(msgs, tools, conv, results, att, fb);
    const slow = prompt.includes('E2E-CHANNEL-SLOW');
    const sqlDone = usesIn(msgs).some((u) => u.name.endsWith('__run_sql') && results.has(u.id));
    const missing = conv.includes(es.DATA_DOMAIN_TOOL_MARKER) && !sqlDone && !toolCall && tools.length > 0;
    const echoRe = /E2E-SYSTEM-ECHO:([A-Za-z0-9_-]+)/g;
    const echo = slow || toolCall ? undefined : [...`${txt(body?.system)}\n${conv}`.matchAll(echoRe)].at(-1)?.[1];
    const attTag = att?.content !== undefined ? `\n[ATTACH-READ:${att.content}]` : '';
    const reply = fb
      ? fb.text
      : missing
        ? `E2E-DD-TOOL-MISSING ${tools.map((t) => String(t.name)).join(',')}`
        : `E2E-CHANNEL-REPLY ${prompt}${echo ? ` [SYSTEM:${echo}]` : ''}${attTag}`;
    messageRequests.push({ at: Date.now(), path: p, prompt, reply });
    const id = ++nextId;
    const model = typeof body?.model === 'string' ? body.model : 'claude-sonnet-5-5';
    const m1 = { id: `msg_e2e_${id}`, type: 'message', role: 'assistant', model, content: [] };
    const m2 = { stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } };
    const head = sse('message_start', { message: { ...m1, ...m2 } });
    if (toolCall) {
      const s1 = blk0({ type: 'tool_use', id: `toolu_e2e_${id}`, name: toolCall.name, input: {} });
      const s2 = dlt0({ type: 'input_json_delta', partial_json: JSON.stringify(toolCall.input) });
      return sseRes(head + s1 + s2 + end0('tool_use', 12));
    }
    const tStart = blk0({ type: 'text', text: '' });
    const tD = (text: string) => dlt0({ type: 'text_delta', text });
    if (!slow) return sseRes(head + tStart + tD(reply) + end0('end_turn', 3));
    let dead = false;
    const [cancel, enc] = [new AbortController(), new TextEncoder()];
    return sseRes(
      new ReadableStream<Uint8Array>({
        async start(ctrl) {
          const send = (s: string) => !dead && !req.signal.aborted && ctrl.enqueue(enc.encode(s));
          send(head + tStart + tD('E2E-CHANNEL-SLOW-PARTIAL'));
          const s = AbortSignal.any([req.signal, cancel.signal, AbortSignal.timeout(SLOW_MS)]);
          await new Promise<void>((r) => (s.aborted ? r() : s.addEventListener('abort', () => r(), { once: true })));
          if (dead || req.signal.aborted) return;
          send(tD(` ${reply}`) + end0('end_turn', 3));
          if (!dead && !req.signal.aborted)
            try {
              ctrl.close();
            } catch {}
        },
        cancel: () => ((dead = true), cancel.abort()),
      }),
    );
  };

  try {
    const server = Bun.serve({ hostname: '127.0.0.1', port, idleTimeout: 0, fetch: fetchHandler });
    return { requests, messageRequests, close: () => server.stop(true) };
  } catch (e) {
    const busy = e instanceof Error && 'code' in e && e.code === 'EADDRINUSE';
    throw new Error(
      busy
        ? `假 Anthropic 端口 ${port} 已被占用；用 E2E_CHANNEL_FAKE_PORT 换一个`
        : `假 Anthropic 启动失败：${String(e)}`,
    );
  }
}

function openEventStream(url: string, cookie: string, signal: AbortSignal) {
  const events: Ev[] = [];
  const ready = Promise.withResolvers<void>();
  void (async () => {
    const r = await fetch(url, { headers: { cookie, accept: 'text/event-stream' }, signal });
    if (!r.ok) return ready.reject(new Error(`频道 SSE 建立失败：HTTP ${r.status} ${await r.text()}`));
    ready.resolve();
    if (!r.body) return;
    const dec = new TextDecoder();
    let buf = '';
    for await (const chunk of r.body) {
      buf += dec.decode(chunk, { stream: true });
      for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) {
        for (const l of buf.slice(0, i).split('\n'))
          if (l.startsWith('data: '))
            try {
              events.push(JSON.parse(l.slice(6)) as Ev);
            } catch {}
        buf = buf.slice(i + 2);
      }
    }
  })().catch((e) => !signal.aborted && ready.reject(e));
  return {
    ready: ready.promise,
    waitFor: (l: string, pred: (e: Ev) => boolean) =>
      events.find(pred) ? Promise.resolve(events.find(pred) as Ev) : poll(l, 180_000, async () => events.find(pred)),
  };
}

async function cleanupExecImages() {
  const resFile = runRoot ? join(runRoot, 'runtime-resources.jsonl') : '';
  if (resFile && existsSync(resFile))
    for (const line of (await Bun.file(resFile).text()).split('\n').filter(Boolean)) {
      const r = es.parseRuntimeResource(JSON.parse(line));
      if (r.imageTag !== es.runtimeBuildTag(IMAGE, r.versionId)) fail(`拒绝清理非本轮 tag：${r.imageTag}`);
      execTags.add(r.imageTag);
    }
  if (client) {
    const q =
      'select v.id, v.image_tag from runtime_environment_versions v join runtime_environments e on e.id = v.environment_id where e.is_default = false';
    for (const v of await client.unsafe<{ id: string; image_tag: string | null }[]>(q)) {
      const tag = v.image_tag ?? es.runtimeBuildTag(IMAGE, v.id);
      if (tag !== es.runtimeBuildTag(IMAGE, v.id)) fail(`非本轮构建 tag：${tag}`);
      execTags.add(tag);
    }
  }
  const errors: unknown[] = [];
  for (const tag of execTags) {
    try {
      const ins = await dk(['image', 'inspect', tag, '--format', '{{.Id}}']);
      if (ins.code === 0) {
        const rmRes = await dk(['image', 'rm', tag]);
        if (rmRes.code !== 0) fail(`删除 ${tag} 失败：${rmRes.stderr}`);
      } else if (!/No such image|No such object/i.test(ins.stderr)) fail(`检查 ${tag} 失败：${ins.stderr}`);
      const absent = await dk(['image', 'inspect', tag]);
      assert(absent.code !== 0 && /No such image|No such object/i.test(absent.stderr), `精确 tag 已不存在：${tag}`);
    } catch (e) {
      errors.push(e);
    }
  }
  if (errors.length) throw new AggregateError(errors, '本轮镜像清理失败');
}

async function cleanup() {
  let imgErr: Error | undefined;
  const keep = !EXEC && process.env.E2E_CHANNEL_KEEP === '1';
  sseAbort?.abort();
  const stop = (p: stack.ChildProc | undefined, label: string, group = false) =>
    stack.stopChild(p, { graceMs: 20_000, group, label });
  if (EXEC) await stop(browserProc, '本轮浏览器 E2E', true);
  await stop(workerSvc?.proc, 'worker', EXEC);
  await Promise.all([stop(apiSvc?.proc, 'api'), stop(wrenSvc?.proc, 'wren')]);
  if (workerSvc?.proc.pid !== undefined) {
    const flt = `name=agentport-${workerSvc.proc.pid}-`;
    const listed = await dk(['ps', '-a', '--format', '{{.Names}}', '--filter', flt]).catch(() => ({ stdout: '' }));
    for (const name of listed.stdout.split('\n').filter(Boolean)) await dk(['rm', '-f', name]).catch(() => undefined);
  }
  if (EXEC)
    await cleanupExecImages().catch((e: unknown) => {
      imgErr = e instanceof Error ? e : new Error(String(e), { cause: e });
    });
  await Promise.allSettled([fake?.close(), client?.close()]);
  if (keep) console.error(`保留临时资源：db=${db?.name ?? '-'} redis=${redis?.name ?? '-'}`);
  else await Promise.allSettled([db?.close(), e2eInfra.stopRedisContainer(redis)]);
  if (runRoot && !keep && !imgErr) await rm(runRoot, { recursive: true, force: true }).catch(() => undefined);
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

async function printDiagnostics() {
  console.log(`\n========== 失败现场诊断 ==========\ndb=${db?.name ?? '-'} redis=${redis?.name ?? '-'}`);
  if (fake) {
    console.log(`[假模型] ${fake.messageRequests.length}/${fake.requests.length}`);
    for (const r of fake.messageRequests.slice(-50))
      console.log(`  ${r.path} p=${JSON.stringify(sum(r.prompt))} r=${JSON.stringify(sum(r.reply))}`);
  }
  if (client) {
    const qs: [string, string][] = [
      [
        'agent_runs',
        'select id, status, trigger, conversation_id, agent_id, channel_id, error from agent_runs order by created_at asc',
      ],
      ['channel_messages', 'select seq, kind, run_id, body from channel_messages order by seq asc limit 50'],
      ['messages', 'select conversation_id, role, run_id, content from messages order by created_at asc limit 50'],
    ];
    for (const [label, q] of qs)
      await client.unsafe<Rec[]>(q).then(
        (rows) => console.log(`\n[${label}] ${rows.length} 行\n${rows.map((r) => `  ${sum(r, 240)}`).join('\n')}`),
        (e) => console.log(`  [${label} 诊断失败] ${redact(String(e))}`),
      );
  }
  console.log(
    `\n--- api ---\n${redact(apiSvc?.tail(100) ?? '')}\n--- worker ---\n${redact(workerSvc?.tail(140) ?? '')}`,
  );
  if (wrenUrl) console.log(`--- wren ---\n${redact(wrenSvc?.tail(80) ?? '')}`);
}

async function runAssertFlow(baseUrl: string, workspacesDir: string) {
  const [fakeModel, pg, rd] = [
    fake ?? fail('假模型未启动'),
    client ?? fail('数据库未连接'),
    redis ?? fail('Redis 未启动'),
  ];
  const lOpts = {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: ADMIN_USER, password: ADMIN_PASS }),
  };
  const login = await fetch(`${baseUrl}/api/auth/login`, lOpts);
  const cookie = login.headers
    .getSetCookie()
    .map((v) => v.split(';')[0])
    .filter(Boolean)
    .join('; ');
  assert(login.status === 200 && cookie.includes('agentport_token='), `管理员登录 200 并返回 token（${login.status}）`);
  const api = async (method: string, path: string, body?: unknown) => {
    const h = { cookie, ...(body !== undefined && { 'content-type': 'application/json' }) };
    const r = await fetch(`${baseUrl}${path}`, {
      method,
      headers: h,
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  const tag = `${Date.now().toString(36)}-${crypto.getRandomValues(new Uint8Array(2)).toHex()}`;
  const aIn = {
    slug: `e2e-channel-${tag}`,
    name: `E2E 频道智能体 ${tag}`,
    systemPrompt: '你是频道验证智能体。收到消息后直接回复内容。',
  };
  const aRes = await api('POST', '/api/agents', aIn);
  const agent = aRes.json as { id: string; enabled: boolean; slug: string };
  assert(aRes.status === 201 && agent.enabled, `创建并启用智能体（${aRes.status}）`);
  const chRes = await api('POST', '/api/channels', { name: `E2E 频道 ${tag}` });
  const channel = chRes.json as { id: string };
  assert(chRes.status === 201 && channel.id.startsWith('chn_'), `创建频道 TypeID：${channel.id}`);
  const bRes = await api('POST', `/api/channels/${channel.id}/agents`, { agentId: agent.id });
  assert(bRes.status === 201 && (bRes.json as Rec).status === 'active', '绑定智能体 active');

  sseAbort = new AbortController();
  const stream = openEventStream(`${baseUrl}/api/channels/${channel.id}/events?after=0`, cookie, sseAbort.signal);
  await stream.ready;
  const redisDb = new URL(rd.url).pathname.replace('/', '') || '0';
  await poll(`频道 ${channel.id} Redis 订阅`, 20_000, () =>
    dk(['exec', rd.name, 'redis-cli', '-n', redisDb, 'client', 'list']).then(
      (r) => r.code === 0 && r.stdout.includes(`name=channel-events:${channel.id}`),
    ),
  );

  const sendTurn = async (label: string, body: string, excludeRunId?: string) => {
    const post = await api('POST', `/api/channels/${channel.id}/messages`, { body, mentions: [agent.id] });
    assert(post.status === 201, `${label}发送返回 201`);
    const human = post.json as { id: string; seq: number; kind: string };
    const isStart = (e: Ev) => e.type === 'run.started' && e.agentId === agent.id && e.runId !== excludeRunId;
    const started = await stream.waitFor(`${label} run.started`, isStart);
    assert(started.runId !== undefined, `SSE 收到 run.started（${started.runId}）`);
    const reply = await poll(`${label}假模型请求`, 60_000, async () =>
      fakeModel.messageRequests.find((r) => chBody(r.prompt) === body),
    );
    const isMsg = (e: Ev) =>
      e.type === 'message.created' && e.message?.kind === 'agent' && e.message?.runId === started.runId;
    const aEv = await stream.waitFor(`${label} message.created`, isMsg);
    assert(aEv.message?.body === reply.reply, 'SSE agent 消息正文一致');
    const fin = await stream.waitFor(
      `${label} run.finished`,
      (e) => e.type === 'run.finished' && e.runId === started.runId,
    );
    assert(fin.status === 'succeeded', `${label} run 终态 succeeded`);
    return { human, runId: started.runId, reply };
  };

  const [body1, body2] = [`E2E 第一条频道消息 ${tag}`, `E2E 第二条频道消息 ${tag}`];
  const t1 = await sendTurn('第一次 @ 智能体', body1);
  assert(t1.human.kind === 'human', '第一条消息 kind=human');
  const [sb1] = await pg.unsafe<Rec[]>('select sandbox_id, conversation_id from agent_runs where id = $1', [t1.runId]);
  assert(
    typeof sb1?.sandbox_id === 'string' && sb1.sandbox_id.length > 0,
    `记录 sandbox_id：${String(sb1?.sandbox_id)}`,
  );
  const mounts = await dk(['inspect', '--format', '{{json .Mounts}}', String(sb1.sandbox_id)]);
  const mList = mounts.code === 0 ? (JSON.parse(mounts.stdout) as { Destination: string; RW: boolean }[]) : [];
  assert(
    mList.some((m) => m.Destination === '/mnt/agent-memory' && !m.RW),
    '/mnt/agent-memory 只读',
  );
  const mdPath = join(
    workspacesDir,
    agent.slug,
    'session-sandboxes',
    String(sb1.conversation_id),
    'workspace/CLAUDE.md',
  );
  const claudeMd = await Bun.file(mdPath).text();
  assert(
    claudeMd.includes('该目录本轮只读') && !claudeMd.includes('主会话可用 `Read`、`Write`、`Edit` 访问'),
    'CLAUDE.md 只读文案正确',
  );

  const t2 = await sendTurn('第二次 @ 同一智能体，验证 lane 复用', body2, t1.runId);
  const qRuns =
    'select id, conversation_id, agent_id, status, trigger, channel_id, channel_trigger_message_id, initiated_by from agent_runs where channel_id = $1 order by created_at asc';
  const [runs, convs, bindRow, hist] = await Promise.all([
    pg.unsafe<Rec[]>(qRuns, [channel.id]),
    pg.unsafe<Rec[]>('select id from conversations where channel_id = $1 and agent_id = $2', [channel.id, agent.id]),
    pg.unsafe<Rec[]>('select conversation_id from channel_agent_bindings where channel_id = $1 and agent_id = $2', [
      channel.id,
      agent.id,
    ]),
    api('GET', `/api/channels/${channel.id}/messages?limit=100`),
  ]);
  const [r1, r2] = runs;
  const rChecks = [
    Boolean(r1 && r2 && runs.length === 2),
    r1?.trigger === 'channel' && r1.channel_id === channel.id && r1.agent_id === agent.id,
    r1?.conversation_id === r2?.conversation_id && r1?.initiated_by === 'bootstrap-admin',
    r1?.channel_trigger_message_id === t1.human.id && r2?.channel_trigger_message_id === t2.human.id,
    r1?.status === 'succeeded' && r2?.status === 'succeeded',
  ];
  assert(rChecks.every(Boolean), '两条 run 字段与 lane 复用均正确');
  const laneOk =
    convs.length === 1 && convs[0]?.id === r1?.conversation_id && bindRow[0]?.conversation_id === r1?.conversation_id;
  assert(laneOk, 'conversations 与绑定指向同一 lane');
  const aMsgs = (hist.json as Rec[]).filter((m) => m.kind === 'agent');
  const [m0, m1] = aMsgs;
  const mChecks = [
    hist.status === 200 && Boolean(m0 && m1 && aMsgs.length === 2),
    m0?.body === t1.reply.reply && m1?.body === t2.reply.reply && m0?.agentId === agent.id,
    m0?.runId === r1?.id && m1?.runId === r2?.id,
    Number(m0?.seq) > t1.human.seq && Number(m1?.seq) > t2.human.seq,
    m0?.sourceMessageId !== null && m1?.sourceMessageId !== null,
  ];
  assert(mChecks.every(Boolean), '频道时间线 agent 回复完整正确');
  const mainReqs = fakeModel.messageRequests.filter((r) => [body1, body2].includes(chBody(r.prompt)));
  const r2P = mainReqs[1]?.prompt ?? '';
  const reqOk = mainReqs.length === 2 && chBody(mainReqs[0]?.prompt ?? '') === body1 && chBody(r2P) === body2;
  assert(
    reqOk && r2P.startsWith('【频道上下文】') && r2P.includes(t1.reply.reply),
    '假模型收到两条频道主请求且带上下文',
  );
  const allow = ['/v1/messages', '/v1/messages/count_tokens', '/v1/models'];
  assert(
    fakeModel.requests.every((r) => allow.includes(r.path)),
    '模型代理只转发允许的路径',
  );
  console.log(
    `\nrun1=${String(r1?.id)} run2=${String(r2?.id)} conv=${String(r1?.conversation_id)} 耗时=${((Date.now() - startedAt) / 1000).toFixed(1)}s 全部断言通过`,
  );
}

async function main() {
  loadTestEnv(stack.REPO);
  const adminDbUrl = process.env.DATABASE_URL;
  assert(adminDbUrl, '找到 .env 的 DATABASE_URL');
  const dv = await dk(['version', '--format', '{{.Server.Version}}'], 15_000);
  if (dv.code !== 0) fail(`Docker 不可用：${dv.stderr.trim()}`);
  let imageId: string | null = null;
  if (!SUITE) {
    const inspectImg = () =>
      dk(['image', 'inspect', IMAGE, '--format', '{{.Id}}'], 15_000).then((r) =>
        r.code === 0 ? r.stdout.trim() : null,
      );
    const probeImg = async () =>
      (await inspectImg()) !== null &&
      (await dk(['run', '--rm', '--entrypoint', 'ls', IMAGE, 'dist/session-supervisor.js'], 30_000)).code === 0;
    const ready = await probeImg();
    const rebuild = process.env.E2E_CHANNEL_REBUILD_IMAGE === '1';
    if (EXEC && (!ready || rebuild)) fail('execution 模式要求已构建的沙盒基座，不允许覆盖已有 tag');
    if (!ready || rebuild) {
      const built = await dk(['build', '--target', 'sandbox', '-t', IMAGE, '.'], 900_000);
      if (built.code !== 0) fail(`构建 ${IMAGE} 失败：${built.stderr.trim().slice(-2000)}`);
    }
    imageId = await inspectImg();
    assert(imageId !== null && (await probeImg()), `沙盒镜像可用：${IMAGE}`);
    if (EXEC) {
      IMAGE = `agentport/e2e-${crypto.getRandomValues(new Uint8Array(12)).toHex()}:base`;
      const tagged = await dk(['tag', imageId, IMAGE]);
      if (tagged.code !== 0) fail(tagged.stderr);
      execTags.add(IMAGE).add(`${IMAGE.slice(0, IMAGE.lastIndexOf(':'))}:runtime-base-${imageId.slice(7, 19)}`);
    }
  }

  const infra = await stack.startIsolatedInfra('e2e_channel', adminDbUrl);
  [db, redis, client] = [infra.db, infra.redis, createDb(infra.db.url).client];
  if (NEED_FAKE) {
    if (EXEC) FAKE_PORT = await stack.freePort();
    fake = startFakeAnthropic(FAKE_PORT);
  }
  runRoot = await realpath(await mkdtemp(join(tmpdir(), 'agentport-e2e-channel-')));
  const [workspacesDir, knowledgeDir] = [join(runRoot, 'workspaces'), join(runRoot, 'knowledge')];
  await Promise.all([mkdir(workspacesDir, { recursive: true }), mkdir(knowledgeDir, { recursive: true })]);
  const wrenPy = EXEC ? (process.env.E2E_WREN_RUNTIME_PYTHON ?? process.env.WREN_RUNTIME_TEST_PYTHON) : undefined;
  if (wrenPy) {
    duckdbDir = join(runRoot, 'wren/db');
    await mkdir(duckdbDir, { recursive: true });
    const seed = join(runRoot, 'wren/seed.py');
    const seedPy = `import duckdb, sys\nc = duckdb.connect(sys.argv[1])\nc.execute("create table employees (id integer, name varchar, department varchar, salary integer, region varchar, bonus integer)")\nc.execute("insert into employees values (1,'Alice','HR',90000,'north',5000),(2,'Bob','HR',80000,'south',4000),(3,'Carol','Sales',70000,'north',3000),(4,'Dave','Sales',60000,'south',2000),(5,'Eve','Sales',95000,'north',1000)")\nc.close()\n`;
    await Bun.write(seed, seedPy);
    const seeded = await run(wrenPy, [seed, join(duckdbDir, 'warehouse.duckdb')]);
    if (seeded.code !== 0) fail(`DuckDB 样例库初始化失败：${seeded.stderr.trim().slice(-2000)}`);
    const port = await stack.freePort();
    wrenUrl = `http://127.0.0.1:${port}`;
    const wEnv = stack.baseEnv({ PORT: String(port), WREN_RUNTIME_HOST: '127.0.0.1' });
    const wOpt = { cmd: wrenPy, args: [join(stack.REPO, 'infra/wren-runtime/app.py')], cwd: stack.REPO, env: wEnv };
    wrenSvc = await stack.startProc({
      ...wOpt,
      label: 'Wren /health',
      ready: () => stack.httpOk(`${wrenUrl}/health`),
      signal: sig(),
    });
  }
  if (MODE !== 'assert') {
    const built = await run('bun', ['run', '--filter', '@agentport/web', 'build'], 600_000);
    if (built.code !== 0 || !existsSync(join(WEB_DIST, 'index.html')))
      fail(`构建 web 失败：${built.stderr.trim().slice(-2000)}`);
  }

  const fakeUrl = `http://127.0.0.1:${FAKE_PORT}`;
  const [dbUrl, redisUrl] = [infra.db.url, infra.redis.url];
  const apiPort = MODE === 'assert' || EXEC ? await stack.freePort() : UI_PORT;
  const [modelProxyPort, appSecret] = [await stack.freePort(), stack.randSecret()];
  const shEnv: NodeJS.ProcessEnv = { WEBHOOK_PRIVATE_HOST_ALLOWLIST: '127.0.0.1', SANDBOX_IMAGE: IMAGE };
  if (wrenUrl) shEnv.WREN_RUNTIME_URL = wrenUrl;
  const baseSvc = { dbUrl, redisUrl, appSecret, workspacesDir, knowledgeDir, signal: sig() };
  const aExtra = { ...shEnv, WEB_DIST, ...(NEED_FAKE && { ANTHROPIC_BASE_URL: fakeUrl }) };
  const apiOpts = { ...baseSvc, port: apiPort, adminUser: ADMIN_USER, adminPassword: ADMIN_PASS, extraEnv: aExtra };
  apiSvc = await stack.startApi(apiOpts);
  const baseUrl = apiSvc.url;

  if (!SUITE || WITH_WORKER) {
    const w1 = { ...shEnv, SANDBOX_MAX_ACTIVE: '2', SANDBOX_IDLE_TIMEOUT_MS: '30000' };
    const w2 = {
      SCHEDULE_RECONCILE_MS: '1000',
      AGENT_TIMEOUT_MS: '120000',
      ANTHROPIC_BASE_URL: REAL_MODEL ? (process.env.ANTHROPIC_BASE_URL ?? '') : fakeUrl,
      ANTHROPIC_AUTH_TOKEN: REAL_MODEL ? (process.env.ANTHROPIC_AUTH_TOKEN ?? '') : 'e2e-channel-fake-token',
      ANTHROPIC_API_KEY: REAL_MODEL ? (process.env.ANTHROPIC_API_KEY ?? '') : '',
    };
    const sbUrl = `http://host.docker.internal:${apiPort}`;
    const wOpts = { ...baseSvc, modelProxyPort, sandboxApiUrl: sbUrl, detached: EXEC, readyTimeoutMs: 120_000 };
    workerSvc = await stack.startWorker({ ...wOpts, extraEnv: { ...w1, ...w2 } });
    const defSql =
      'select v.image_id from runtime_environments e join runtime_environment_versions v on v.id = e.online_version_id where e.is_default = true limit 1';
    const defEnv = await poll(
      '默认运行环境登记',
      30_000,
      async () => (await client?.unsafe<{ image_id: string }[]>(defSql))?.[0] ?? null,
    );
    if (!SUITE) assert(defEnv.image_id === imageId, '默认运行环境使用本次沙盒镜像');
  }

  const contractPath = join(runRoot, 'execution-contract.json');
  if (EXEC) {
    const workerPid = workerSvc?.proc.pid ?? fail('worker 未启动');
    const rdId = await dk(['inspect', '--format', '{{.Id}}', infra.redis.name]);
    if (rdId.code !== 0) fail(rdId.stderr);
    const c1 = { kind: 'e2e-channel-execution', appUrl: baseUrl, databaseUrl: dbUrl, databaseName: infra.db.name };
    const c2 = { redisUrl, redisContainerId: rdId.stdout.trim(), fakeModelUrl: fakeUrl, sandboxImage: IMAGE };
    const c3 = { ownerPid: process.pid, workerPid, token: execToken, ...(wrenUrl && { wrenRuntimeUrl: wrenUrl }) };
    execContract = es.parseExecutionContract({ ...c1, ...c2, ...c3, ...(duckdbDir && { duckdbDir }) });
    await writeFile(contractPath, JSON.stringify(execContract), { flag: 'wx', mode: 0o600 });
  }

  if (MODE === 'assert') return runAssertFlow(baseUrl, workspacesDir);
  const e1 = { E2E_APP_URL: baseUrl, E2E_DATABASE_URL: dbUrl, E2E_REDIS_URL: redisUrl };
  const e2 = { E2E_ADMIN_USER: ADMIN_USER, E2E_ADMIN_PASSWORD: ADMIN_PASS };
  const e3 = {
    ...(EXEC && { E2E_EXECUTION_CONTRACT: contractPath }),
    ...(NEED_FAKE && { E2E_FAKE_MODEL_URL: fakeUrl }),
  };
  const env: Record<string, string> = { ...e1, ...e2, ...e3, ...(SUITE && !WITH_WORKER && { E2E_WORKER_PAUSED: '1' }) };
  const expText = Object.entries(env)
    .map(([k, v]) => `export ${k}='${v.replaceAll("'", "'\\''")}'`)
    .join('\n');
  console.log(
    `\n========== 浏览器 E2E 栈已就绪 ==========\n${expText}\n栈地址：${baseUrl}\n==========================================`,
  );
  if (MODE === 'stack') {
    console.log('栈常驻中；按 Ctrl-C 结束并清理。');
    return new Promise<void>((res) => {
      const s = () => (process.off('SIGINT', s), process.off('SIGTERM', s), res());
      process.once('SIGINT', s).once('SIGTERM', s);
    });
  }
  execAbort.signal.throwIfAborted();
  const cfg = EXEC ? 'e2e.execution.config.ts' : SUITE ? 'e2e.config.ts' : 'e2e.channels.config.ts';
  const execEnv = EXEC ? { ANTHROPIC_BASE_URL: fakeUrl, ANTHROPIC_AUTH_TOKEN: execToken, ANTHROPIC_API_KEY: '' } : {};
  const e2eBin = join(stack.REPO, 'node_modules/e2e/dist/cli/bin.js');
  const bExtra = EXEC ? ['--output', execOutDir, '--no-cache'] : [];
  const bArgs = ['node', e2eBin, 'run', '--config', cfg, '--reporter', 'list', ...bExtra, ...E2E_ARGS];
  const bOpts = { cwd: stack.REPO, env: { ...process.env, ...env, ...execEnv }, detached: EXEC };
  const child = Bun.spawn(bArgs, { ...bOpts, stdio: ['inherit', 'inherit', 'inherit'] });
  if (EXEC) browserProc = child;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onAb = new Promise<never>((_, rej) =>
    execAbort.signal.addEventListener('abort', () => rej(execAbort.signal.reason), { once: true }),
  );
  const onTo = new Promise<never>((_, rej) => {
    timer = setTimeout(() => (child.kill('SIGKILL'), rej(new Error('浏览器 E2E 超过 30 分钟'))), 1_800_000);
  });
  const code = await Promise.race([child.exited, onAb, onTo]).finally(() => clearTimeout(timer));
  if (code !== 0) {
    browserExitCode = code;
    console.error(`浏览器 E2E 失败（exit ${code}）`);
    process.exitCode = code;
  }
}

if (EXEC) {
  const onSig = (s: NodeJS.Signals) => {
    if (execAbort.signal.aborted) return;
    execSignalCode = s === 'SIGINT' ? 130 : 143;
    process.exitCode = execSignalCode;
    execAbort.abort(new Error(`execution 收到 ${s}`));
  };
  process.on('SIGINT', onSig).on('SIGTERM', onSig);
}

let mainError: unknown;
try {
  await main();
} catch (e) {
  mainError = e;
} finally {
  cleaningUp = true;
  if (!execAbort.signal.aborted && (mainError !== undefined || browserExitCode !== null))
    await printDiagnostics().catch((e) => console.error(`诊断出错：${String(e)}`));
  await cleanup().catch((e) => ((process.exitCode = 1), console.error(`清理失败：${String(e)}`)));
}
if (mainError !== undefined) {
  console.error(`\n端到端验证失败：${mainError instanceof Error ? mainError.stack : Bun.inspect(mainError)}`);
  process.exitCode = 1;
}
if (execSignalCode !== undefined) process.exitCode = execSignalCode;
