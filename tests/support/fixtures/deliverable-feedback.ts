import { client as sql } from './database.js';

export const latestRun = async (agentId: string) =>
  (
    await sql<{ id: string; status: string; conversation_id: string }[]>`
    select id, status, conversation_id from agent_runs
    where agent_id = ${agentId} order by created_at desc, id desc limit 1`
  )[0] ?? null;

export const runMessages = (runId: string) =>
  sql<{ id: string; text: string | null }[]>`
    select id, case when jsonb_typeof(content) = 'array' then (
      select string_agg(part->>'text', E'\n') from jsonb_array_elements(content) part where part->>'type' = 'text'
    ) else content->>'text' end as text
    from messages where run_id = ${runId} and role = 'assistant' order by created_at asc, id asc`;

export const listFeedback = (runId: string) =>
  sql<
    {
      id: string;
      run_id: string;
      message_id: string | null;
      output_path: string | null;
      output_sha256: string | null;
      decision: 'accepted' | 'rejected';
      rating: number | null;
      comment: string;
      reason: string;
      eval_case_id: string | null;
      created_by: string;
      created_at: string;
    }[]
  >`select id, run_id, message_id, output_path, output_sha256, decision, rating, comment, reason, eval_case_id, created_by, created_at
    from run_feedback where run_id = ${runId} order by created_at asc, id asc`;

export const evalCaseForFeedback = async (feedbackId: string) =>
  (
    await sql<{ id: string; name: string; prompt: string; expectation: string }[]>`
    select c.id, c.name, c.prompt, c.expectation from run_feedback f join eval_cases c on c.id = f.eval_case_id
    where f.id = ${feedbackId} limit 1`
  )[0] ?? null;

export const countEvalCases = async (agentId: string) =>
  Number(
    (
      await sql<
        { count: string }[]
      >`select count(*)::text as count from eval_cases where agent_id = ${agentId}`
    )[0]?.count ?? 0,
  );

export const latestEvalRun = async (agentId: string) =>
  (
    await sql<{ id: string; status: string; total: number; passed: number }[]>`
    select id, status, total, passed from eval_runs where agent_id = ${agentId} order by created_at desc, id desc limit 1`
  )[0] ?? null;

export const evalResults = (evalRunId: string) =>
  sql<{ passed: boolean; output: string; run_id: string | null }[]>`
    select passed, output, run_id from eval_results where eval_run_id = ${evalRunId} order by created_at asc, id asc`;

export async function cleanup(targets: { agentIds?: readonly string[] }) {
  const ids = targets.agentIds ?? [];
  if (ids.length === 0) return;
  const agents = sql.array([...ids], 'TEXT');
  const prefixes = ids.map((id) => `budget:${id}:%`);
  await sql.begin(async (tx) => {
    await tx`delete from notifications
      where source_id in (select 'run-failed:' || id from agent_runs where agent_id = any(${agents}::text[]))
         or source_id like any(${sql.array(prefixes, 'TEXT')}::text[])
         or exists (select 1 from agent_runs where agent_runs.agent_id = any(${agents}::text[]) and notifications.source_id like 'approval:' || agent_runs.id || ':%')`;
    await tx`delete from audit_log
      where target = any(${agents}::text[])
         or target in (select id from agent_runs where agent_id = any(${agents}::text[]))
         or target in (select id from run_feedback where run_id in (select id from agent_runs where agent_id = any(${agents}::text[])))
         or target in (select id from eval_cases where agent_id = any(${agents}::text[]))
         or target in (select id from eval_runs where agent_id = any(${agents}::text[]))`;
    await tx`delete from run_feedback where run_id in (select id from agent_runs where agent_id = any(${agents}::text[]))`;
    await tx`delete from eval_results where eval_run_id in (select id from eval_runs where agent_id = any(${agents}::text[]))`;
    await tx`delete from eval_runs where agent_id = any(${agents}::text[])`;
    await tx`delete from eval_cases where agent_id = any(${agents}::text[])`;
    await tx`delete from agents where id = any(${agents}::text[])`;
  });
}
