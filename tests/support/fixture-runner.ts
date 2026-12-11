import { RedisClient } from 'bun';

import { decryptSecrets, hashMcpToken } from '../../packages/core/src/index.js';
import { createDb } from '../../packages/db/src/client.js';
import { newId, repo } from '../../packages/db/src/index.js';
import { DATA_DOMAIN_ENRICHMENTS_QUEUE } from '../../packages/shared/src/knowledge.js';
import { RUN_CANCEL_PAYLOAD, runCancelKey } from '../../packages/shared/src/run-stream.js';
import { withQueue } from '../../packages/worker/src/queue-worker.js';

const reqEnv = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} must identify the isolated E2E resource`);
  return v;
};
let pair: ReturnType<typeof createDb> | undefined;
let rc: RedisClient | undefined;
const conn = () => (pair ??= createDb(reqEnv('E2E_DATABASE_URL')));
const [db, sql] = [() => conn().db, () => conn().client];
const redis = () => (rc ??= new RedisClient(reqEnv('E2E_REDIS_URL')));
const q = <T = Record<string, unknown>>(s: string, p: unknown[] = []) => sql().unsafe(s, p) as Promise<T[]>;
const q1 = async <T>(s: string, p: unknown[] = []) => (await q<T>(s, p))[0] ?? null;
const cnt = async (s: string, p: unknown[] = []) => Number((await q<{ count: string }>(s, p))[0]?.count ?? 0);
const arr = (xs: string[]) => sql().array(xs, 'TEXT');
const delAny = (t: string, c: string, xs: string[]) => q(`delete from ${t} where ${c} = any($1::text[])`, [arr(xs)]);
type QFn<R> = Parameters<typeof withQueue<unknown, R>>[2];
const qEnrich = <R>(fn: QFn<R>) => withQueue(reqEnv('E2E_REDIS_URL'), DATA_DOMAIN_ENRICHMENTS_QUEUE, fn);
type CancelFix = Record<'agentId' | 'conversationId' | 'runId', string>;
type RunRow = Record<'id' | 'status' | 'conversation_id', string>;
type EvalCase = Record<'id' | 'name' | 'prompt' | 'expectation', string>;
type EvalRun = { id: string; status: string; total: number; passed: number };
type EvalRes = { passed: boolean; output: string; run_id: string | null };
type FbS = Record<'id' | 'decision' | 'comment' | 'reason' | 'created_by', string>;
type Fb = FbS & Record<'output_path' | 'output_sha256' | 'eval_case_id', string | null> & { rating: number | null };
type Cnt = { count: string };
const S = {
  cv: 'insert into conversations (id, agent_id, title, created_by) values ($1,$2,$3,$4)',
  rn: 'insert into agent_runs (id, conversation_id, agent_id, status, subject_kind, initiated_by, started_at) values ($1,$2,$3,$4,$5,$6,$7)',
  ag: 'insert into agents (id, slug, name, model, created_by, owner_business_id) values ($1,$2,$3,$4,$5,$6)',
  msg: "select id, case when jsonb_typeof(content) = 'array' then (select string_agg(p->>'text', E'\\n') from jsonb_array_elements(content) p where p->>'type' = 'text') else content->>'text' end as text from messages where run_id = $1 and role = 'assistant' order by created_at asc, id asc",
  fb: 'select id, decision, output_path, output_sha256, rating, comment, reason, eval_case_id, created_by from run_feedback where run_id = $1 order by created_at asc, id asc',
  ev: 'select c.id, c.name, c.prompt, c.expectation from run_feedback f join eval_cases c on c.id = f.eval_case_id where f.id = $1 limit 1',
  lrun: 'select id, status, conversation_id from agent_runs where agent_id = $1 order by created_at desc, id desc limit 1',
  lev: 'select id, status, total, passed from eval_runs where agent_id = $1 order by created_at desc, id desc limit 1',
  eres: 'select passed, output, run_id from eval_results where eval_run_id = $1 order by created_at asc, id asc',
  bind: 'select count(*)::text as count from channel_agent_bindings where channel_id = $1 and agent_id = $2',
  crun: 'select count(*)::text as count from agent_runs where channel_id = $1',
  srun: 'select count(*)::text as count from agent_runs where schedule_id = $1',
  ecnt: 'select count(*)::text as count from eval_cases where agent_id = $1',
  rst: 'select status from agent_runs where id = $1',
  done: "update agent_runs set status = 'succeeded', ended_at = now() where id = $1",
  slast: 'update agent_schedules set last_run_at = $1 where id = $2',
};
const DEL_DF = [
  "delete from notifications where source_id in (select 'run-failed:' || id from agent_runs where agent_id = any($1::text[])) or source_id like any($2::text[]) or exists (select 1 from agent_runs where agent_runs.agent_id = any($1::text[]) and notifications.source_id like 'approval:' || agent_runs.id || ':%')",
  'delete from audit_log where target = any($1::text[]) or target in (select id from agent_runs where agent_id = any($1::text[])) or target in (select id from run_feedback where run_id in (select id from agent_runs where agent_id = any($1::text[]))) or target in (select id from eval_cases where agent_id = any($1::text[])) or target in (select id from eval_runs where agent_id = any($1::text[]))',
  'delete from run_feedback where run_id in (select id from agent_runs where agent_id = any($1::text[]))',
  'delete from eval_results where eval_run_id in (select id from eval_runs where agent_id = any($1::text[]))',
  'delete from eval_runs where agent_id = any($1::text[])',
  'delete from eval_cases where agent_id = any($1::text[])',
  'delete from agents where id = any($1::text[])',
];
async function insertRun(agentId: string, title: string, status: 'queued' | 'running', by: string) {
  const [cid, rid, stAt] = [newId('conversation'), newId('run'), status === 'running' ? new Date() : null];
  await q(S.cv, [cid, agentId, title, by]);
  await q(S.rn, [rid, cid, agentId, status, 'user', by, stAt]);
  return { conversationId: cid, runId: rid };
}
const ops = {
  'run-cancel': {
    async seedRun(status: 'queued' | 'running'): Promise<CancelFix> {
      const [s, aid, by] = [crypto.randomUUID().slice(0, 8), newId('agent'), 'bootstrap-admin'];
      await q(S.ag, [aid, `e2e-run-cancel-${s}`, `E2E 取消运行 ${s}`, 'test-model', by, by]);
      return { agentId: aid, ...(await insertRun(aid, 'E2E 取消运行', status, by)) };
    },
    runStatus: async (id: string) => (await q1<{ status: string }>(S.rst, [id]))?.status,
    cancelRequested: async (id: string) => (await redis().get(runCancelKey(id))) === RUN_CANCEL_PAYLOAD,
    async cleanup(xs: CancelFix[]) {
      if (!xs.length) return;
      const tgts = xs.flatMap((f) => [f.agentId, f.conversationId, f.runId]);
      const keys = xs.map((f) => runCancelKey(f.runId));
      await delAny('audit_log', 'target', tgts);
      await redis().send('DEL', keys);
      await delAny(
        'agents',
        'id',
        xs.map((f) => f.agentId),
      );
    },
  },
  channels: {
    async cleanup(t: { channels: string[]; agents: string[] }) {
      if (!t.channels.length && !t.agents.length) return;
      await delAny('audit_log', 'target', [...t.channels, ...t.agents]);
      if (t.channels.length) await delAny('channels', 'id', t.channels);
      if (t.agents.length) await delAny('agents', 'id', t.agents);
    },
    bindingCount: (c: string, a: string) => q<Cnt>(S.bind, [c, a]),
    runCount: (c: string) => q<Cnt>(S.crun, [c]),
  },
  schedules: {
    setLastRunAt: (id: string, iso: string) => q(S.slast, [iso, id]),
    countScheduleRuns: (id: string) => cnt(S.srun, [id]),
  },
  'data-domains': {
    async decryptConnection(id: string, key: string) {
      const row = await repo.platform.getDataDomain(db(), id);
      if (!row) throw new Error(`DataDomain not found: ${id}`);
      return decryptSecrets(row.connectionEncrypted, key);
    },
    async createActiveRunForMcp(i: { agentId: string; serverId: string; businessId: string; token: string }) {
      const r = await insertRun(i.agentId, 'E2E Data Domain MCP Run', 'running', i.businessId);
      const exp = new Date(Date.now() + 3_600_000);
      await repo.runs.setRunMcpToken(db(), r.runId, hashMcpToken(i.token), exp, null, [i.serverId]);
      return r;
    },
    completeRun: (id: string) => q(S.done, [id]),
    pauseEnrichQueue: () => qEnrich((qu) => qu.pause()),
    resumeEnrichQueue: (id?: string) =>
      qEnrich(async (qu) => {
        if (id) await (await qu.getJob(id))?.remove().catch(() => undefined);
        await qu.resume();
      }),
    claimEnrichmentConcurrently: async (id: string) => {
      const c = () => repo.platform.claimDataDomainEnrichmentProposal(db(), id);
      return (await Promise.all([c(), c()])).map((x) => (x ? { id: x.id, status: x.status } : null));
    },
    failEnrichmentProposal: (id: string, err: string) => {
      return repo.platform.failDataDomainEnrichmentProposal(db(), id, err, 'generating');
    },
  },
  'deliverable-feedback': {
    latestRun: (a: string) => q1<RunRow>(S.lrun, [a]),
    runMessages: (r: string) => q<{ id: string; text: string | null }>(S.msg, [r]),
    listFeedback: (r: string) => q<Fb>(S.fb, [r]),
    evalCaseForFeedback: (f: string) => q1<EvalCase>(S.ev, [f]),
    countEvalCases: (a: string) => cnt(S.ecnt, [a]),
    latestEvalRun: (a: string) => q1<EvalRun>(S.lev, [a]),
    evalResults: (e: string) => q<EvalRes>(S.eres, [e]),
    async cleanup(t: { agentIds?: readonly string[] }) {
      const ids = [...(t.agentIds ?? [])];
      if (!ids.length) return;
      const [a, p] = [arr(ids), arr(ids.map((id) => `budget:${id}:%`))];
      await sql().begin(async (tx) => {
        for (const [i, stmt] of DEL_DF.entries()) await tx.unsafe(stmt, i === 0 ? [a, p] : [a]);
      });
    },
  },
};
export type FixtureOps = typeof ops;
if (import.meta.main) {
  const r = JSON.parse(await Bun.stdin.text()) as { scenario?: unknown; operation?: unknown; args?: unknown };
  if (typeof r.scenario !== 'string' || !Object.hasOwn(ops, r.scenario)) throw new Error('Unknown fixture scenario');
  const mod = ops[r.scenario as keyof FixtureOps];
  if (typeof r.operation !== 'string' || !Object.hasOwn(mod, r.operation) || !Array.isArray(r.args))
    throw new Error('Unknown fixture operation');
  const fn = Reflect.get(mod, r.operation) as (...a: unknown[]) => unknown;
  try {
    process.stdout.write(JSON.stringify({ result: await fn(...r.args) }));
  } finally {
    try {
      await pair?.client.close();
    } finally {
      rc?.close();
    }
  }
}
