#!/usr/bin/env bun
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SQL } from 'bun';
import { loadTestEnv } from './test-env.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
loadTestEnv(ROOT);
const BASE_URL = (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
const ADMIN_USER = process.env.ADMIN_USER ?? 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? '';
const PLATFORM_MCP_TOKEN = process.env.PLATFORM_MCP_TOKEN ?? '';
const DATABASE_URL = process.env.DATABASE_URL ?? '';
const PREFIX = 'loadtest-';
const RUN_ID = Date.now().toString(36);
const TERMINAL = ['succeeded', 'failed', 'cancelled', 'timeout'];

if (!ADMIN_PASSWORD) {
  console.error('缺少 ADMIN_PASSWORD。用法：ADMIN_PASSWORD=... bun scripts/loadtest.mjs');
  process.exit(1);
}

function pct(values, p) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const idx = (s.length - 1) * p;
  const lo = Math.floor(idx);
  return s[lo] + (s[Math.ceil(idx)] - s[lo]) * (idx - lo);
}
assert.equal(pct([1, 2, 3, 4], 0.5), 2.5);
assert.ok(Math.abs(pct([1, 2, 3, 4], 0.95) - 3.85) < 1e-9);

const ms = (v) => (v == null ? '-' : v < 10 ? v.toFixed(2) : v < 100 ? v.toFixed(1) : v.toFixed(0));
const mb = (b) => (b == null ? '-' : (b / 1024 / 1024).toFixed(1));

async function req(method, path, { body, headers = {}, timeoutMs = 30_000 } = {}) {
  const r = await fetch(new URL(path, BASE_URL), {
    method,
    headers: { ...headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return { status: r.status, headers: r.headers, text: await r.text() };
}

async function timed(fn) {
  const t0 = performance.now();
  try {
    const result = await fn();
    return {
      ok: result.status >= 200 && result.status < 300,
      status: result.status,
      ms: performance.now() - t0,
      result,
    };
  } catch (err) {
    return { ok: false, status: 0, ms: performance.now() - t0, error: err.message };
  }
}

function summarize(label, samples, rss, t0) {
  const ok = samples.filter((s) => s.ok);
  const lats = ok.map((s) => s.ms);
  const errors = samples.length - ok.length;
  const rps = samples.length / ((performance.now() - t0) / 1000);
  const errorStatuses = {};
  for (const s of samples)
    if (!s.ok)
      errorStatuses[s.status || 'network'] = (errorStatuses[s.status || 'network'] ?? 0) + 1;
  const db =
    rss?.maxDbPingMs != null
      ? ` dbPing=${ms(rss.maxDbPingMs)}ms dbMax=${rss.dbMaxConnections}`
      : '';
  console.log(
    `${label.padEnd(24)} ${String(samples.length).padStart(5)} ${String(errors).padStart(4)} ${ms(pct(lats, 0.5)).padStart(8)} ${ms(pct(lats, 0.95)).padStart(8)} ${ms(pct(lats, 0.99)).padStart(8)} ${rps.toFixed(0).padStart(8)} ${mb(rss?.maxRss).padStart(9)}${db}`,
  );
  return {
    label,
    samples: samples.length,
    errors,
    errorStatuses,
    p50: pct(lats, 0.5),
    p95: pct(lats, 0.95),
    p99: pct(lats, 0.99),
    rps,
    rss: rss ?? null,
  };
}

function createSampler(cookie, intervalMs = 100) {
  let timer,
    startRss = null,
    maxRss = null,
    last = null,
    samples = 0,
    busy = false,
    maxDbPingMs = null,
    dbMaxConnections = null;
  const peakQueue = { waiting: 0, active: 0 };
  const take = async () => {
    if (busy) return;
    busy = true;
    try {
      const m = JSON.parse(
        (await req('GET', '/health/metrics', { headers: { Cookie: cookie }, timeoutMs: 3_000 }))
          .text,
      );
      last = m;
      const rss = m.process?.memoryRssBytes ?? null;
      if (rss !== null) {
        startRss ??= rss;
        maxRss = maxRss === null ? rss : Math.max(maxRss, rss);
        samples += 1;
      }
      if (m.db) {
        if (m.db.pingMs !== null)
          maxDbPingMs = maxDbPingMs === null ? m.db.pingMs : Math.max(maxDbPingMs, m.db.pingMs);
        dbMaxConnections = m.db.maxConnections;
      }
      if (m.queue) {
        peakQueue.waiting = Math.max(peakQueue.waiting, m.queue.waiting ?? 0);
        peakQueue.active = Math.max(peakQueue.active, m.queue.active ?? 0);
      }
    } catch {
    } finally {
      busy = false;
    }
  };
  return {
    async start() {
      await take();
      timer = setInterval(take, intervalMs);
      timer.unref();
    },
    async stop() {
      clearInterval(timer);
      await take();
      return {
        startRss,
        maxRss,
        endRss: last?.process?.memoryRssBytes ?? null,
        samples,
        maxDbPingMs,
        dbMaxConnections,
        peakQueue,
      };
    },
  };
}

async function cleanup(label) {
  if (!DATABASE_URL) {
    console.log(`[cleanup:${label}] 跳过（无可用的 DATABASE_URL）`);
    return;
  }
  const client = new SQL(DATABASE_URL, { max: 1 });
  const counts = {};
  try {
    for (const sql of [
      `delete from audit_log where target in (select id from agent_runs where agent_id in (select id from agents where slug like '${PREFIX}%') union select id from agents where slug like '${PREFIX}%' union select id from skills where slug like '${PREFIX}%')`,
      `delete from agent_runs where agent_id in (select id from agents where slug like '${PREFIX}%')`,
      `delete from messages where conversation_id in (select id from conversations where agent_id in (select id from agents where slug like '${PREFIX}%'))`,
      `delete from conversations where agent_id in (select id from agents where slug like '${PREFIX}%')`,
      `delete from skills where slug like '${PREFIX}%'`,
      `delete from agents where slug like '${PREFIX}%'`,
    ]) {
      const table = /from (\w+)/.exec(sql)?.[1] ?? sql;
      counts[table] = (counts[table] ?? 0) + (await client.unsafe(sql)).count;
    }
    const wsVal = process.env.WORKSPACES_DIR ?? './data/workspaces';
    const wsDir = isAbsolute(wsVal) ? wsVal : join(ROOT, wsVal);
    if (existsSync(wsDir)) {
      const mine = (await readdir(wsDir).catch(() => [])).filter((n) => n.startsWith(PREFIX));
      await Promise.all(mine.map((n) => rm(join(wsDir, n), { recursive: true, force: true })));
      if (mine.length) counts.workspaces = mine.length;
    }
    console.log(`[cleanup:${label}] ${JSON.stringify(counts)}`);
  } finally {
    await client.close();
  }
}

async function batchGet(cookie, label, path, concurrency, rounds, timeoutMs = 30_000) {
  const sampler = createSampler(cookie);
  await sampler.start();
  const t0 = performance.now();
  const samples = [];
  for (let r = 0; r < rounds; r += 1) {
    samples.push(
      ...(await Promise.all(
        Array.from({ length: concurrency }, () =>
          timed(() => req('GET', path, { headers: { Cookie: cookie }, timeoutMs })),
        ),
      )),
    );
  }
  return summarize(label, samples, await sampler.stop(), t0);
}

async function sseOne(path, cookie, timeoutMs) {
  const t0 = performance.now();
  try {
    const r = await fetch(new URL(path, BASE_URL), {
      headers: { Cookie: cookie, Accept: 'text/event-stream' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const connectMs = performance.now() - t0;
    if (r.status !== 200)
      return {
        ok: false,
        status: r.status,
        connectMs,
        durationMs: performance.now() - t0,
        events: 0,
        error: `status ${r.status}`,
      };
    const text = await r.text();
    const events = text.split('\n\n').filter((p) => p.includes('data:')).length;
    return { ok: true, status: 200, connectMs, durationMs: performance.now() - t0, events };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      connectMs: null,
      durationMs: performance.now() - t0,
      events: 0,
      error: err.message,
    };
  }
}

async function main() {
  console.log(`BASE_URL=${BASE_URL} bun=${Bun.version} prefix=${PREFIX}${RUN_ID}-`);
  const ready = await req('GET', '/health/ready', { timeoutMs: 3_000 }).catch((e) => {
    console.error(`API 不可达（${BASE_URL}）：${e.message}`);
    process.exit(1);
  });
  if (ready.status !== 200) {
    console.error(`/health/ready 返回 ${ready.status}：${ready.text}`);
    process.exit(1);
  }
  await cleanup('before');

  const loginRes = await req('POST', '/api/auth/login', {
    body: { username: ADMIN_USER, password: ADMIN_PASSWORD },
    timeoutMs: 10_000,
  });
  if (loginRes.status !== 200) {
    console.error(`登录失败：${loginRes.status} ${loginRes.text}`);
    process.exit(1);
  }
  const cookie = loginRes.headers
    .getSetCookie()
    .map((v) => v.split(';')[0])
    .find((v) => v?.startsWith('agentport_token='));
  if (!cookie) {
    console.error('登录响应没有 agentport_token Cookie');
    process.exit(1);
  }

  console.log(
    '\n测试                          样本  错误   p50(ms)  p95(ms)  p99(ms)   req/s  峰值RSS(MB)',
  );
  const summary = {};
  summary.reads = [];
  for (const p of ['/api/overview', '/api/runs', '/api/agents'])
    summary.reads.push(await batchGet(cookie, `GET ${p}`, p, 50, 20));
  summary.ramp = [];
  for (const [p, c] of [
    ['/api/overview', 100],
    ['/api/agents', 100],
    ['/api/overview', 200],
    ['/api/agents', 200],
    ['/health/live', 200],
    ['/api/runs', 200],
  ]) {
    summary.ramp.push(await batchGet(cookie, `GET ${p} x${c}`, p, c, 10, 60_000));
  }

  const wSampler = createSampler(cookie);
  await wSampler.start();
  const wt0 = performance.now();
  const wSamples = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      timed(() =>
        req('POST', '/api/skills', {
          body: {
            slug: `${PREFIX}${RUN_ID}-skill-${i}`,
            name: `Load test skill ${i}`,
            description: 'loadtest',
            body: 'loadtest',
          },
          headers: { Cookie: cookie },
        }),
      ),
    ),
  );
  summary.writes = summarize('POST /api/skills', wSamples, await wSampler.stop(), wt0);
  const delIds = wSamples.filter((s) => s.ok).map((s) => JSON.parse(s.result.text).id);
  summary.writes.deleted = (
    await Promise.all(
      delIds.map((id) =>
        req('DELETE', `/api/skills/${id}`, { headers: { Cookie: cookie } })
          .then((r) => r.status)
          .catch(() => 0),
      ),
    )
  ).filter((s) => s === 204).length;

  const agRes = await req('POST', '/api/agents', {
    body: {
      slug: `${PREFIX}${RUN_ID}-agent`,
      name: `Load test ${RUN_ID}`,
      description: 'loadtest',
    },
    headers: { Cookie: cookie },
  });
  if (agRes.status !== 201) throw new Error(`创建测试智能体失败：${agRes.status} ${agRes.text}`);
  const agentId = JSON.parse(agRes.text).id;

  const chatPost = await req('POST', '/api/chat', {
    body: { agentId, message: '用一句话回答 1+1 等于几。不要调用任何工具。' },
    headers: { Cookie: cookie },
  });
  if (chatPost.status !== 202) {
    summary.sse = { skipped: `POST /api/chat 返回 ${chatPost.status} ${chatPost.text}` };
  } else {
    const runId = JSON.parse(chatPost.text).runId;
    const chatBudget = {
      remaining: Number(chatPost.headers.get('x-ratelimit-remaining') ?? 0),
      resetSeconds: Number(chatPost.headers.get('x-ratelimit-reset') ?? 60),
    };
    const sSampler = createSampler(cookie);
    await sSampler.start();
    const sRes = await Promise.all(
      Array.from({ length: 20 }, () => sseOne(`/api/chat/${runId}/events`, cookie, 60_000)),
    );
    const sRss = await sSampler.stop();
    let status = 'queued';
    for (const end = Date.now() + 60_000; Date.now() < end && !TERMINAL.includes(status); ) {
      const r = await req('GET', `/api/runs/${runId}`, { headers: { Cookie: cookie } });
      if (r.status === 200) status = JSON.parse(r.text).run.status;
      if (!TERMINAL.includes(status)) await Bun.sleep(300);
    }
    if (!TERMINAL.includes(status))
      await req('POST', `/api/chat/${runId}/cancel`, { headers: { Cookie: cookie } }).catch(
        () => undefined,
      );
    const ok = sRes.filter((x) => x.ok);
    summary.sse = {
      runId,
      finalStatus: status,
      chatBudget,
      ok: ok.length,
      errors: sRes.length - ok.length,
      connectP50: pct(
        ok.map((x) => x.connectMs),
        0.5,
      ),
      connectP95: pct(
        ok.map((x) => x.connectMs),
        0.95,
      ),
      durationP50: pct(
        ok.map((x) => x.durationMs),
        0.5,
      ),
      durationMax: ok.length ? Math.max(...ok.map((x) => x.durationMs)) : null,
      eventsMin: ok.length ? Math.min(...ok.map((x) => x.events)) : null,
      rss: sRss,
    };
    console.log(
      `SSE x20 (${runId}) ok=${ok.length} err=${summary.sse.errors} connect p50/p95=${ms(summary.sse.connectP50)}/${ms(summary.sse.connectP95)}ms status=${status}`,
    );
  }

  if (!PLATFORM_MCP_TOKEN) summary.mcp = { skipped: 'PLATFORM_MCP_TOKEN 未设置' };
  else {
    const mSampler = createSampler(cookie);
    await mSampler.start();
    const mt0 = performance.now();
    const mSamples = await Promise.all(
      Array.from({ length: 20 }, () =>
        timed(async () => {
          const r = await req('POST', '/mcp', {
            body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
            headers: {
              Authorization: `Bearer ${PLATFORM_MCP_TOKEN}`,
              Accept: 'application/json, text/event-stream',
            },
          });
          const line = r.text.split('\n').find((l) => l.startsWith('data:')) ?? '';
          return line.includes('"tools"') ? r : { ...r, status: r.status === 200 ? 0 : r.status };
        }),
      ),
    );
    summary.mcp = summarize('POST /mcp tools/list', mSamples, await mSampler.stop(), mt0);
  }

  const budget = summary.sse.chatBudget;
  if (!budget) summary.queue = { skipped: 'SSE 测试跳过，未获得 chat 限流预算' };
  else {
    if (budget.remaining < 10) await Bun.sleep((budget.resetSeconds + 1) * 1000);
    const qSampler = createSampler(cookie, 150);
    await qSampler.start();
    const posts = await Promise.all(
      Array.from({ length: 10 }, async (_, i) => {
        const postedAt = Date.now();
        const s = await timed(() =>
          req('POST', '/api/chat', {
            body: { agentId, message: `负载测试 ${i + 1}：只回复 OK，不要调用工具。` },
            headers: { Cookie: cookie },
          }),
        );
        return { ...s, postedAt, runId: s.ok ? JSON.parse(s.result.text).runId : null };
      }),
    );
    const accepted = posts.filter((p) => p.runId !== null);
    const postById = new Map(accepted.map((p) => [p.runId, p]));
    const states = new Map();
    let peakWaiting = 0,
      peakActive = 0,
      allTerminal = false;
    for (const end = Date.now() + 180_000; accepted.length && Date.now() < end && !allTerminal; ) {
      const [list, met] = await Promise.all([
        req('GET', '/api/runs?limit=100', { headers: { Cookie: cookie } }).catch(() => null),
        req('GET', '/health/metrics', { headers: { Cookie: cookie }, timeoutMs: 3_000 }).catch(
          () => null,
        ),
      ]);
      if (met?.status === 200) {
        const q = JSON.parse(met.text).queue;
        if (q) {
          peakWaiting = Math.max(peakWaiting, q.waiting);
          peakActive = Math.max(peakActive, q.active);
        }
      }
      if (list?.status === 200)
        for (const item of JSON.parse(list.text).items ?? [])
          if (postById.has(item.id))
            states.set(item.id, { status: item.status, startedAt: item.startedAt });
      allTerminal = accepted.every((p) => TERMINAL.includes(states.get(p.runId)?.status));
      if (!allTerminal) await Bun.sleep(250);
    }
    const qRss = await qSampler.stop();
    for (const p of accepted)
      if (!TERMINAL.includes(states.get(p.runId)?.status))
        await req('POST', `/api/chat/${p.runId}/cancel`, { headers: { Cookie: cookie } }).catch(
          () => undefined,
        );
    const waits = accepted.flatMap((p) =>
      states.get(p.runId)?.startedAt
        ? [Math.max(0, Date.parse(states.get(p.runId).startedAt) - p.postedAt)]
        : [],
    );
    const statuses = {};
    for (const p of accepted) {
      const st = states.get(p.runId)?.status ?? 'unknown';
      statuses[st] = (statuses[st] ?? 0) + 1;
    }
    summary.queue = {
      accepted: accepted.length,
      rateLimited: posts.filter((p) => p.status === 429).length,
      statuses,
      submitP50: pct(
        accepted.map((p) => p.ms),
        0.5,
      ),
      submitP95: pct(
        accepted.map((p) => p.ms),
        0.95,
      ),
      queueWaitP50: pct(waits, 0.5),
      queueWaitP95: pct(waits, 0.95),
      queueWaitMax: waits.length ? Math.max(...waits) : null,
      peakWaiting,
      peakActive,
      allTerminal,
      rss: qRss,
    };
    console.log(
      `queue accepted=${accepted.length}/10 peak=${peakWaiting}/${peakActive} statuses=${JSON.stringify(statuses)}`,
    );
  }

  await cleanup('after');
  console.log(`\nRESULT_JSON ${JSON.stringify(summary)}`);
}

await main();
