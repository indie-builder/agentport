#!/usr/bin/env bun
import { readdir, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { SQL } from 'bun';
import { loadTestEnv } from './test-env.js';

const ROOT = Bun.fileURLToPath(new URL('..', import.meta.url));
loadTestEnv(ROOT);
const BASE_URL = (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
const ADMIN_USER = process.env.ADMIN_USER ?? 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? '';
const PLATFORM_MCP_TOKEN = process.env.PLATFORM_MCP_TOKEN ?? '';
const DATABASE_URL = process.env.DATABASE_URL ?? '';
const PREFIX = 'loadtest-',
  RUN_ID = Date.now().toString(36),
  TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'timeout']);

function die(msg) {
  console.error(msg);
  process.exit(1);
}
if (!ADMIN_PASSWORD) die('缺少 ADMIN_PASSWORD。用法：ADMIN_PASSWORD=... bun scripts/loadtest.mjs');

const pct = (vals, p) => {
  if (!vals.length) return null;
  const s = [...vals].sort((a, b) => a - b),
    i = (s.length - 1) * p;
  return s[Math.floor(i)] + (s[Math.ceil(i)] - s[Math.floor(i)]) * (i - Math.floor(i));
};
const fmtMs = (v) =>
  v == null ? '-' : v < 10 ? v.toFixed(2) : v < 100 ? v.toFixed(1) : v.toFixed(0);
const fmtMb = (b) => (b == null ? '-' : (b / 1024 / 1024).toFixed(1));
const fmtRss = (r) => `RSS ${fmtMb(r.startRss)}->${fmtMb(r.endRss)} peak ${fmtMb(r.maxRss)} MB`;
const json = (r) => JSON.parse(r.text);

async function rawReq(method, path, body, headers = {}, timeoutMs = 30_000) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const res = await fetch(new URL(path, BASE_URL), {
    method,
    body: payload,
    signal: AbortSignal.timeout(timeoutMs),
    headers: payload === undefined ? headers : { ...headers, 'content-type': 'application/json' },
  });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

async function timed(fn) {
  const t = performance.now();
  try {
    const r = await fn();
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      ms: performance.now() - t,
      result: r,
    };
  } catch (e) {
    return { ok: false, status: 0, ms: performance.now() - t, error: e.message };
  }
}

async function withSampler(api, intervalMs, fn) {
  const rss = {
    startRss: null,
    maxRss: null,
    endRss: null,
    samples: 0,
    maxDbPingMs: null,
    dbMaxConnections: null,
    peakQueue: { waiting: 0, active: 0 },
  };
  let busy = false;
  const take = async () => {
    if (busy) return;
    busy = true;
    const res = await api('GET', '/health/metrics', undefined, 3_000).catch(() => null);
    busy = false;
    if (res?.status !== 200) return;
    const { process: p, db, queue: q } = json(res);
    const m = p?.memoryRssBytes;
    if (m != null) {
      rss.startRss ??= m;
      rss.maxRss = Math.max(rss.maxRss ?? 0, m);
      rss.endRss = m;
      rss.samples += 1;
    }
    if (db?.pingMs != null) rss.maxDbPingMs = Math.max(rss.maxDbPingMs ?? -1, db.pingMs);
    if (db) rss.dbMaxConnections = db.maxConnections;
    if (q) {
      const pq = rss.peakQueue;
      pq.waiting = Math.max(pq.waiting, q.waiting ?? 0);
      pq.active = Math.max(pq.active, q.active ?? 0);
    }
  };
  await take();
  const timer = setInterval(take, intervalMs);
  timer.unref();
  try {
    return { value: await fn(), rss };
  } finally {
    clearInterval(timer);
    await take();
  }
}

async function runBatch(api, label, concurrency, rounds, makeReq) {
  const t0 = performance.now();
  const { value: samples, rss } = await withSampler(api, 100, async () => {
    const out = [];
    for (let r = 0; r < rounds; r += 1)
      out.push(
        ...(await Promise.all(
          Array.from({ length: concurrency }, (_, i) => timed(() => makeReq(i))),
        )),
      );
    return out;
  });
  const lat = samples.filter((s) => s.ok).map((s) => s.ms),
    errors = samples.length - lat.length,
    rps = samples.length / ((performance.now() - t0) / 1000),
    errorStatuses = {};
  for (const s of samples) {
    if (s.ok) continue;
    const k = s.status || 'network';
    errorStatuses[k] = (errorStatuses[k] ?? 0) + 1;
  }
  const [p50, p95, p99] = [0.5, 0.95, 0.99].map((q) => pct(lat, q)),
    db =
      rss.maxDbPingMs == null
        ? ''
        : ` dbPing=${fmtMs(rss.maxDbPingMs)}ms dbMax=${rss.dbMaxConnections}`;
  console.log(
    `${label.padEnd(24)} ${String(samples.length).padStart(5)} ${String(errors).padStart(4)} ${fmtMs(p50).padStart(8)} ${fmtMs(p95).padStart(8)} ${fmtMs(p99).padStart(8)} ${rps.toFixed(0).padStart(8)} ${fmtMb(rss.maxRss).padStart(9)}${db}`,
  );
  return { label, samples: samples.length, errors, errorStatuses, p50, p95, p99, rps, rss };
}

async function cleanup(label) {
  if (!DATABASE_URL) return console.log(`[cleanup:${label}] 跳过（无可用的 DATABASE_URL）`) ?? null;
  const client = new SQL(DATABASE_URL, { max: 1 }),
    counts = {},
    slugLike = `slug like '${PREFIX}%'`,
    sub = `select id from agents where ${slugLike}`,
    inAgent = `agent_id in (${sub})`;
  try {
    for (const [tbl, where] of [
      [
        'audit_log',
        `target in (select id from agent_runs where ${inAgent} union ${sub} union select id from skills where ${slugLike})`,
      ],
      ['agent_runs', inAgent],
      ['messages', `conversation_id in (select id from conversations where ${inAgent})`],
      ['conversations', inAgent],
      ['skills', slugLike],
      ['agents', slugLike],
    ])
      counts[tbl] = (await client.unsafe(`delete from ${tbl} where ${where}`)).count;
    const dir = resolve(ROOT, process.env.WORKSPACES_DIR ?? './data/workspaces'),
      mine = (await readdir(dir).catch(() => [])).filter((n) => n.startsWith(PREFIX));
    if (mine.length) {
      await Promise.all(mine.map((n) => rm(resolve(dir, n), { recursive: true, force: true })));
      counts.workspaces = mine.length;
    }
    console.log(`[cleanup:${label}] ${JSON.stringify(counts)}`);
    return counts;
  } finally {
    await client.close();
  }
}

async function sse(path, cookie, timeoutMs) {
  const t0 = performance.now(),
    out = { connectMs: null, events: 0, bytes: 0, durationMs: 0, status: 0, ok: false };
  try {
    const res = await fetch(new URL(path, BASE_URL), {
      headers: { Cookie: cookie, Accept: 'text/event-stream' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    out.connectMs = performance.now() - t0;
    out.status = res.status;
    if (res.status !== 200)
      return Object.assign(out, { durationMs: out.connectMs, error: `status ${res.status}` });
    const reader = res.body?.getReader(),
      decoder = new TextDecoder();
    for (let buf = ''; reader; ) {
      const { done, value } = await reader.read();
      if (done) break;
      out.bytes += value.byteLength;
      const parts = (buf + decoder.decode(value, { stream: true })).split('\n\n');
      buf = parts.pop() ?? '';
      for (const p of parts) if (p.includes('data:')) out.events += 1;
    }
    return Object.assign(out, { durationMs: performance.now() - t0, ok: true });
  } catch (err) {
    const error = err instanceof Error && err.name === 'TimeoutError' ? 'timeout' : err.message;
    out.durationMs = performance.now() - t0;
    out.error = error;
    if (error === 'timeout') out.timedOut = true;
    return out;
  }
}

async function waitTerminalRuns(api, ids, timeoutMs, pollMs) {
  const want = new Set(ids),
    states = new Map();
  let allTerminal = false;
  for (const dl = Date.now() + timeoutMs; Date.now() < dl && !allTerminal; ) {
    const r = await api(
      'GET',
      ids.length === 1 ? `/api/runs/${ids[0]}` : '/api/runs?limit=100',
    ).catch(() => null);
    if (r?.status === 200)
      for (const it of ids.length === 1 ? [json(r).run] : (json(r).items ?? []))
        if (want.has(it.id)) states.set(it.id, { status: it.status, startedAt: it.startedAt });
    allTerminal = ids.every((id) => TERMINAL.has(states.get(id)?.status));
    if (!allTerminal) await Bun.sleep(pollMs);
  }
  const open = ids.filter((id) => !TERMINAL.has(states.get(id)?.status));
  await Promise.all(open.map((id) => api('POST', `/api/chat/${id}/cancel`).catch(() => undefined)));
  return { states, allTerminal };
}

async function sseTest(api, cookie, agentId) {
  const post = await api('POST', '/api/chat', {
    agentId,
    message: '用一句话回答 1+1 等于几。不要调用任何工具。',
  });
  if (post.status !== 202) return { skipped: `POST /api/chat 返回 ${post.status} ${post.text}` };
  const runId = json(post).runId,
    chatBudget = {
      remaining: Number(post.headers.get('x-ratelimit-remaining') ?? 0),
      resetSeconds: Number(post.headers.get('x-ratelimit-reset') ?? 60),
    };
  const { value: results, rss } = await withSampler(api, 100, () =>
    Promise.all(Array.from({ length: 20 }, () => sse(`/api/chat/${runId}/events`, cookie, 60_000))),
  );
  const { states } = await waitTerminalRuns(api, [runId], 60_000, 300);
  const ok = results.filter((r) => r.ok),
    dur = ok.map((r) => r.durationMs),
    connects = ok.map((r) => r.connectMs),
    s = {
      runId,
      finalStatus: states.get(runId)?.status ?? 'queued',
      chatBudget,
      ok: ok.length,
      errors: results.length - ok.length,
      connectP50: pct(connects, 0.5),
      connectP95: pct(connects, 0.95),
      durationP50: pct(dur, 0.5),
      durationMax: dur.length ? Math.max(...dur) : null,
      eventsMin: ok.length ? Math.min(...ok.map((r) => r.events)) : null,
      rss,
    };
  console.log(
    `SSE x20 (${runId}) ok=${s.ok} err=${s.errors} connect p50/p95=${fmtMs(s.connectP50)}/${fmtMs(s.connectP95)}ms duration p50/max=${fmtMs(s.durationP50)}/${fmtMs(s.durationMax)}ms events>=${s.eventsMin} ${fmtRss(rss)} status=${s.finalStatus}`,
  );
  return s;
}

async function queueTest(api, agentId, chatBudget) {
  if (!chatBudget) return { skipped: 'SSE 测试跳过，未获得 chat 限流预算' };
  if (chatBudget.remaining < 10) {
    const waitMs = (chatBudget.resetSeconds + 1) * 1000;
    console.log(`等待 chat 限流窗口重置（${waitMs}ms，剩余 ${chatBudget.remaining}/20）...`);
    await Bun.sleep(waitMs);
  }
  const { value: s, rss } = await withSampler(api, 150, async () => {
    const posts = await Promise.all(
      Array.from({ length: 10 }, async (_, i) => {
        const postedAt = Date.now(),
          x = await timed(() =>
            api('POST', '/api/chat', {
              agentId,
              message: `负载测试 ${i + 1}：只回复 OK，不要调用工具。`,
            }),
          );
        return { ...x, postedAt, runId: x.ok ? json(x.result).runId : null };
      }),
    );
    const accepted = posts.filter((p) => p.runId !== null),
      rateLimited = posts.filter((p) => p.status === 429).length;
    if (!accepted.length) return { accepted: 0, rateLimited, statuses: posts.map((p) => p.status) };
    const { states, allTerminal } = await waitTerminalRuns(
      api,
      accepted.map((p) => p.runId),
      180_000,
      250,
    );
    const waits = [],
      statuses = {};
    for (const p of accepted) {
      const st = states.get(p.runId);
      if (!st) continue;
      statuses[st.status ?? 'unknown'] = (statuses[st.status ?? 'unknown'] ?? 0) + 1;
      if (st.startedAt) waits.push(Math.max(0, Date.parse(st.startedAt) - p.postedAt));
    }
    const sub = accepted.map((p) => p.ms);
    return {
      accepted: accepted.length,
      rateLimited,
      statuses,
      submitP50: pct(sub, 0.5),
      submitP95: pct(sub, 0.95),
      queueWaitP50: pct(waits, 0.5),
      queueWaitP95: pct(waits, 0.95),
      queueWaitMax: waits.length ? Math.max(...waits) : null,
      allTerminal,
    };
  });
  if (s.accepted)
    console.log(
      `queue accepted=${s.accepted}/10 rateLimited=${s.rateLimited} submit p50/p95=${fmtMs(s.submitP50)}/${fmtMs(s.submitP95)}ms wait p50/p95/max=${fmtMs(s.queueWaitP50)}/${fmtMs(s.queueWaitP95)}/${fmtMs(s.queueWaitMax)}ms peak waiting/active=${rss.peakQueue.waiting}/${rss.peakQueue.active} statuses=${JSON.stringify(s.statuses)} ${fmtRss(rss)}`,
    );
  return {
    ...s,
    ...(s.accepted ? { peakWaiting: rss.peakQueue.waiting, peakActive: rss.peakQueue.active } : {}),
    rss,
  };
}

async function main() {
  console.log(`BASE_URL=${BASE_URL} bun=${Bun.version} prefix=${PREFIX}${RUN_ID}-`);
  const ready = await rawReq('GET', '/health/ready', undefined, {}, 3_000).catch((e) =>
    die(`API 未启动或不可达（${BASE_URL}）：${e.message}\n先启动 api 与 worker，再重试。`),
  );
  if (ready.status !== 200)
    die(`/health/ready 返回 ${ready.status}：${ready.text}\n数据库或 Redis 未就绪，无法压测。`);
  await cleanup('before');
  const loginRes = await rawReq(
    'POST',
    '/api/auth/login',
    { username: ADMIN_USER, password: ADMIN_PASSWORD },
    {},
    10_000,
  ).catch((e) => die(`API 不可达：${e.message}`));
  if (loginRes.status === 429)
    die('登录被限流（10 次/分钟）。等一分钟，或临时 RATE_LIMIT_DISABLED=1 重启 api。');
  if (loginRes.status !== 200) die(`登录失败：${loginRes.status} ${loginRes.text}`);
  const cookie =
    loginRes.headers
      .getSetCookie()
      .map((v) => v.split(';')[0])
      .find((v) => v?.startsWith('agentport_token=')) || die('登录响应没有 agentport_token Cookie');
  const api = (m, p, body, timeoutMs) => rawReq(m, p, body, { Cookie: cookie }, timeoutMs);
  console.log(
    '\n测试                          样本  错误   p50(ms)  p95(ms)  p99(ms)   req/s  峰值RSS(MB)',
  );
  const tier = async (c, r, t, paths) => {
    const out = [];
    for (const p of paths)
      out.push(
        await runBatch(api, `GET ${p}${c > 50 ? ` x${c}` : ''}`, c, r, () =>
          api('GET', p, undefined, t),
        ),
      );
    return out;
  };
  const p2 = ['/api/overview', '/api/agents'];
  const reads = await tier(50, 20, 30_000, [p2[0], '/api/runs', p2[1]]);
  const ramp = [
    ...(await tier(100, 10, 60_000, p2)),
    ...(await tier(200, 10, 60_000, [...p2, '/health/live', '/api/runs'])),
  ];
  const skillIds = [];
  const writes = await runBatch(api, 'POST /api/skills', 20, 1, async (i) => {
    const slug = `${PREFIX}${RUN_ID}-skill-${i}`;
    const r = await api('POST', '/api/skills', {
      slug,
      name: `Load test skill ${i}`,
      description: 'loadtest',
      body: 'loadtest',
    });
    if (r.status === 201) skillIds.push(json(r).id);
    return r;
  });
  const del = await Promise.all(
    skillIds.map((id) => api('DELETE', `/api/skills/${id}`).catch(() => ({ status: 0 }))),
  );
  writes.deleted = del.filter((r) => r.status === 204).length;
  const agentRes = await api('POST', '/api/agents', {
    slug: `${PREFIX}${RUN_ID}-agent`,
    name: `Load test ${RUN_ID}`,
    description: 'loadtest',
  });
  if (agentRes.status !== 201) die(`创建测试智能体失败：${agentRes.status} ${agentRes.text}`);
  const agentId = json(agentRes).id;
  const sseSummary = await sseTest(api, cookie, agentId);
  const mcpHdr = {
    Authorization: `Bearer ${PLATFORM_MCP_TOKEN}`,
    Accept: 'application/json, text/event-stream',
  };
  const mcp = PLATFORM_MCP_TOKEN
    ? await runBatch(api, 'POST /mcp tools/list', 20, 1, async () => {
        const r = await rawReq(
          'POST',
          '/mcp',
          { jsonrpc: '2.0', id: 1, method: 'tools/list' },
          mcpHdr,
        );
        const ev =
          r.text
            .split('\n')
            .find((l) => l.startsWith('data:'))
            ?.slice(5) ?? '';
        return ev.includes('"tools"') ? r : { ...r, status: r.status === 200 ? 0 : r.status };
      })
    : { skipped: 'PLATFORM_MCP_TOKEN 未设置' };
  const queue = await queueTest(api, agentId, sseSummary.chatBudget);
  await cleanup('after');
  console.log(
    `\nRESULT_JSON ${JSON.stringify({ reads, ramp, writes, sse: sseSummary, mcp, queue })}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
