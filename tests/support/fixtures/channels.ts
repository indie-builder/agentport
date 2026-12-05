import { client as sql } from './database.js';

export async function cleanup(c: { channels: string[]; agents: string[] }) {
  if (!c.channels.length && !c.agents.length) return;
  const targets = [...c.channels, ...c.agents];
  await sql`delete from audit_log where target = any(${sql.array(targets, 'TEXT')}::text[])`;
  if (c.channels.length)
    await sql`delete from channels where id = any(${sql.array(c.channels, 'TEXT')}::text[])`;
  if (c.agents.length)
    await sql`delete from agents where id = any(${sql.array(c.agents, 'TEXT')}::text[])`;
}

export const bindingCount = (channelId: string, agentId: string) =>
  sql<
    { count: string }[]
  >`select count(*)::text as count from channel_agent_bindings where channel_id = ${channelId} and agent_id = ${agentId}`;

export const runCount = (channelId: string) =>
  sql<
    { count: string }[]
  >`select count(*)::text as count from agent_runs where channel_id = ${channelId}`;
