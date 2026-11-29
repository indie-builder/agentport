import { client as sql } from './database.js';

interface Created {
  channels: string[];
  agents: string[];
}

export async function cleanup(created: Created): Promise<void> {
  if (created.channels.length === 0 && created.agents.length === 0) {
    return;
  }

  const targets = [...created.channels, ...created.agents];
  await sql`delete from audit_log where target = any(${sql.array(targets, 'TEXT')}::text[])`;
  if (created.channels.length > 0) {
    await sql`delete from channels where id = any(${sql.array(created.channels, 'TEXT')}::text[])`;
  }
  if (created.agents.length > 0) {
    await sql`delete from agents where id = any(${sql.array(created.agents, 'TEXT')}::text[])`;
  }
}

export async function bindingCount(channelId: string, agentId: string) {
  return sql<
    { count: string }[]
  >`select count(*)::text as count from channel_agent_bindings where channel_id = ${channelId} and agent_id = ${agentId}`;
}

export async function runCount(channelId: string) {
  return sql<
    { count: string }[]
  >`select count(*)::text as count from agent_runs where channel_id = ${channelId}`;
}
