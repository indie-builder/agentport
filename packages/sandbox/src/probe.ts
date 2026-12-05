import type { Readable } from 'node:stream';
import * as S from '@agentport/shared';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { isEntry, readTask } from './ndjson.js';

export async function runProbe(): Promise<void> {
  const emit = (r: unknown) => process.stdout.write(`${JSON.stringify(r)}\n`);
  try {
    const parsed = S.sandboxProbeTaskSchema.safeParse(await readTask('probe task'));
    if (!parsed.success) throw new Error('试连任务格式无效');
    const client = new Client({ name: 'agentport-probe', version: '0.1.0' });
    const transport = new StdioClientTransport({ ...parsed.data, stderr: 'pipe' });
    if (transport.stderr && 'setEncoding' in transport.stderr)
      (transport.stderr as Readable)
        .setEncoding('utf8')
        .on('data', (c: string) => process.stderr.write(c));
    try {
      const opts = { timeout: S.SANDBOX_PROBE_CONNECT_TIMEOUT_MS };
      await client.connect(transport, opts);
      const { tools } = await client.listTools(undefined, opts);
      const v = client.getServerVersion();
      const info = v ? { serverInfo: { name: v.name, version: v.version } } : {};
      emit({ ok: true, ...info, tools: S.limitToolCatalog(tools) });
    } finally {
      await client.close().catch(() => {});
    }
  } catch (err) {
    const error = S.errorText(err);
    process.stderr.write(`[probe] probe failed: ${error}\n`);
    emit({ ok: false, tools: [], error });
  }
}
if (isEntry(import.meta.url)) await runProbe();
