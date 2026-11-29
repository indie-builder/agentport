import type { StackContext } from './infra.js';

const summarize = (v: unknown, max = 160) => {
  const flat = (typeof v === 'string' ? v : (JSON.stringify(v) ?? String(v)))
    .replaceAll(/\s+/g, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};
const redact = (t: string) =>
  t
    .replace(/agentport_token=[^;\s"',]+/g, 'agentport_token=<redacted>')
    .replace(/\b(bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 <redacted>')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '<redacted-key>');
const stamp = (v: unknown) => (v == null ? '-' : v instanceof Date ? v.toISOString() : String(v));

const DIAG_QUERIES: Array<[string, string]> = [
  [
    'agent_runs',
    'select id, status, trigger, conversation_id, agent_id, channel_id, channel_trigger_message_id, started_at, ended_at, error from agent_runs order by created_at asc',
  ],
  [
    'channel_messages',
    'select channel_id, seq, kind, agent_id, run_id, body, created_at from channel_messages order by seq asc limit 50',
  ],
  [
    'messages',
    'select conversation_id, role, run_id, channel_message_id, content, created_at from messages order by created_at asc limit 50',
  ],
];

export async function printFailureDiagnostics(ctx: StackContext): Promise<void> {
  console.log('\n========== 失败现场诊断（清理前） ==========');
  console.log(`临时库：${ctx.database.name}\n临时 Redis 容器：${ctx.redis.name}`);
  if (ctx.fake) {
    const byPath: Record<string, number> = {};
    for (const r of ctx.fake.requests) byPath[r.path] = (byPath[r.path] ?? 0) + 1;
    console.log(
      `\n[假模型请求] /v1/messages ${ctx.fake.messageRequests.length} 条，全部请求 ${ctx.fake.requests.length} 条\n  路径计数：${JSON.stringify(byPath)}`,
    );
    for (const r of ctx.fake.messageRequests.slice(-50))
      console.log(
        `  ${stamp(new Date(r.at))} ${r.path} prompt=${JSON.stringify(summarize(r.prompt))} reply=${JSON.stringify(summarize(r.reply))}`,
      );
  }
  try {
    for (const [label, sql] of DIAG_QUERIES) {
      const rows = await ctx.dbClient.unsafe<Array<Record<string, unknown>>>(sql);
      console.log(`\n[${label}] ${rows.length} 行`);
      for (const r of rows) {
        const formatted = Object.fromEntries(
          Object.entries(r).map(([k, v]) => [
            k,
            v instanceof Date
              ? stamp(v)
              : typeof v === 'string' || typeof v === 'object'
                ? summarize(v)
                : v,
          ]),
        );
        console.log(`  ${JSON.stringify(formatted)}`);
      }
    }
  } catch (err) {
    console.log(`  [数据库诊断查询失败] ${redact(String(err))}`);
  }
  console.log(
    `\n--- api 日志（尾部）---\n${redact(ctx.apiTail())}\n--- worker 日志（尾部）---\n${redact(ctx.workerTail())}`,
  );
  if (ctx.wrenRuntimeUrl) console.log(`--- wren 日志（尾部）---\n${redact(ctx.wrenTail())}`);
  console.log('========== 诊断结束 ==========');
}
