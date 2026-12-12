import type { Readable } from 'node:stream';

import * as S from '@agentport/shared';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

import { isEntry, readTask, writeJson } from './ndjson.js';

const PROBE_STEP_TIMEOUT_MS = Math.min(4_000, S.SANDBOX_PROBE_CONNECT_TIMEOUT_MS);
const PROBE_CLOSE_TIMEOUT_MS = 1_000;

export async function runProbe(): Promise<void> {
  try {
    const task = await readTask('probe task', S.sandboxProbeTaskSchema, '试连任务格式无效');
    const client = new Client({ name: 'agentport-probe', version: '0.1.0' });
    const transport = new StdioClientTransport({ ...task, stderr: 'pipe' });
    if (transport.stderr && 'setEncoding' in transport.stderr)
      (transport.stderr as Readable).setEncoding('utf8').on('data', (c: string) => process.stderr.write(c));
    try {
      const opts = { timeout: PROBE_STEP_TIMEOUT_MS };
      await client.connect(transport, opts);
      const { tools } = await client.listTools(undefined, opts);
      const v = client.getServerVersion();
      const info = v ? { serverInfo: { name: v.name, version: v.version } } : {};
      writeJson({ ok: true, ...info, tools: S.limitToolCatalog(tools) });
    } finally {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        client.close().catch(() => {}),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, PROBE_CLOSE_TIMEOUT_MS);
        }),
      ]).finally(() => clearTimeout(timer));
    }
  } catch (err) {
    const error = S.errorText(err);
    process.stderr.write(`[probe] probe failed: ${error}\n`);
    writeJson({ ok: false, tools: [], error });
  }
}
if (isEntry(import.meta.url)) await runProbe();
