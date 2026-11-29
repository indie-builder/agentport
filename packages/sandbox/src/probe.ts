import type { Readable } from 'node:stream';
import {
  errorText,
  limitToolCatalog,
  SANDBOX_PROBE_CONNECT_TIMEOUT_MS,
  sandboxProbeTaskSchema,
} from '@agentport/shared';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { isEntryPoint } from './ndjson-stream.js';
import { readTask } from './stdin-task.js';

async function probe(task: { command: string; args: string[]; env: Record<string, string> }) {
  const client = new Client({ name: 'agentport-probe', version: '0.1.0' });
  const transport = new StdioClientTransport({
    command: task.command,
    args: task.args,
    env: task.env,
    stderr: 'pipe',
  });
  // SDK 把 stderr 类型声明成 node:stream 的基类，运行时是 PassThrough；
  // 只按需要的能力收窄，不做整段 cast。
  const stderr = transport.stderr;
  if (stderr && 'setEncoding' in stderr) {
    (stderr as Readable).setEncoding('utf8');
    (stderr as Readable).on('data', (chunk: string) => process.stderr.write(chunk));
  }
  try {
    await client.connect(transport, { timeout: SANDBOX_PROBE_CONNECT_TIMEOUT_MS });
    const listed = await client.listTools(undefined, { timeout: SANDBOX_PROBE_CONNECT_TIMEOUT_MS });
    const version = client.getServerVersion();
    return {
      version: version ? { name: version.name, version: version.version } : undefined,
      listed,
    };
  } finally {
    await client.close().catch(() => undefined);
  }
}

export async function runProbe(): Promise<void> {
  try {
    const parsed = sandboxProbeTaskSchema.safeParse(await readTask('probe task'));
    if (!parsed.success) throw new Error('试连任务格式无效');
    const { version, listed } = await probe(parsed.data);
    process.stdout.write(
      `${JSON.stringify({ ok: true, ...(version && { serverInfo: version }), tools: limitToolCatalog(listed.tools) })}\n`,
    );
  } catch (err) {
    const error = errorText(err);
    process.stderr.write(`[probe] probe failed: ${error}\n`);
    process.stdout.write(`${JSON.stringify({ ok: false, tools: [], error })}\n`);
  }
}

if (isEntryPoint(import.meta.url)) await runProbe();
